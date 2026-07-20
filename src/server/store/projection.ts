import type {
  Artifact,
  ArtifactId,
  ArtifactLink,
  DesignBranch,
  DesignSession,
  Run,
  SessionPhase,
  SessionProjection,
} from "../../shared/types.js";

interface ProjectionSource {
  session: DesignSession;
  branches: DesignBranch[];
  artifacts: Artifact[];
  links: ArtifactLink[];
  runs: Run[];
  now: string;
}

function newest<T extends { createdAt: string }>(items: T[]): T | undefined {
  return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

function phaseFor(session: DesignSession, currentDesign: Artifact | undefined, currentReviews: Artifact[], runs: Run[]): SessionPhase {
  if (session.status === "accepted" || session.status === "archived") return "complete";

  const activeRun = newest(runs.filter((run) => run.status === "queued" || run.status === "running"));
  if (activeRun) {
    switch (activeRun.kind) {
      case "design":
        return "designing";
      case "review":
      case "review-batch":
      case "review-summary":
        return "reviewing";
      case "revision":
      case "brief-revision":
        return "revising";
      case "verification":
        return "verifying";
      default:
        return "awaiting-human";
    }
  }

  if (!currentDesign) return "briefing";
  if (currentReviews.length === 0) return "reviewing";
  return "awaiting-human";
}

export function reviewedDesignIds(artifactId: ArtifactId, links: ArtifactLink[]): ArtifactId[] {
  return links
    .filter((link) => link.sourceArtifactId === artifactId && link.kind === "reviews")
    .map((link) => link.targetArtifactId);
}

export function currentNonstaleReviewsForDesign(
  designArtifactId: ArtifactId,
  session: DesignSession,
  branches: DesignBranch[],
  artifacts: Artifact[],
  links: ArtifactLink[],
): Artifact[] {
  return artifacts
    .filter(
      (artifact) =>
        artifact.kind === "review" &&
        reviewedDesignIds(artifact.id, links).length === 1 &&
        reviewedDesignIds(artifact.id, links)[0] === designArtifactId &&
        !isArtifactStaleInState(artifact, session, branches, artifacts, links),
    )
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
}

export function isArtifactStaleInState(
  artifact: Artifact,
  session: DesignSession,
  branches: DesignBranch[],
  artifacts: Artifact[],
  links: ArtifactLink[],
): boolean {
  if (artifact.metadata.stale === true || artifact.metadata.basedOnStaleContext === true) return true;
  if (
    artifact.kind !== "review" &&
    artifact.kind !== "review-summary" &&
    artifact.kind !== "verification"
  ) {
    return false;
  }

  const branch = artifact.designBranchId
    ? branches.find((candidate) => candidate.id === artifact.designBranchId)
    : branches.find((candidate) => candidate.id === session.activeDesignBranchId);
  const targets = links
    .filter(
      (link) =>
        link.sourceArtifactId === artifact.id &&
        (link.kind === "reviews" ||
          link.kind === "synthesizes" ||
          link.kind === "verifies"),
    )
    .map((link) => link.targetArtifactId);

  if (
    targets.length === 0 ||
    !branch?.currentDesignArtifactId ||
    !targets.includes(branch.currentDesignArtifactId)
  ) {
    return true;
  }

  if (artifact.kind !== "review-summary") return false;
  const summarizedReviewIds = links
    .filter((link) => link.sourceArtifactId === artifact.id && link.kind === "summarizes")
    .map((link) => link.targetArtifactId);
  const currentConversationIds = conversationArtifactsForTargets(
    summarizedReviewIds,
    artifacts,
    links,
  ).map((item) => item.id);
  const frozenConversationIds = artifact.metadata.includedReviewerConversationArtifactIds;
  const expectedConversationIds = Array.isArray(frozenConversationIds)
    ? frozenConversationIds.filter((id): id is string => typeof id === "string")
    : [];
  return !sameStringSet(currentConversationIds, expectedConversationIds);
}

export function conversationArtifactsForTargets(
  targetArtifactIds: Iterable<ArtifactId>,
  artifacts: Artifact[],
  links: ArtifactLink[],
): Artifact[] {
  const targetIds = new Set(targetArtifactIds);
  const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const questionIds = new Set(
    links
      .filter(
        (link) =>
          link.kind === "responds-to" &&
          targetIds.has(link.targetArtifactId) &&
          artifactById.get(link.sourceArtifactId)?.kind === "question",
      )
      .map((link) => link.sourceArtifactId),
  );
  const answerIds = new Set(
    links
      .filter(
        (link) =>
          link.kind === "answers" &&
          questionIds.has(link.targetArtifactId) &&
          artifactById.get(link.sourceArtifactId)?.kind === "answer",
      )
      .map((link) => link.sourceArtifactId),
  );
  return artifacts
    .filter((artifact) => questionIds.has(artifact.id) || answerIds.has(artifact.id))
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
}

export function buildSessionProjection(source: ProjectionSource): SessionProjection {
  const { session, branches, artifacts, links, runs, now } = source;
  const activeBranch = branches.find((branch) => branch.id === session.activeDesignBranchId);
  const currentDesign = artifacts.find((artifact) => artifact.id === activeBranch?.currentDesignArtifactId);
  const currentBrief = newest(
    artifacts.filter((artifact) => artifact.kind === "initial-brief" || artifact.kind === "brief-revision"),
  );
  const currentReviews = currentDesign
    ? artifacts.filter(
        (artifact) =>
          artifact.kind === "review" &&
          reviewedDesignIds(artifact.id, links).includes(currentDesign.id) &&
          !isArtifactStaleInState(artifact, session, branches, artifacts, links),
      )
    : [];
  const answeredQuestionIds = new Set(
    links.filter((link) => link.kind === "answers").map((link) => link.targetArtifactId),
  );
  const lastCompletedRun = newest(
    runs.filter((run) =>
      ["partially-succeeded", "succeeded", "failed", "cancelled", "superseded"].includes(run.status),
    ),
  );

  return {
    sessionId: session.id,
    projectionVersion: session.version,
    ...(currentBrief ? { currentBriefArtifactId: currentBrief.id } : {}),
    ...(activeBranch ? { activeDesignBranchId: activeBranch.id } : {}),
    ...(currentDesign ? { currentDesignArtifactId: currentDesign.id } : {}),
    currentReviewArtifactIds: currentReviews.map((artifact) => artifact.id),
    unresolvedQuestionArtifactIds: artifacts
      .filter((artifact) => artifact.kind === "question" && !answeredQuestionIds.has(artifact.id))
      .map((artifact) => artifact.id),
    authoritativeHumanArtifactIds: artifacts
      .filter(
        (artifact) =>
          artifact.author.kind === "human" &&
          (artifact.kind === "initial-brief" ||
            artifact.kind === "brief-revision" ||
            (artifact.kind === "human-message" && artifact.metadata.authoritative === true)),
      )
      .map((artifact) => artifact.id),
    recordedDecisionArtifactIds: artifacts
      .filter((artifact) => artifact.kind === "decision-record")
      .map((artifact) => artifact.id),
    phase: phaseFor(session, currentDesign, currentReviews, runs),
    ...(lastCompletedRun ? { lastCompletedRunId: lastCompletedRun.id } : {}),
    updatedAt: now,
  };
}

function sameStringSet(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((value) => right.includes(value))
  );
}
