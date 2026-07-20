export type ArtifactId = string;
export type SessionId = string;
export type ParticipantId = string;
export type DesignBranchId = string;
export type RunId = string;
export type ModelCallId = string;
export type ContextSnapshotId = string;

export type JsonObject = Record<string, unknown>;

export type ArtifactKind =
  | "initial-brief"
  | "brief-revision"
  | "human-message"
  | "design"
  | "review"
  | "review-summary"
  | "designer-response"
  | "revision-note"
  | "verification"
  | "decision-record"
  | "question"
  | "answer"
  | "session-summary";

export type Participant =
  | {
      id: ParticipantId;
      kind: "human";
      userId: string;
      displayName: string;
    }
  | {
      id: ParticipantId;
      kind: "agent";
      agentConfigId: string;
      displayName: string;
    };

export type ParticipantRef = Pick<Participant, "id" | "kind" | "displayName">;

export interface Artifact<TControl = unknown> {
  id: ArtifactId;
  sessionId: SessionId;
  kind: ArtifactKind;
  author: ParticipantRef;
  body: string;
  control?: TControl;
  designBranchId?: DesignBranchId;
  createdAt: string;
  createdByRunId?: RunId;
  round: number;
  contentType: "text/markdown";
  contentHash: string;
  metadata: JsonObject;
}

export type ArtifactLinkKind =
  | "responds-to"
  | "reviews"
  | "revises"
  | "supersedes"
  | "incorporates"
  | "answers"
  | "summarizes"
  | "synthesizes"
  | "verifies"
  | "derived-from"
  | "invalidates"
  | "compares-with";

export interface ArtifactLink {
  id: string;
  sessionId: SessionId;
  sourceArtifactId: ArtifactId;
  targetArtifactId: ArtifactId;
  kind: ArtifactLinkKind;
  createdAt: string;
  metadata: JsonObject;
}

export type SessionStatus = "active" | "accepted" | "archived" | "abandoned";

export interface SessionSettings {
  orchestrationMode: "manual" | "assisted" | "automatic";
  defaultDesignerAgentId: string;
  defaultReviewerAgentIds: string[];
  defaultAdjudicatorAgentId?: string;
  defaultVerifierAgentId?: string;
  maxAutomaticRevisionRounds: number;
  allowParallelModelCalls: boolean;
  retainProviderPayloads: boolean;
  exposeModelIdentityDuringReview: boolean;
  exposeReviewerIdentityToDesigner: boolean;
}

export interface DesignSession {
  id: SessionId;
  title: string;
  status: SessionStatus;
  activeDesignBranchId?: DesignBranchId;
  acceptedDesignArtifactId?: ArtifactId;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  settings: SessionSettings;
}

export interface DesignBranch {
  id: DesignBranchId;
  sessionId: SessionId;
  name: string;
  parentBranchId?: DesignBranchId;
  forkedFromArtifactId?: ArtifactId;
  currentDesignArtifactId?: ArtifactId;
  status: "active" | "candidate" | "rejected" | "accepted";
  createdAt: string;
}

export type AgentRole =
  | "designer"
  | "reviewer"
  | "adjudicator"
  | "verifier"
  | "router"
  | "summarizer";

export interface ModelRef {
  provider: "openrouter" | (string & {});
  model: string;
}

export type ReasoningEffort =
  | "max"
  | "xhigh"
  | "high"
  | "medium"
  | "low"
  | "minimal"
  | "none";

export interface AgentConfig {
  id: string;
  name: string;
  role: AgentRole;
  model: ModelRef;
  systemPrompt: string;
  mandate?: string;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  controlSchema?: JsonObject;
  metadata: JsonObject;
}

export interface DesignerControl {
  requiresHumanInput: boolean;
  openQuestions: Array<{ question: string; blocking: boolean }>;
  suggestedReviewFocus: string[];
  continuationOfCurrentBranch: boolean;
}

export type ReviewRecommendation =
  | "accept"
  | "accept-with-minor-changes"
  | "revise"
  | "reconsider-fundamentally";

export interface ReviewControl {
  recommendation: ReviewRecommendation;
  hasBlockingConcerns: boolean;
  requiresHumanInput: boolean;
  blockingConcernSummaries: string[];
  suggestedNextActions: Array<
    | "ask-human"
    | "revise-design"
    | "request-alternative"
    | "run-targeted-review"
    | "verify"
  >;
}

export interface VerificationControl {
  passed: boolean;
  unresolvedBlockingConcerns: string[];
  likelyRegressions: string[];
  recommendsAnotherReviewRound: boolean;
}

export type HumanMessageIntent =
  | "extend-brief"
  | "correct-assumption"
  | "answer-question"
  | "request-explanation"
  | "request-revision"
  | "request-review"
  | "request-alternative"
  | "accept-design"
  | "reject-design"
  | "general-discussion";

export interface HumanMessageControl {
  intents: HumanMessageIntent[];
  referencedArtifactIds: ArtifactId[];
  changesAuthoritativeRequirements: boolean;
  likelyInvalidatesCurrentReviews: boolean;
}

export type AmendmentImpact = "none" | "local" | "substantial" | "fundamental";

export type RunKind =
  | "design"
  | "review"
  | "review-batch"
  | "review-summary"
  | "revision"
  | "verification"
  | "routing"
  | "brief-revision"
  | "question-answer";

export type RunStatus =
  | "queued"
  | "running"
  | "partially-succeeded"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "superseded";

export interface RunError {
  code: string;
  message: string;
  retryable: boolean;
  details?: JsonObject;
}

export interface Run {
  id: RunId;
  sessionId: SessionId;
  kind: RunKind;
  status: RunStatus;
  requestedByParticipantId: ParticipantId;
  idempotencyKey: string;
  inputArtifactIds: ArtifactId[];
  outputArtifactIds: ArtifactId[];
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  sessionVersionAtStart: number;
  error?: RunError;
  metadata: JsonObject;
}

export type ModelCallStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface ModelCallError {
  code: string;
  message: string;
  retryable: boolean;
  details?: JsonObject;
}

export interface ModelCall {
  id: ModelCallId;
  runId: RunId;
  /** Direct retry parent. At most one direct child may exist for a failed call. */
  retryOfModelCallId?: ModelCallId;
  agentConfigId: string;
  provider: string;
  model: string;
  contextSnapshotId: ContextSnapshotId;
  status: ModelCallStatus;
  attempt: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  estimatedCost?: number;
  latencyMs?: number;
  providerRequestId?: string;
  finishReason?: string;
  error?: ModelCallError;
  rawMetadata?: JsonObject;
  createdAt: string;
  completedAt?: string;
}

export interface RetryModelCallResult {
  run: Run;
  modelCall: ModelCall;
}

export interface ContextSnapshot {
  id: ContextSnapshotId;
  runId: RunId;
  modelCallId?: ModelCallId;
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  sourceArtifactIds: ArtifactId[];
  contentHash: string;
  createdAt: string;
}

export type SessionPhase =
  | "briefing"
  | "designing"
  | "reviewing"
  | "awaiting-human"
  | "revising"
  | "verifying"
  | "complete"
  | "failed";

export interface SessionProjection {
  sessionId: SessionId;
  projectionVersion: number;
  currentBriefArtifactId?: ArtifactId;
  activeDesignBranchId?: DesignBranchId;
  currentDesignArtifactId?: ArtifactId;
  currentReviewArtifactIds: ArtifactId[];
  unresolvedQuestionArtifactIds: ArtifactId[];
  authoritativeHumanArtifactIds: ArtifactId[];
  recordedDecisionArtifactIds: ArtifactId[];
  phase: SessionPhase;
  lastCompletedRunId?: RunId;
  updatedAt: string;
}

export interface ArtifactGraph {
  artifacts: Artifact[];
  links: ArtifactLink[];
}

export type PlannedAction =
  | { type: "produce-design"; branchId?: DesignBranchId; instruction: string }
  | { type: "review-design"; designArtifactId: ArtifactId; reviewerAgentIds: string[] }
  | {
      type: "revise-design";
      designArtifactId: ArtifactId;
      instruction: string;
      includeReviewArtifactIds?: ArtifactId[];
      includeHumanArtifactIds?: ArtifactId[];
      includeReviewSummaryArtifactId?: ArtifactId;
    }
  | { type: "ask-human"; questions: string[] }
  | { type: "ask-designer"; designArtifactId: ArtifactId; question: string }
  | { type: "ask-reviewer"; reviewArtifactId: ArtifactId; question: string }
  | {
      type: "summarize-reviews";
      designArtifactId: ArtifactId;
      reviewArtifactIds: ArtifactId[];
    }
  | { type: "verify-design"; designArtifactId: ArtifactId }
  | { type: "finish"; designArtifactId: ArtifactId }
  | {
      type: "produce-alternative";
      fromBriefArtifactId: ArtifactId;
      name: string;
      instruction: string;
    };

export interface AutomationBudget {
  maxModelCalls: number;
  maxRevisionRounds: number;
  maxEstimatedCost?: number;
  deadlineMs?: number;
}

export type SessionStartingPoint =
  | { kind: "brief"; body: string }
  | { kind: "design"; body: string };

export interface CreateSessionInput {
  title: string;
  startingPoint: SessionStartingPoint;
  createdByUserId: string;
  createdByDisplayName?: string;
  settings?: Partial<SessionSettings>;
  agents?: AgentConfig[];
}

export interface AddHumanMessageInput {
  body: string;
  referencedArtifactIds?: ArtifactId[];
  control?: HumanMessageControl;
  expectedSessionVersion?: number;
}

export interface AcceptDesignInput {
  designArtifactId: ArtifactId;
  note?: string;
  expectedSessionVersion?: number;
  idempotencyKey?: string;
}

export interface StartRunInput {
  sessionId: SessionId;
  action: PlannedAction;
  requestedByParticipantId: ParticipantId;
  idempotencyKey: string;
  expectedSessionVersion?: number;
}

export interface DesignSessionView {
  session: DesignSession;
  projection: SessionProjection;
  branches: DesignBranch[];
  artifacts: Artifact[];
  links: ArtifactLink[];
  runs: Run[];
  modelCalls: ModelCall[];
}

export interface ModelMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GenerateRequest<TControl = undefined> {
  model: string;
  systemPrompt: string;
  messages: ModelMessage[];
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  controlSchema?: JsonObject;
  abortSignal?: AbortSignal;
  metadata?: JsonObject;
  /** Compile-time marker for the expected control shape. */
  readonly _control?: TControl;
}

export interface GenerateResponse<TControl = undefined> {
  body: string;
  control?: TControl;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
  };
  providerRequestId?: string;
  finishReason?: string;
  rawMetadata?: JsonObject;
}

export interface ModelProvider {
  generate<TControl = undefined>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>>;
}
