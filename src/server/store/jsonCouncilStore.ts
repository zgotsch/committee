import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { ConflictError, NotFoundError, ValidationError, VersionConflictError } from "../../shared/errors.js";
import type {
  AgentConfig,
  Artifact,
  ArtifactGraph,
  ArtifactLink,
  ContextSnapshot,
  CreateSessionInput,
  DesignBranch,
  DesignSession,
  ModelCall,
  Participant,
  Run,
  SessionId,
  SessionProjection,
  SessionSettings,
  StartRunInput,
} from "../../shared/types.js";
import {
  buildSessionProjection,
  conversationArtifactsForTargets,
  currentNonstaleReviewsForDesign,
  isArtifactStaleInState,
} from "./projection.js";
import type {
  AbortReviewerRetryResult,
  CommitModelOutputInput,
  ClaimReviewerRetryInput,
  ClaimReviewerRetryResult,
  CompleteReviewerRetryResult,
  CouncilDatabase,
  CouncilStore,
  CreateArtifactInput,
  CreateArtifactLinkInput,
  CreateBranchInput,
  CreateContextSnapshotInput,
  CreateModelCallInput,
  FailReviewerRetryInput,
  ListArtifactFilter,
} from "./types.js";

const CURRENT_SCHEMA_VERSION = 1 as const;

const EMPTY_DATABASE: CouncilDatabase = {
  schemaVersion: CURRENT_SCHEMA_VERSION,
  sessions: [],
  branches: [],
  participants: [],
  agentConfigs: [],
  artifacts: [],
  artifactLinks: [],
  runs: [],
  modelCalls: [],
  contextSnapshots: [],
  projections: [],
};

const DEFAULT_SETTINGS: SessionSettings = {
  orchestrationMode: "manual",
  defaultDesignerAgentId: "designer-primary",
  defaultReviewerAgentIds: [],
  maxAutomaticRevisionRounds: 3,
  allowParallelModelCalls: true,
  retainProviderPayloads: false,
  exposeModelIdentityDuringReview: true,
  exposeReviewerIdentityToDesigner: false,
};

export interface JsonCouncilStoreOptions {
  filePath: string;
  now?: () => string;
  id?: () => string;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function ensureNonBlank(value: string, field: string): void {
  if (value.trim().length === 0) throw new ValidationError(`${field} must not be blank`, { field });
}

function getSession(state: CouncilDatabase, sessionId: SessionId): DesignSession {
  const session = state.sessions.find((candidate) => candidate.id === sessionId);
  if (!session) throw new NotFoundError("Session", sessionId);
  return session;
}

function getProjection(state: CouncilDatabase, sessionId: SessionId): SessionProjection {
  const projection = state.projections.find((candidate) => candidate.sessionId === sessionId);
  if (!projection) throw new NotFoundError("Session projection", sessionId);
  return projection;
}

function assertVersion(state: CouncilDatabase, session: DesignSession, expected?: number): void {
  if (expected === undefined || expected === session.version) return;
  throw new VersionConflictError(expected, session.version, clone(getProjection(state, session.id)));
}

function reviewerAgentIdsForRun(run: Run): string[] {
  const action = run.metadata.action;
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    throw new ValidationError(`Review run ${run.id} is missing its original action`);
  }
  const candidate = action as Record<string, unknown>;
  if (
    candidate.type !== "review-design" ||
    !Array.isArray(candidate.reviewerAgentIds) ||
    candidate.reviewerAgentIds.length === 0 ||
    !candidate.reviewerAgentIds.every((agentId) => typeof agentId === "string")
  ) {
    throw new ValidationError(`Review run ${run.id} has invalid reviewer metadata`);
  }
  return candidate.reviewerAgentIds as string[];
}

function replaceById<T extends { id: string }>(items: T[], value: T): void {
  const index = items.findIndex((candidate) => candidate.id === value.id);
  if (index === -1) items.push(value);
  else items[index] = value;
}

function validateDatabase(value: unknown): CouncilDatabase {
  if (!value || typeof value !== "object") throw new Error("Council data file is not a JSON object");
  const state = value as Partial<CouncilDatabase>;
  if (state.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported council data schema version: ${String(state.schemaVersion)}`);
  }
  for (const key of [
    "sessions",
    "branches",
    "participants",
    "agentConfigs",
    "artifacts",
    "artifactLinks",
    "runs",
    "modelCalls",
    "contextSnapshots",
    "projections",
  ] satisfies Array<keyof CouncilDatabase>) {
    if (!Array.isArray(state[key])) throw new Error(`Council data file is missing array ${key}`);
  }
  return state as CouncilDatabase;
}

export class JsonCouncilStore implements CouncilStore {
  private state?: CouncilDatabase;
  private initialization?: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly now: () => string;
  private readonly id: () => string;

  constructor(private readonly options: JsonCouncilStoreOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.id = options.id ?? randomUUID;
  }

  async initialize(): Promise<void> {
    if (this.state) return;
    if (this.initialization) return this.initialization;
    this.initialization = this.load();
    return this.initialization;
  }

  private async load(): Promise<void> {
    await mkdir(dirname(this.options.filePath), { recursive: true });
    try {
      this.state = validateDatabase(JSON.parse(await readFile(this.options.filePath, "utf8")) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = clone(EMPTY_DATABASE);
      await this.persist(this.state);
    }
  }

  async snapshot(): Promise<CouncilDatabase> {
    return this.read((state) => state);
  }

  async createSession(input: CreateSessionInput): Promise<DesignSession> {
    ensureNonBlank(input.title, "title");
    ensureNonBlank(input.startingPoint.body, input.startingPoint.kind);
    ensureNonBlank(input.createdByUserId, "createdByUserId");

    return this.write((state) => {
      const timestamp = this.now();
      const sessionId = this.id();
      const branchId = this.id();
      const humanParticipantId = `user:${input.createdByUserId}`;
      const settings: SessionSettings = {
        ...DEFAULT_SETTINGS,
        ...input.settings,
        defaultReviewerAgentIds:
          input.settings?.defaultReviewerAgentIds ??
          input.agents?.filter((agent) => agent.role === "reviewer").map((agent) => agent.id) ??
          [],
        defaultDesignerAgentId:
          input.settings?.defaultDesignerAgentId ??
          input.agents?.find((agent) => agent.role === "designer")?.id ??
          DEFAULT_SETTINGS.defaultDesignerAgentId,
      };
      const session: DesignSession = {
        id: sessionId,
        title: input.title.trim(),
        status: "active",
        activeDesignBranchId: branchId,
        createdByUserId: input.createdByUserId,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 0,
        settings,
      };
      const branch: DesignBranch = {
        id: branchId,
        sessionId,
        name: "Main",
        status: "active",
        createdAt: timestamp,
      };
      const human: Participant = {
        id: humanParticipantId,
        kind: "human",
        userId: input.createdByUserId,
        displayName: input.createdByDisplayName?.trim() || "You",
      };
      const startingArtifact: Artifact = {
        id: this.id(),
        sessionId,
        kind: input.startingPoint.kind === "brief" ? "initial-brief" : "design",
        author: { id: human.id, kind: human.kind, displayName: human.displayName },
        body: input.startingPoint.body,
        ...(input.startingPoint.kind === "design" ? { designBranchId: branchId } : {}),
        round: input.startingPoint.kind === "design" ? 1 : 0,
        contentType: "text/markdown",
        contentHash: sha256(input.startingPoint.body),
        createdAt: timestamp,
        metadata: {
          authoritative: true,
          startingPoint: true,
          ...(input.startingPoint.kind === "design" ? { humanProvided: true } : {}),
        },
      };
      if (startingArtifact.kind === "design") {
        branch.currentDesignArtifactId = startingArtifact.id;
      }

      state.sessions.push(session);
      state.branches.push(branch);
      if (!state.participants.some((participant) => participant.id === human.id)) state.participants.push(human);
      for (const agent of input.agents ?? []) {
        const existing = state.agentConfigs.find((candidate) => candidate.id === agent.id);
        if (existing && JSON.stringify(existing) !== JSON.stringify(agent)) {
          throw new ConflictError(`Agent configuration ${agent.id} already exists with different settings`);
        }
        if (!existing) state.agentConfigs.push(clone(agent));
        const participant: Participant = {
          id: `agent:${agent.id}`,
          kind: "agent",
          agentConfigId: agent.id,
          displayName: agent.name,
        };
        if (!state.participants.some((candidate) => candidate.id === participant.id)) state.participants.push(participant);
      }
      state.artifacts.push(startingArtifact);
      this.refreshProjection(state, sessionId, timestamp);
      return session;
    });
  }

  async getSession(sessionId: SessionId): Promise<DesignSession> {
    return this.read((state) => getSession(state, sessionId));
  }

  async listSessions(): Promise<DesignSession[]> {
    return this.read((state) => [...state.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  }

  async updateSession(
    sessionId: SessionId,
    patch: Partial<Pick<DesignSession, "title" | "status" | "settings" | "activeDesignBranchId">>,
    expectedVersion?: number,
  ): Promise<DesignSession> {
    return this.write((state) => {
      const session = getSession(state, sessionId);
      assertVersion(state, session, expectedVersion);
      if (patch.title !== undefined) ensureNonBlank(patch.title, "title");
      if (patch.activeDesignBranchId !== undefined) {
        const branch = state.branches.find((candidate) => candidate.id === patch.activeDesignBranchId);
        if (!branch || branch.sessionId !== sessionId) throw new ValidationError("Active branch must belong to the session");
      }
      Object.assign(session, patch, { version: session.version + 1, updatedAt: this.now() });
      this.refreshProjection(state, sessionId);
      return session;
    });
  }

  async getParticipant(participantId: string): Promise<Participant> {
    return this.read((state) => {
      const participant = state.participants.find((candidate) => candidate.id === participantId);
      if (!participant) throw new NotFoundError("Participant", participantId);
      return participant;
    });
  }

  async listParticipants(_sessionId?: SessionId): Promise<Participant[]> {
    return this.read((state) => state.participants);
  }

  async getAgentConfig(agentConfigId: string): Promise<AgentConfig> {
    return this.read((state) => {
      const agent = state.agentConfigs.find((candidate) => candidate.id === agentConfigId);
      if (!agent) throw new NotFoundError("Agent configuration", agentConfigId);
      return agent;
    });
  }

  async listAgentConfigs(): Promise<AgentConfig[]> {
    return this.read((state) => state.agentConfigs);
  }

  async createBranch(input: CreateBranchInput): Promise<DesignBranch> {
    ensureNonBlank(input.name, "name");
    return this.write((state) => {
      const session = getSession(state, input.sessionId);
      assertVersion(state, session, input.expectedSessionVersion);
      if (input.parentBranchId) this.assertBranchInSession(state, input.parentBranchId, input.sessionId);
      if (input.forkedFromArtifactId) this.assertArtifactInSession(state, input.forkedFromArtifactId, input.sessionId);
      if (input.currentDesignArtifactId) {
        const design = this.assertArtifactInSession(state, input.currentDesignArtifactId, input.sessionId);
        if (design.kind !== "design") throw new ValidationError("A branch can only point at a design artifact");
      }
      const branch: DesignBranch = {
        id: input.id ?? this.id(),
        sessionId: input.sessionId,
        name: input.name.trim(),
        status: input.status ?? "candidate",
        createdAt: this.now(),
        ...(input.parentBranchId ? { parentBranchId: input.parentBranchId } : {}),
        ...(input.forkedFromArtifactId ? { forkedFromArtifactId: input.forkedFromArtifactId } : {}),
        ...(input.currentDesignArtifactId ? { currentDesignArtifactId: input.currentDesignArtifactId } : {}),
      };
      if (state.branches.some((candidate) => candidate.id === branch.id)) {
        throw new ConflictError(`Branch ${branch.id} already exists`);
      }
      state.branches.push(branch);
      if (input.makeActive) {
        for (const candidate of state.branches) {
          if (candidate.sessionId === session.id && candidate.status === "active") candidate.status = "candidate";
        }
        branch.status = "active";
        session.activeDesignBranchId = branch.id;
      }
      session.version += 1;
      session.updatedAt = this.now();
      this.refreshProjection(state, session.id);
      return branch;
    });
  }

  async getBranch(branchId: string): Promise<DesignBranch> {
    return this.read((state) => this.assertBranch(state, branchId));
  }

  async listBranches(sessionId: SessionId): Promise<DesignBranch[]> {
    return this.read((state) => {
      getSession(state, sessionId);
      return state.branches.filter((branch) => branch.sessionId === sessionId);
    });
  }

  async updateBranch(
    branchId: string,
    patch: Partial<Pick<DesignBranch, "name" | "status" | "currentDesignArtifactId">>,
    expectedSessionVersion?: number,
  ): Promise<DesignBranch> {
    return this.write((state) => {
      const branch = this.assertBranch(state, branchId);
      const session = getSession(state, branch.sessionId);
      assertVersion(state, session, expectedSessionVersion);
      if (patch.name !== undefined) ensureNonBlank(patch.name, "name");
      if (patch.currentDesignArtifactId !== undefined) {
        const artifact = this.assertArtifactInSession(state, patch.currentDesignArtifactId, session.id);
        if (artifact.kind !== "design") throw new ValidationError("A branch can only point at a design artifact");
        if (artifact.designBranchId !== branch.id) throw new ValidationError("Design artifact belongs to another branch");
      }
      Object.assign(branch, patch);
      session.version += 1;
      session.updatedAt = this.now();
      this.refreshProjection(state, session.id);
      return branch;
    });
  }

  async createArtifact<TControl = unknown>(input: CreateArtifactInput<TControl>): Promise<Artifact<TControl>> {
    ensureNonBlank(input.body, "body");
    return this.write((state) => this.insertArtifact(state, input));
  }

  async getArtifact<TControl = unknown>(artifactId: string): Promise<Artifact<TControl>> {
    return this.read((state) => {
      const artifact = state.artifacts.find((candidate) => candidate.id === artifactId);
      if (!artifact) throw new NotFoundError("Artifact", artifactId);
      return artifact as Artifact<TControl>;
    });
  }

  async listArtifacts(filter: ListArtifactFilter): Promise<Artifact[]> {
    return this.read((state) => {
      getSession(state, filter.sessionId);
      return state.artifacts
        .filter(
          (artifact) =>
            artifact.sessionId === filter.sessionId &&
            (filter.kind === undefined || artifact.kind === filter.kind) &&
            (filter.designBranchId === undefined || artifact.designBranchId === filter.designBranchId) &&
            (filter.createdByRunId === undefined || artifact.createdByRunId === filter.createdByRunId),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }

  async getArtifactGraph(sessionId: SessionId, rootArtifactId?: string): Promise<ArtifactGraph> {
    return this.read((state) => {
      getSession(state, sessionId);
      const sessionArtifacts = state.artifacts.filter((artifact) => artifact.sessionId === sessionId);
      const sessionLinks = state.artifactLinks.filter((link) => link.sessionId === sessionId);
      if (!rootArtifactId) return { artifacts: sessionArtifacts, links: sessionLinks };
      this.assertArtifactInSession(state, rootArtifactId, sessionId);
      const ids = new Set<string>([rootArtifactId]);
      const queue = [rootArtifactId];
      while (queue.length > 0) {
        const id = queue.shift();
        for (const link of sessionLinks) {
          if (link.sourceArtifactId !== id && link.targetArtifactId !== id) continue;
          for (const relatedId of [link.sourceArtifactId, link.targetArtifactId]) {
            if (!ids.has(relatedId)) {
              ids.add(relatedId);
              queue.push(relatedId);
            }
          }
        }
      }
      return {
        artifacts: sessionArtifacts.filter((artifact) => ids.has(artifact.id)),
        links: sessionLinks.filter((link) => ids.has(link.sourceArtifactId) && ids.has(link.targetArtifactId)),
      };
    });
  }

  async createArtifactLink(input: CreateArtifactLinkInput): Promise<ArtifactLink> {
    return this.write((state) => this.insertArtifactLink(state, input));
  }

  async listArtifactLinks(sessionId: SessionId): Promise<ArtifactLink[]> {
    return this.read((state) => {
      getSession(state, sessionId);
      return state.artifactLinks.filter((link) => link.sessionId === sessionId);
    });
  }

  async isArtifactStale(artifactId: string): Promise<boolean> {
    return this.read((state) => {
      const artifact = state.artifacts.find((candidate) => candidate.id === artifactId);
      if (!artifact) throw new NotFoundError("Artifact", artifactId);
      const session = getSession(state, artifact.sessionId);
      return isArtifactStaleInState(
        artifact,
        session,
        state.branches.filter((branch) => branch.sessionId === session.id),
        state.artifacts.filter((candidate) => candidate.sessionId === session.id),
        state.artifactLinks.filter((link) => link.sessionId === session.id),
      );
    });
  }

  async listCurrentReviewsForDesign(
    sessionId: string,
    designArtifactId: string,
  ): Promise<Artifact[]> {
    return this.read((state) => {
      const session = getSession(state, sessionId);
      const design = this.assertArtifactInSession(state, designArtifactId, sessionId);
      if (design.kind !== "design") {
        throw new ValidationError(`Artifact ${designArtifactId} is not a design`);
      }
      return currentNonstaleReviewsForDesign(
        designArtifactId,
        session,
        state.branches.filter((branch) => branch.sessionId === sessionId),
        state.artifacts.filter((artifact) => artifact.sessionId === sessionId),
        state.artifactLinks.filter((link) => link.sessionId === sessionId),
      );
    });
  }

  async createRun(input: StartRunInput, kind: Run["kind"]): Promise<Run> {
    ensureNonBlank(input.idempotencyKey, "idempotencyKey");
    return this.write((state) => {
      const session = getSession(state, input.sessionId);
      const existing = state.runs.find(
        (run) => run.sessionId === input.sessionId && run.idempotencyKey === input.idempotencyKey,
      );
      if (existing) {
        if (existing.kind !== kind) throw new ConflictError("Idempotency key was already used for another run kind");
        return existing;
      }
      assertVersion(state, session, input.expectedSessionVersion);
      if (!state.participants.some((participant) => participant.id === input.requestedByParticipantId)) {
        throw new ValidationError(`Unknown requesting participant ${input.requestedByParticipantId}`);
      }
      for (const artifactId of this.inputArtifactIdsForAction(input.action)) {
        this.assertArtifactInSession(state, artifactId, session.id);
      }
      const run: Run = {
        id: this.id(),
        sessionId: session.id,
        kind,
        status: "queued",
        requestedByParticipantId: input.requestedByParticipantId,
        idempotencyKey: input.idempotencyKey,
        inputArtifactIds: this.inputArtifactIdsForAction(input.action),
        outputArtifactIds: [],
        createdAt: this.now(),
        sessionVersionAtStart: session.version,
        metadata: { action: clone(input.action) },
      };
      state.runs.push(run);
      this.refreshProjection(state, session.id);
      return run;
    });
  }

  async getRun(runId: string): Promise<Run> {
    return this.read((state) => this.assertRun(state, runId));
  }

  async listRuns(sessionId: SessionId): Promise<Run[]> {
    return this.read((state) => {
      getSession(state, sessionId);
      return state.runs.filter((run) => run.sessionId === sessionId);
    });
  }

  async updateRun(
    runId: string,
    patch: Partial<
      Pick<Run, "status" | "inputArtifactIds" | "outputArtifactIds" | "startedAt" | "completedAt" | "error" | "metadata">
    >,
  ): Promise<Run> {
    return this.write((state) => {
      const run = this.assertRun(state, runId);
      Object.assign(run, clone(patch));
      this.refreshProjection(state, run.sessionId);
      return run;
    });
  }

  async createModelCall(input: CreateModelCallInput): Promise<ModelCall> {
    return this.write((state) => {
      const run = this.assertRun(state, input.runId);
      const snapshot = state.contextSnapshots.find((candidate) => candidate.id === input.contextSnapshotId);
      if (!snapshot || snapshot.runId !== run.id) {
        throw new ValidationError("Context snapshot must belong to the model call run");
      }
      const call: ModelCall = {
        ...clone(input),
        id: input.id ?? this.id(),
        createdAt: input.createdAt ?? this.now(),
      };
      if (state.modelCalls.some((candidate) => candidate.id === call.id)) {
        throw new ConflictError(`Model call ${call.id} already exists`);
      }
      state.modelCalls.push(call);
      return call;
    });
  }

  async getModelCall(modelCallId: string): Promise<ModelCall> {
    return this.read((state) => this.assertModelCall(state, modelCallId));
  }

  async listModelCalls(runId: string): Promise<ModelCall[]> {
    return this.read((state) => {
      this.assertRun(state, runId);
      return state.modelCalls.filter((call) => call.runId === runId);
    });
  }

  async updateModelCall(
    modelCallId: string,
    patch: Partial<Omit<ModelCall, "id" | "runId" | "createdAt">>,
  ): Promise<ModelCall> {
    return this.write((state) => {
      const call = this.assertModelCall(state, modelCallId);
      Object.assign(call, clone(patch));
      return call;
    });
  }

  async claimReviewerRetry(
    input: ClaimReviewerRetryInput,
  ): Promise<ClaimReviewerRetryResult> {
    return this.write((state) => {
      const run = this.assertRun(state, input.runId);
      const failedCall = this.assertModelCall(state, input.failedModelCallId);
      if (failedCall.runId !== run.id) {
        throw new ValidationError("Model call does not belong to the requested run");
      }
      if (run.kind !== "review" && run.kind !== "review-batch") {
        throw new ValidationError("Only review runs support model-call retry");
      }
      const expectedReviewerAgentIds = reviewerAgentIdsForRun(run);
      if (!expectedReviewerAgentIds.includes(failedCall.agentConfigId)) {
        throw new ValidationError("Model call is not an originally requested reviewer");
      }
      const agent = state.agentConfigs.find((candidate) => candidate.id === failedCall.agentConfigId);
      if (!agent || agent.role !== "reviewer") {
        throw new ValidationError("Only reviewer model calls can be retried");
      }
      const isInterruptedRetry =
        failedCall.status === "cancelled" && Boolean(failedCall.retryOfModelCallId);
      if (failedCall.status !== "failed" && !isInterruptedRetry) {
        throw new ConflictError("Only failed model calls or cancelled retry attempts can be retried", {
          modelCallId: failedCall.id,
          status: failedCall.status,
        });
      }

      // This durable lineage check makes repeat clicks and process restarts idempotent.
      const existingRetry = state.modelCalls.find(
        (candidate) => candidate.retryOfModelCallId === failedCall.id,
      );
      if (existingRetry) {
        const existingSnapshot = state.contextSnapshots.find(
          (candidate) => candidate.id === existingRetry.contextSnapshotId,
        );
        if (!existingSnapshot) {
          throw new Error(`Retry call ${existingRetry.id} has no context snapshot`);
        }
        return {
          claimed: false,
          run,
          modelCall: existingRetry,
          contextSnapshot: existingSnapshot,
        };
      }

      const session = getSession(state, run.sessionId);
      if (session.status !== "active") {
        throw new ConflictError("Reviewer calls cannot be retried after the session is closed", {
          sessionId: session.id,
          status: session.status,
        });
      }
      if (run.status !== "failed" && run.status !== "partially-succeeded") {
        throw new ConflictError("Only completed failed or partially succeeded review runs can be retried", {
          runId: run.id,
          status: run.status,
        });
      }
      const agentCalls = state.modelCalls.filter(
        (candidate) => candidate.runId === run.id && candidate.agentConfigId === failedCall.agentConfigId,
      );
      const maximumAttempt = agentCalls.reduce(
        (maximum, candidate) => Math.max(maximum, candidate.attempt),
        0,
      );
      if (failedCall.attempt !== maximumAttempt) {
        throw new ConflictError("Only the latest failed attempt can be retried", {
          modelCallId: failedCall.id,
          latestAttempt: maximumAttempt,
        });
      }
      if (agentCalls.some((candidate) => candidate.status === "succeeded")) {
        throw new ConflictError("This reviewer already succeeded in the run", {
          agentConfigId: failedCall.agentConfigId,
        });
      }

      const originalSnapshot = state.contextSnapshots.find(
        (candidate) => candidate.id === failedCall.contextSnapshotId,
      );
      if (!originalSnapshot) {
        throw new Error(`Failed call ${failedCall.id} has no context snapshot`);
      }
      const reviewedDesigns = originalSnapshot.sourceArtifactIds
        .map((artifactId) => state.artifacts.find((artifact) => artifact.id === artifactId))
        .filter(
          (artifact): artifact is Artifact =>
            artifact?.sessionId === run.sessionId && artifact.kind === "design",
        );
      if (reviewedDesigns.length !== 1) {
        throw new ValidationError(
          `Reviewer context ${originalSnapshot.id} must contain exactly one frozen design`,
        );
      }
      if (
        this.runInputsAreStale(
          state,
          run,
          reviewedDesigns[0]?.designBranchId,
        )
      ) {
        throw new ConflictError(
          "The reviewed design context is stale; start a new review instead",
          { runId: run.id, designArtifactId: reviewedDesigns[0]?.id },
        );
      }
      const timestamp = this.now();
      const contextSnapshot: ContextSnapshot = {
        id: input.contextSnapshotId,
        runId: run.id,
        modelCallId: input.modelCallId,
        systemPrompt: originalSnapshot.systemPrompt,
        messages: clone(originalSnapshot.messages),
        sourceArtifactIds: [...originalSnapshot.sourceArtifactIds],
        contentHash: originalSnapshot.contentHash,
        createdAt: timestamp,
      };
      const modelCall: ModelCall = {
        id: input.modelCallId,
        runId: run.id,
        retryOfModelCallId: failedCall.id,
        agentConfigId: failedCall.agentConfigId,
        provider: failedCall.provider,
        model: failedCall.model,
        contextSnapshotId: contextSnapshot.id,
        status: "queued",
        attempt: maximumAttempt + 1,
        createdAt: timestamp,
      };
      if (state.contextSnapshots.some((candidate) => candidate.id === contextSnapshot.id)) {
        throw new ConflictError(`Context snapshot ${contextSnapshot.id} already exists`);
      }
      if (state.modelCalls.some((candidate) => candidate.id === modelCall.id)) {
        throw new ConflictError(`Model call ${modelCall.id} already exists`);
      }
      state.contextSnapshots.push(contextSnapshot);
      state.modelCalls.push(modelCall);
      run.status = "running";
      delete run.completedAt;
      delete run.error;
      run.metadata = {
        ...run.metadata,
        retryingModelCallId: modelCall.id,
        retryingAgentConfigId: modelCall.agentConfigId,
      };
      this.refreshProjection(state, run.sessionId, timestamp);
      return { claimed: true, run, modelCall, contextSnapshot };
    });
  }

  async startReviewerRetry(runId: string, modelCallId: string): Promise<ModelCall> {
    return this.write((state) => {
      const run = this.assertRun(state, runId);
      const call = this.assertModelCall(state, modelCallId);
      if (call.runId !== run.id) {
        throw new ValidationError("Model call does not belong to the requested run");
      }
      if (!call.retryOfModelCallId) {
        throw new ValidationError("Model call is not a reviewer retry attempt");
      }
      if (call.status !== "queued") {
        throw new ConflictError("Only queued reviewer retry attempts can be started", {
          modelCallId: call.id,
          status: call.status,
        });
      }
      call.status = "running";
      return call;
    });
  }

  async abortReviewerRetry(
    runId: string,
    modelCallId: string,
  ): Promise<AbortReviewerRetryResult> {
    return this.write((state) => {
      const run = this.assertRun(state, runId);
      const call = this.assertModelCall(state, modelCallId);
      if (call.runId !== run.id) {
        throw new ValidationError("Model call does not belong to the requested run");
      }
      if (!call.retryOfModelCallId) {
        throw new ValidationError("Model call is not a reviewer retry attempt");
      }
      if (call.status !== "queued" && call.status !== "running") {
        throw new ConflictError("Only queued or running reviewer retry attempts can be aborted", {
          modelCallId: call.id,
          status: call.status,
        });
      }
      Object.assign(call, {
        status: "cancelled" as const,
        completedAt: this.now(),
        error: {
          code: "interrupted",
          message: "Reviewer retry attempt was interrupted",
          retryable: true,
        },
      });
      this.recomputeReviewRunStatusInState(state, run);
      this.refreshProjection(state, run.sessionId);
      return { run, modelCall: call };
    });
  }

  async completeReviewerRetry<TControl = unknown>(
    input: CommitModelOutputInput<TControl>,
  ): Promise<CompleteReviewerRetryResult<TControl>> {
    return this.write((state) => {
      const run = this.assertRun(state, input.runId);
      const call = this.assertModelCall(state, input.modelCallId);
      if (call.runId !== run.id) throw new ValidationError("Model call does not belong to run");
      if (!call.retryOfModelCallId) {
        throw new ValidationError("Model call is not a reviewer retry attempt");
      }
      if (call.status !== "queued" && call.status !== "running") {
        throw new ConflictError("Reviewer retry attempt is already complete", {
          modelCallId: call.id,
          status: call.status,
        });
      }
      if (input.artifact.sessionId !== run.sessionId) {
        throw new ValidationError("Output artifact must belong to run session");
      }
      const stale =
        run.status === "superseded" ||
        this.runInputsAreStale(state, run, input.artifact.designBranchId);
      const artifact = this.insertArtifact(state, {
        ...input.artifact,
        createdByRunId: run.id,
        metadata: {
          ...(input.artifact.metadata ?? {}),
          ...(stale ? { basedOnStaleContext: true, stale: true } : {}),
        },
      });
      for (const link of input.links ?? []) {
        this.insertArtifactLink(state, {
          ...link,
          sessionId: run.sessionId,
          sourceArtifactId: artifact.id,
        });
      }
      Object.assign(call, clone(input.modelCallPatch ?? {}), {
        status: "succeeded" as const,
        completedAt: this.now(),
      });
      run.outputArtifactIds = [...new Set([...run.outputArtifactIds, artifact.id])];
      if (stale) {
        run.status = "superseded";
        run.completedAt ??= this.now();
      } else {
        this.recomputeReviewRunStatusInState(state, run);
      }
      this.refreshProjection(state, run.sessionId);
      return { artifact, run };
    });
  }

  async failReviewerRetry(input: FailReviewerRetryInput): Promise<Run> {
    return this.write((state) => {
      const run = this.assertRun(state, input.runId);
      const call = this.assertModelCall(state, input.modelCallId);
      if (call.runId !== run.id) throw new ValidationError("Model call does not belong to run");
      if (!call.retryOfModelCallId) {
        throw new ValidationError("Model call is not a reviewer retry attempt");
      }
      if (call.status === "queued" || call.status === "running") {
        Object.assign(call, {
          status: input.status,
          error: clone(input.error),
          latencyMs: input.latencyMs,
          completedAt: this.now(),
        });
      }
      this.recomputeReviewRunStatusInState(state, run);
      this.refreshProjection(state, run.sessionId);
      return run;
    });
  }

  async createContextSnapshot(input: CreateContextSnapshotInput): Promise<ContextSnapshot> {
    return this.write((state) => {
      this.assertRun(state, input.runId);
      for (const artifactId of input.sourceArtifactIds) {
        this.assertArtifactInSession(state, artifactId, this.assertRun(state, input.runId).sessionId);
      }
      const snapshot: ContextSnapshot = {
        ...clone(input),
        id: input.id ?? this.id(),
        contentHash: sha256(JSON.stringify({ systemPrompt: input.systemPrompt, messages: input.messages })),
        createdAt: input.createdAt ?? this.now(),
      };
      if (state.contextSnapshots.some((candidate) => candidate.id === snapshot.id)) {
        throw new ConflictError(`Context snapshot ${snapshot.id} already exists`);
      }
      state.contextSnapshots.push(snapshot);
      return snapshot;
    });
  }

  async getContextSnapshot(contextSnapshotId: string): Promise<ContextSnapshot> {
    return this.read((state) => {
      const snapshot = state.contextSnapshots.find((candidate) => candidate.id === contextSnapshotId);
      if (!snapshot) throw new NotFoundError("Context snapshot", contextSnapshotId);
      return snapshot;
    });
  }

  async listContextSnapshots(runId: string): Promise<ContextSnapshot[]> {
    return this.read((state) => {
      this.assertRun(state, runId);
      return state.contextSnapshots.filter((snapshot) => snapshot.runId === runId);
    });
  }

  async commitModelOutput<TControl = unknown>(
    input: CommitModelOutputInput<TControl>,
  ): Promise<Artifact<TControl>> {
    return this.write((state) => {
      const run = this.assertRun(state, input.runId);
      const call = this.assertModelCall(state, input.modelCallId);
      if (call.runId !== run.id) throw new ValidationError("Model call does not belong to run");
      if (input.artifact.sessionId !== run.sessionId) throw new ValidationError("Output artifact must belong to run session");
      const stale =
        run.status === "superseded" ||
        this.runInputsAreStale(state, run, input.artifact.designBranchId) ||
        this.currentReviewSetChanged(state, run, input.expectedCurrentReviewSet);
      const artifact = this.insertArtifact(state, {
        ...input.artifact,
        createdByRunId: run.id,
        metadata: {
          ...(input.artifact.metadata ?? {}),
          ...(stale ? { basedOnStaleContext: true, stale: true } : {}),
        },
      });
      for (const link of input.links ?? []) {
        this.insertArtifactLink(state, {
          ...link,
          sessionId: run.sessionId,
          sourceArtifactId: artifact.id,
        });
      }
      Object.assign(call, clone(input.modelCallPatch ?? {}), {
        status: "succeeded" as const,
        completedAt: this.now(),
      });
      run.outputArtifactIds = [...new Set([...run.outputArtifactIds, artifact.id])];
      if (stale) {
        run.status = "superseded";
        run.completedAt ??= this.now();
      } else if (input.runStatus) {
        run.status = input.runStatus;
        run.completedAt = this.now();
      }
      if (input.makeCurrentDesign && !stale) {
        if (artifact.kind !== "design" || !artifact.designBranchId) {
          throw new ValidationError("Only a branch-associated design artifact can become current");
        }
        const branch = this.assertBranchInSession(state, artifact.designBranchId, run.sessionId);
        branch.currentDesignArtifactId = artifact.id;
      }
      this.refreshProjection(state, run.sessionId);
      return artifact;
    });
  }

  async getSessionProjection(sessionId: SessionId): Promise<SessionProjection> {
    return this.read((state) => getProjection(state, sessionId));
  }

  async rebuildSessionProjection(sessionId: SessionId): Promise<SessionProjection> {
    return this.write((state) => this.refreshProjection(state, sessionId));
  }

  async acceptDesign(
    sessionId: SessionId,
    designArtifactId: string,
    author: import("../../shared/types.js").ParticipantRef,
    note = "Accepted for implementation.",
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Artifact> {
    ensureNonBlank(note, "note");
    return this.write((state) => {
      const session = getSession(state, sessionId);
      if (idempotencyKey) {
        const existing = state.artifacts.find(
          (artifact) =>
            artifact.sessionId === sessionId &&
            artifact.kind === "decision-record" &&
            artifact.metadata.idempotencyKey === idempotencyKey,
        );
        if (existing) return existing;
      }
      assertVersion(state, session, expectedVersion);
      const design = this.assertArtifactInSession(state, designArtifactId, sessionId);
      if (design.kind !== "design") throw new ValidationError("Only a design artifact can be accepted");
      const decision = this.insertArtifact(state, {
        sessionId,
        kind: "decision-record",
        author,
        body: note,
        ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
        metadata: { decision: "accept", ...(idempotencyKey ? { idempotencyKey } : {}) },
      });
      this.insertArtifactLink(state, {
        sessionId,
        sourceArtifactId: decision.id,
        targetArtifactId: design.id,
        kind: "derived-from",
        metadata: { relation: "accepts" },
      });
      session.status = "accepted";
      session.acceptedDesignArtifactId = design.id;
      if (design.designBranchId) {
        session.activeDesignBranchId = design.designBranchId;
        for (const branch of state.branches.filter((candidate) => candidate.sessionId === sessionId)) {
          branch.status = branch.id === design.designBranchId ? "accepted" : "candidate";
        }
      }
      session.updatedAt = this.now();
      this.refreshProjection(state, sessionId);
      return decision;
    });
  }

  private async read<T>(operation: (state: CouncilDatabase) => T): Promise<T> {
    await this.initialize();
    await this.writeQueue;
    return clone(operation(this.requireState()));
  }

  private async write<T>(operation: (state: CouncilDatabase) => T): Promise<T> {
    await this.initialize();
    const pending = this.writeQueue.then(async () => {
      const draft = clone(this.requireState());
      const result = operation(draft);
      await this.persist(draft);
      this.state = draft;
      return clone(result);
    });
    this.writeQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private requireState(): CouncilDatabase {
    if (!this.state) throw new Error("Council store is not initialized");
    return this.state;
  }

  private async persist(state: CouncilDatabase): Promise<void> {
    const temporaryPath = `${this.options.filePath}.${process.pid}.${this.id()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, this.options.filePath);
  }

  private insertArtifact<TControl>(state: CouncilDatabase, input: CreateArtifactInput<TControl>): Artifact<TControl> {
    ensureNonBlank(input.body, "body");
    const session = getSession(state, input.sessionId);
    if (!state.participants.some((participant) => participant.id === input.author.id)) {
      throw new ValidationError(`Unknown artifact author ${input.author.id}`);
    }
    if (input.designBranchId) this.assertBranchInSession(state, input.designBranchId, session.id);
    if (input.createdByRunId) {
      const run = this.assertRun(state, input.createdByRunId);
      if (run.sessionId !== session.id) throw new ValidationError("Creating run must belong to artifact session");
    }
    const artifact: Artifact<TControl> = {
      id: input.id ?? this.id(),
      sessionId: session.id,
      kind: input.kind,
      author: clone(input.author),
      body: input.body,
      ...(input.control !== undefined ? { control: clone(input.control) } : {}),
      ...(input.designBranchId ? { designBranchId: input.designBranchId } : {}),
      createdAt: this.now(),
      ...(input.createdByRunId ? { createdByRunId: input.createdByRunId } : {}),
      round:
        input.round ??
        state.artifacts
          .filter((candidate) => candidate.sessionId === session.id)
          .reduce((maximum, candidate) => Math.max(maximum, candidate.round), -1) +
          1,
      contentType: "text/markdown",
      contentHash: sha256(input.body),
      metadata: clone(input.metadata ?? {}),
    };
    if (state.artifacts.some((candidate) => candidate.id === artifact.id)) {
      throw new ConflictError(`Artifact ${artifact.id} already exists; artifacts are immutable`);
    }
    state.artifacts.push(artifact as Artifact);
    session.version += 1;
    session.updatedAt = artifact.createdAt;
    if (artifact.author.kind === "human" && artifact.kind === "human-message") {
      for (const run of state.runs.filter(
        (candidate) =>
          candidate.sessionId === session.id &&
          (candidate.status === "queued" || candidate.status === "running") &&
          candidate.createdAt <= artifact.createdAt,
      )) {
        run.status = "superseded";
        run.metadata = { ...run.metadata, supersededByArtifactId: artifact.id };
      }
    }
    this.refreshProjection(state, session.id, artifact.createdAt);
    return artifact;
  }

  private insertArtifactLink(state: CouncilDatabase, input: CreateArtifactLinkInput): ArtifactLink {
    getSession(state, input.sessionId);
    this.assertArtifactInSession(state, input.sourceArtifactId, input.sessionId);
    this.assertArtifactInSession(state, input.targetArtifactId, input.sessionId);
    const existing = state.artifactLinks.find(
      (link) =>
        link.sourceArtifactId === input.sourceArtifactId &&
        link.targetArtifactId === input.targetArtifactId &&
        link.kind === input.kind,
    );
    if (existing) return existing;
    const link: ArtifactLink = {
      id: input.id ?? this.id(),
      sessionId: input.sessionId,
      sourceArtifactId: input.sourceArtifactId,
      targetArtifactId: input.targetArtifactId,
      kind: input.kind,
      createdAt: this.now(),
      metadata: clone(input.metadata ?? {}),
    };
    state.artifactLinks.push(link);
    this.refreshProjection(state, input.sessionId, link.createdAt);
    return link;
  }

  private refreshProjection(state: CouncilDatabase, sessionId: SessionId, now = this.now()): SessionProjection {
    const session = getSession(state, sessionId);
    const projection = buildSessionProjection({
      session,
      branches: state.branches.filter((branch) => branch.sessionId === sessionId),
      artifacts: state.artifacts.filter((artifact) => artifact.sessionId === sessionId),
      links: state.artifactLinks.filter((link) => link.sessionId === sessionId),
      runs: state.runs.filter((run) => run.sessionId === sessionId),
      now,
    });
    const existingIndex = state.projections.findIndex((candidate) => candidate.sessionId === sessionId);
    if (existingIndex === -1) state.projections.push(projection);
    else state.projections[existingIndex] = projection;
    return projection;
  }

  private assertArtifactInSession(state: CouncilDatabase, artifactId: string, sessionId: string): Artifact {
    const artifact = state.artifacts.find((candidate) => candidate.id === artifactId);
    if (!artifact) throw new NotFoundError("Artifact", artifactId);
    if (artifact.sessionId !== sessionId) throw new ValidationError("Artifact belongs to another session");
    return artifact;
  }

  private assertBranch(state: CouncilDatabase, branchId: string): DesignBranch {
    const branch = state.branches.find((candidate) => candidate.id === branchId);
    if (!branch) throw new NotFoundError("Design branch", branchId);
    return branch;
  }

  private assertBranchInSession(state: CouncilDatabase, branchId: string, sessionId: string): DesignBranch {
    const branch = this.assertBranch(state, branchId);
    if (branch.sessionId !== sessionId) throw new ValidationError("Branch belongs to another session");
    return branch;
  }

  private assertRun(state: CouncilDatabase, runId: string): Run {
    const run = state.runs.find((candidate) => candidate.id === runId);
    if (!run) throw new NotFoundError("Run", runId);
    return run;
  }

  private assertModelCall(state: CouncilDatabase, modelCallId: string): ModelCall {
    const call = state.modelCalls.find((candidate) => candidate.id === modelCallId);
    if (!call) throw new NotFoundError("Model call", modelCallId);
    return call;
  }

  private recomputeReviewRunStatusInState(
    state: CouncilDatabase,
    run: Run,
  ): void {
    if (run.kind !== "review" && run.kind !== "review-batch") {
      throw new ValidationError("Only review runs have reviewer outcome status");
    }
    if (run.status === "cancelled" || run.status === "superseded") return;
    const expectedReviewerAgentIds = reviewerAgentIdsForRun(run);
    const expectedAgentIds = new Set(expectedReviewerAgentIds);
    const calls = state.modelCalls.filter(
      (call) => call.runId === run.id && expectedAgentIds.has(call.agentConfigId),
    );
    const succeededAgentIds = expectedReviewerAgentIds.filter((agentId) =>
      calls.some(
        (call) => call.agentConfigId === agentId && call.status === "succeeded",
      ),
    );
    const active = calls.some(
      (call) => call.status === "queued" || call.status === "running",
    );
    const failedAgentIds = expectedReviewerAgentIds.filter(
      (agentId) => !succeededAgentIds.includes(agentId),
    );
    const metadata = { ...run.metadata };
    delete metadata.retryingModelCallId;
    delete metadata.retryingAgentConfigId;
    run.metadata = {
      ...metadata,
      failedAgentIds,
      succeededReviewerCount: succeededAgentIds.length,
    };
    if (active) {
      run.status = "running";
      delete run.completedAt;
      delete run.error;
      return;
    }

    run.status =
      succeededAgentIds.length === expectedReviewerAgentIds.length
        ? "succeeded"
        : succeededAgentIds.length > 0
          ? "partially-succeeded"
          : "failed";
    run.completedAt = this.now();
    if (run.status === "failed") {
      run.error = {
        code: "review_batch_failed",
        message: "All requested reviewers failed",
        retryable: true,
      };
    } else {
      delete run.error;
    }
  }

  private inputArtifactIdsForAction(action: StartRunInput["action"]): string[] {
    switch (action.type) {
      case "review-design":
      case "verify-design":
      case "finish":
        return [action.designArtifactId];
      case "revise-design":
        return [
          action.designArtifactId,
          ...(action.includeReviewArtifactIds ?? []),
          ...(action.includeHumanArtifactIds ?? []),
          ...(action.includeReviewSummaryArtifactId
            ? [action.includeReviewSummaryArtifactId]
            : []),
        ];
      case "ask-reviewer":
        return [action.reviewArtifactId];
      case "ask-designer":
        return [action.designArtifactId];
      case "summarize-reviews":
        return [action.designArtifactId, ...action.reviewArtifactIds];
      case "produce-alternative":
        return [action.fromBriefArtifactId];
      default:
        return [];
    }
  }

  private runInputsAreStale(state: CouncilDatabase, run: Run, branchId?: string): boolean {
    const supersedingHumanInput = state.artifacts.some(
      (artifact) =>
        artifact.sessionId === run.sessionId &&
        artifact.author.kind === "human" &&
        artifact.kind === "human-message" &&
        artifact.createdAt > run.createdAt,
    );
    if (supersedingHumanInput) return true;
    if (!branchId) return false;
    const branch = state.branches.find((candidate) => candidate.id === branchId);
    const inputDesignIds = run.inputArtifactIds.filter(
      (id) => state.artifacts.find((artifact) => artifact.id === id)?.kind === "design",
    );
    if (inputDesignIds.length === 0 || !branch?.currentDesignArtifactId) return false;
    return !inputDesignIds.includes(branch.currentDesignArtifactId);
  }

  private currentReviewSetChanged(
    state: CouncilDatabase,
    run: Run,
    expected:
      | {
          designArtifactId: string;
          reviewArtifactIds: string[];
          reviewerConversationArtifactIds?: string[];
        }
      | undefined,
  ): boolean {
    if (!expected) return false;
    const session = getSession(state, run.sessionId);
    const currentIds = currentNonstaleReviewsForDesign(
      expected.designArtifactId,
      session,
      state.branches.filter((branch) => branch.sessionId === run.sessionId),
      state.artifacts.filter((artifact) => artifact.sessionId === run.sessionId),
      state.artifactLinks.filter((link) => link.sessionId === run.sessionId),
    ).map((review) => review.id);
    if (!sameStringSet(currentIds, expected.reviewArtifactIds)) return true;
    if (expected.reviewerConversationArtifactIds === undefined) return false;
    const sessionArtifacts = state.artifacts.filter(
      (artifact) => artifact.sessionId === run.sessionId,
    );
    const sessionLinks = state.artifactLinks.filter(
      (link) => link.sessionId === run.sessionId,
    );
    const currentConversationIds = conversationArtifactsForTargets(
      expected.reviewArtifactIds,
      sessionArtifacts,
      sessionLinks,
    ).map((artifact) => artifact.id);
    return !sameStringSet(
      currentConversationIds,
      expected.reviewerConversationArtifactIds,
    );
  }
}

function sameStringSet(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((value) => right.includes(value))
  );
}
