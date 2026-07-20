import type {
  AgentConfig,
  Artifact,
  ArtifactGraph,
  ArtifactId,
  ArtifactKind,
  ArtifactLink,
  ArtifactLinkKind,
  ContextSnapshot,
  DesignBranch,
  DesignBranchId,
  DesignSession,
  JsonObject,
  ModelCall,
  Participant,
  ParticipantRef,
  Run,
  RunId,
  SessionId,
  SessionProjection,
  StartRunInput,
} from "../../shared/types.js";

export interface CouncilDatabase {
  schemaVersion: 1;
  sessions: DesignSession[];
  branches: DesignBranch[];
  participants: Participant[];
  agentConfigs: AgentConfig[];
  artifacts: Artifact[];
  artifactLinks: ArtifactLink[];
  runs: Run[];
  modelCalls: ModelCall[];
  contextSnapshots: ContextSnapshot[];
  projections: SessionProjection[];
}

export interface CreateArtifactInput<TControl = unknown> {
  id?: ArtifactId;
  sessionId: SessionId;
  kind: ArtifactKind;
  author: ParticipantRef;
  body: string;
  control?: TControl;
  designBranchId?: DesignBranchId;
  createdByRunId?: RunId;
  round?: number;
  metadata?: JsonObject;
}

export interface CreateArtifactLinkInput {
  id?: string;
  sessionId: SessionId;
  sourceArtifactId: ArtifactId;
  targetArtifactId: ArtifactId;
  kind: ArtifactLinkKind;
  metadata?: JsonObject;
}

export interface CreateBranchInput {
  id?: DesignBranchId;
  sessionId: SessionId;
  name: string;
  parentBranchId?: DesignBranchId;
  forkedFromArtifactId?: ArtifactId;
  currentDesignArtifactId?: ArtifactId;
  status?: DesignBranch["status"];
  makeActive?: boolean;
  expectedSessionVersion?: number;
}

export interface CreateModelCallInput
  extends Omit<ModelCall, "id" | "createdAt" | "completedAt"> {
  id?: string;
  createdAt?: string;
}

export interface CreateContextSnapshotInput
  extends Omit<ContextSnapshot, "id" | "createdAt" | "contentHash"> {
  id?: string;
  createdAt?: string;
}

export interface ClaimReviewerRetryInput {
  runId: RunId;
  failedModelCallId: string;
  modelCallId: string;
  contextSnapshotId: string;
}

export interface ClaimReviewerRetryResult {
  claimed: boolean;
  run: Run;
  modelCall: ModelCall;
  contextSnapshot: ContextSnapshot;
}

export interface CompleteReviewerRetryResult<TControl = unknown> {
  artifact: Artifact<TControl>;
  run: Run;
}

export interface AbortReviewerRetryResult {
  run: Run;
  modelCall: ModelCall;
}

export interface FailReviewerRetryInput {
  runId: RunId;
  modelCallId: string;
  status: Extract<ModelCall["status"], "failed" | "cancelled">;
  error: NonNullable<ModelCall["error"]>;
  latencyMs: number;
}

export interface CommitModelOutputInput<TControl = unknown> {
  runId: RunId;
  modelCallId: string;
  artifact: Omit<CreateArtifactInput<TControl>, "createdByRunId">;
  links?: Array<Omit<CreateArtifactLinkInput, "sessionId" | "sourceArtifactId">>;
  makeCurrentDesign?: boolean;
  modelCallPatch?: Partial<
    Pick<
      ModelCall,
      | "inputTokens"
      | "outputTokens"
      | "reasoningTokens"
      | "estimatedCost"
      | "latencyMs"
      | "providerRequestId"
      | "finishReason"
      | "rawMetadata"
    >
  >;
  runStatus?: Extract<Run["status"], "succeeded" | "partially-succeeded">;
  expectedCurrentReviewSet?: {
    designArtifactId: ArtifactId;
    reviewArtifactIds: ArtifactId[];
    reviewerConversationArtifactIds?: ArtifactId[];
  };
}

export interface ListArtifactFilter {
  sessionId: SessionId;
  kind?: ArtifactKind;
  designBranchId?: DesignBranchId;
  createdByRunId?: RunId;
}

export interface CouncilStore {
  initialize(): Promise<void>;
  snapshot(): Promise<CouncilDatabase>;

  createSession(input: import("../../shared/types.js").CreateSessionInput): Promise<DesignSession>;
  getSession(sessionId: SessionId): Promise<DesignSession>;
  listSessions(): Promise<DesignSession[]>;
  updateSession(
    sessionId: SessionId,
    patch: Partial<Pick<DesignSession, "title" | "status" | "settings" | "activeDesignBranchId">>,
    expectedVersion?: number,
  ): Promise<DesignSession>;

  getParticipant(participantId: string): Promise<Participant>;
  listParticipants(sessionId?: SessionId): Promise<Participant[]>;
  getAgentConfig(agentConfigId: string): Promise<AgentConfig>;
  listAgentConfigs(): Promise<AgentConfig[]>;

  createBranch(input: CreateBranchInput): Promise<DesignBranch>;
  getBranch(branchId: DesignBranchId): Promise<DesignBranch>;
  listBranches(sessionId: SessionId): Promise<DesignBranch[]>;
  updateBranch(
    branchId: DesignBranchId,
    patch: Partial<Pick<DesignBranch, "name" | "status" | "currentDesignArtifactId">>,
    expectedSessionVersion?: number,
  ): Promise<DesignBranch>;

  createArtifact<TControl = unknown>(input: CreateArtifactInput<TControl>): Promise<Artifact<TControl>>;
  getArtifact<TControl = unknown>(artifactId: ArtifactId): Promise<Artifact<TControl>>;
  listArtifacts(filter: ListArtifactFilter): Promise<Artifact[]>;
  getArtifactGraph(sessionId: SessionId, rootArtifactId?: ArtifactId): Promise<ArtifactGraph>;
  createArtifactLink(input: CreateArtifactLinkInput): Promise<ArtifactLink>;
  listArtifactLinks(sessionId: SessionId): Promise<ArtifactLink[]>;
  isArtifactStale(artifactId: ArtifactId): Promise<boolean>;
  listCurrentReviewsForDesign(
    sessionId: SessionId,
    designArtifactId: ArtifactId,
  ): Promise<Artifact[]>;

  createRun(input: StartRunInput, kind: Run["kind"]): Promise<Run>;
  getRun(runId: RunId): Promise<Run>;
  listRuns(sessionId: SessionId): Promise<Run[]>;
  updateRun(
    runId: RunId,
    patch: Partial<
      Pick<Run, "status" | "inputArtifactIds" | "outputArtifactIds" | "startedAt" | "completedAt" | "error" | "metadata">
    >,
  ): Promise<Run>;

  createModelCall(input: CreateModelCallInput): Promise<ModelCall>;
  getModelCall(modelCallId: string): Promise<ModelCall>;
  listModelCalls(runId: RunId): Promise<ModelCall[]>;
  updateModelCall(
    modelCallId: string,
    patch: Partial<Omit<ModelCall, "id" | "runId" | "createdAt">>,
  ): Promise<ModelCall>;
  claimReviewerRetry(input: ClaimReviewerRetryInput): Promise<ClaimReviewerRetryResult>;
  startReviewerRetry(runId: RunId, modelCallId: string): Promise<ModelCall>;
  abortReviewerRetry(runId: RunId, modelCallId: string): Promise<AbortReviewerRetryResult>;
  completeReviewerRetry<TControl = unknown>(
    input: CommitModelOutputInput<TControl>,
  ): Promise<CompleteReviewerRetryResult<TControl>>;
  failReviewerRetry(input: FailReviewerRetryInput): Promise<Run>;

  createContextSnapshot(input: CreateContextSnapshotInput): Promise<ContextSnapshot>;
  getContextSnapshot(contextSnapshotId: string): Promise<ContextSnapshot>;
  listContextSnapshots(runId: RunId): Promise<ContextSnapshot[]>;

  commitModelOutput<TControl = unknown>(input: CommitModelOutputInput<TControl>): Promise<Artifact<TControl>>;
  getSessionProjection(sessionId: SessionId): Promise<SessionProjection>;
  rebuildSessionProjection(sessionId: SessionId): Promise<SessionProjection>;
  acceptDesign(
    sessionId: SessionId,
    designArtifactId: ArtifactId,
    author: ParticipantRef,
    note?: string,
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Artifact>;
}
