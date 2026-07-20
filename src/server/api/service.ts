import type {
  AcceptDesignInput,
  AddHumanMessageInput,
  AgentConfig,
  Artifact,
  CreateSessionInput,
  DesignSession,
  DesignSessionView,
  HumanMessageControl,
  ParticipantRef,
  Run,
  StartRunInput,
} from "../../shared/types.js";
import { ValidationError, VersionConflictError } from "../../shared/errors.js";
import type { CouncilStore } from "../store/types.js";
import { ManualCouncilOrchestrator } from "../orchestrator/orchestrator.js";

export class CouncilService {
  constructor(
    private readonly store: CouncilStore,
    private readonly orchestrator: ManualCouncilOrchestrator,
  ) {}

  readonly sessions = {
    create: async (input: CreateSessionInput): Promise<DesignSession> =>
      await this.store.createSession(input),

    list: async (): Promise<DesignSession[]> => await this.store.listSessions(),

    get: async (
      sessionId: string,
    ): Promise<DesignSessionView & { agents: AgentConfig[] }> => {
      const [session, projection, branches, artifacts, links, runs] = await Promise.all([
        this.store.getSession(sessionId),
        this.store.getSessionProjection(sessionId),
        this.store.listBranches(sessionId),
        this.store.listArtifacts({ sessionId }),
        this.store.listArtifactLinks(sessionId),
        this.store.listRuns(sessionId),
      ]);
      const modelCalls = (
        await Promise.all(runs.map((run) => this.store.listModelCalls(run.id)))
      ).flat();
      const agentIds = new Set(
        [
          session.settings.defaultDesignerAgentId,
          ...session.settings.defaultReviewerAgentIds,
          session.settings.defaultAdjudicatorAgentId,
          session.settings.defaultVerifierAgentId,
        ].filter((id): id is string => Boolean(id)),
      );
      const agents = (await this.store.listAgentConfigs()).filter((agent) =>
        agentIds.has(agent.id),
      );
      return { session, projection, branches, artifacts, links, runs, modelCalls, agents };
    },

    addHumanMessage: async (
      sessionId: string,
      input: AddHumanMessageInput,
    ): Promise<Artifact<HumanMessageControl>> => {
      const session = await this.store.getSession(sessionId);
      if (session.status !== "active") throw new ValidationError("The session is not active");
      if (input.expectedSessionVersion !== undefined && input.expectedSessionVersion !== session.version) {
        throw new VersionConflictError(
          input.expectedSessionVersion,
          session.version,
          await this.store.getSessionProjection(sessionId),
        );
      }
      const author = await this.humanAuthor(session.createdByUserId);
      const referencedArtifactIds = [...new Set(input.referencedArtifactIds ?? [])];
      for (const artifactId of referencedArtifactIds) {
        const artifact = await this.store.getArtifact(artifactId);
        if (artifact.sessionId !== sessionId) {
          throw new ValidationError(`Referenced artifact ${artifactId} belongs to another session`);
        }
      }
      const control: HumanMessageControl = input.control ?? {
        intents: ["general-discussion"],
        referencedArtifactIds,
        changesAuthoritativeRequirements: false,
        likelyInvalidatesCurrentReviews: false,
      };
      const artifact = await this.store.createArtifact({
        sessionId,
        kind: "human-message",
        author,
        body: input.body,
        control,
        metadata: { authoritative: control.changesAuthoritativeRequirements },
      });
      await Promise.all(
        referencedArtifactIds.map((targetArtifactId) =>
          this.store.createArtifactLink({
            sessionId,
            sourceArtifactId: artifact.id,
            targetArtifactId,
            kind: "responds-to",
          }),
        ),
      );
      return artifact;
    },

    acceptDesign: async (
      sessionId: string,
      input: AcceptDesignInput,
    ): Promise<Artifact> => {
      const session = await this.store.getSession(sessionId);
      return await this.store.acceptDesign(
        sessionId,
        input.designArtifactId,
        await this.humanAuthor(session.createdByUserId),
        input.note,
        input.expectedSessionVersion,
        input.idempotencyKey,
      );
    },

    archive: async (sessionId: string): Promise<void> => {
      await this.store.updateSession(sessionId, { status: "archived" });
    },
  };

  readonly artifacts = {
    get: async (artifactId: string): Promise<Artifact> =>
      await this.store.getArtifact(artifactId),
  };

  readonly runs = {
    enqueue: async (input: StartRunInput): Promise<Run> =>
      await this.orchestrator.enqueue(input),

    start: async (input: StartRunInput): Promise<Run> =>
      await this.orchestrator.start(input),

    get: async (runId: string) => {
      const [run, modelCalls, contextSnapshots] = await Promise.all([
        this.store.getRun(runId),
        this.store.listModelCalls(runId),
        this.store.listContextSnapshots(runId),
      ]);
      return { run, modelCalls, contextSnapshots };
    },

    cancel: async (runId: string): Promise<Run> =>
      await this.orchestrator.cancel(runId),

    retryModelCall: async (runId: string, modelCallId: string) =>
      await this.orchestrator.enqueueReviewerRetry(runId, modelCallId),

    abortModelCall: async (runId: string, modelCallId: string) =>
      await this.orchestrator.abortReviewerRetry(runId, modelCallId),
  };

  private async humanAuthor(userId: string): Promise<ParticipantRef> {
    const participant = await this.store.getParticipant(`user:${userId}`);
    return {
      id: participant.id,
      kind: participant.kind,
      displayName: participant.displayName,
    };
  }
}
