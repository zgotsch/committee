import type {
  ContextSnapshot as BaseContextSnapshot,
  DesignSession,
  DesignSessionView,
  ModelCall,
  PlannedAction,
  ReasoningEffort,
  Run,
  SessionPhase,
} from "../shared/types";

export type {
  AgentConfig,
  Artifact,
  ArtifactKind,
  ArtifactLink,
  DesignBranch,
  DesignSession,
  ModelCall,
  ParticipantRef,
  PlannedAction,
  ReviewControl,
  ReviewRecommendation,
  Run,
  RunKind,
  RunStatus,
  SessionPhase,
  SessionProjection,
  SessionSettings,
  SessionStatus,
  VerificationControl,
} from "../shared/types";

/** Read model used by the client for the API's session index. */
export interface SessionListItem extends DesignSession {
  phase?: SessionPhase;
  currentDesignVersion?: number;
  openReviewCount?: number;
  activeRunCount?: number;
}

/** Public, non-secret agent metadata the UI may display when the API supplies it. */
export interface AgentConfigSummary {
  id: string;
  name: string;
  role: "designer" | "reviewer" | "adjudicator" | "verifier" | "router" | "summarizer";
  mandate?: string;
  model: { provider: string; model: string };
  reasoningEffort?: ReasoningEffort;
}

export interface SessionView extends DesignSessionView {
  agents?: AgentConfigSummary[];
}

/** Optional inspection annotations may be layered over the durable snapshot. */
export interface ContextSnapshot extends BaseContextSnapshot {
  purpose?: string;
  estimatedInputTokens?: number;
  omittedArtifacts?: Array<{ artifactId: string; reason: string }>;
}

export interface RunDetails {
  run: Run;
  modelCalls: ModelCall[];
  contextSnapshots: ContextSnapshot[];
}

/** The browser-facing creation request; identity and full agent configs are server-owned. */
export interface CreateSessionInput {
  title: string;
  startingPoint:
    | { kind: "brief"; body: string }
    | { kind: "design"; body: string };
  orchestrationMode: "manual" | "assisted" | "automatic";
}

export type StartRunAction = PlannedAction;

export interface StartRunInput {
  sessionId: string;
  expectedSessionVersion?: number;
  action: StartRunAction;
}
