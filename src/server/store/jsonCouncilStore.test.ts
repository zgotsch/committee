import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ConflictError, VersionConflictError } from "../../shared/errors.js";
import type {
  AgentConfig,
  Artifact,
  DesignSession,
  ParticipantRef,
  PlannedAction,
  RunKind,
} from "../../shared/types.js";
import { JsonCouncilStore } from "./jsonCouncilStore.js";

const DESIGNER: AgentConfig = {
  id: "designer-primary",
  name: "Designer",
  role: "designer",
  model: { provider: "openrouter", model: "test/designer" },
  systemPrompt: "Design.",
  metadata: {},
};

const REVIEWER: AgentConfig = {
  id: "reviewer-correctness",
  name: "Correctness reviewer",
  role: "reviewer",
  model: { provider: "openrouter", model: "test/reviewer" },
  systemPrompt: "Review.",
  metadata: {},
};

interface Harness {
  filePath: string;
  store: JsonCouncilStore;
  session: DesignSession;
  human: ParticipantRef;
  designer: ParticipantRef;
  reviewer: ParticipantRef;
}

async function harness(): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "council-store-"));
  const filePath = join(directory, "council.json");
  let idSequence = 0;
  let millisecond = Date.parse("2026-01-01T00:00:00.000Z");
  const store = new JsonCouncilStore({
    filePath,
    id: () => `id-${idSequence++}`,
    now: () => new Date(millisecond++).toISOString(),
  });
  const session = await store.createSession({
    title: "Test council",
    startingPoint: { kind: "brief", body: "Design a safe queue." },
    createdByUserId: "user-1",
    createdByDisplayName: "Ada",
    agents: [DESIGNER, REVIEWER],
  });
  return {
    filePath,
    store,
    session,
    human: { id: "user:user-1", kind: "human", displayName: "Ada" },
    designer: { id: "agent:designer-primary", kind: "agent", displayName: "Designer" },
    reviewer: { id: "agent:reviewer-correctness", kind: "agent", displayName: "Correctness reviewer" },
  };
}

async function commitOutput(
  fixture: Harness,
  input: {
    action: PlannedAction;
    kind: RunKind;
    author: ParticipantRef;
    artifact: Pick<Artifact, "kind" | "body"> & {
      designBranchId?: string;
      control?: unknown;
    };
    links?: Array<{ targetArtifactId: string; kind: "reviews" | "revises" }>;
    makeCurrentDesign?: boolean;
    finalizeRun?: boolean;
    key: string;
  },
): Promise<Artifact> {
  const run = await fixture.store.createRun(
    {
      sessionId: fixture.session.id,
      action: input.action,
      requestedByParticipantId: fixture.human.id,
      idempotencyKey: input.key,
    },
    input.kind,
  );
  await fixture.store.updateRun(run.id, { status: "running", startedAt: new Date().toISOString() });
  const snapshot = await fixture.store.createContextSnapshot({
    runId: run.id,
    systemPrompt: "test",
    messages: [{ role: "user", content: "test" }],
    sourceArtifactIds: run.inputArtifactIds,
  });
  const call = await fixture.store.createModelCall({
    runId: run.id,
    agentConfigId: input.author.kind === "agent" ? input.author.id.replace("agent:", "") : DESIGNER.id,
    provider: "openrouter",
    model: "test/model",
    contextSnapshotId: snapshot.id,
    status: "running",
    attempt: 1,
  });
  return fixture.store.commitModelOutput({
    runId: run.id,
    modelCallId: call.id,
    artifact: {
      sessionId: fixture.session.id,
      kind: input.artifact.kind,
      author: input.author,
      body: input.artifact.body,
      ...(input.artifact.designBranchId ? { designBranchId: input.artifact.designBranchId } : {}),
      ...(input.artifact.control !== undefined ? { control: input.artifact.control } : {}),
    },
    ...(input.links ? { links: input.links.map((link) => ({ ...link, metadata: {} })) } : {}),
    ...(input.makeCurrentDesign !== undefined ? { makeCurrentDesign: input.makeCurrentDesign } : {}),
    modelCallPatch: { inputTokens: 10, outputTokens: 20, latencyMs: 100 },
    ...(input.finalizeRun === false ? {} : { runStatus: "succeeded" as const }),
  });
}

describe("JsonCouncilStore", () => {
  it("creates the initial immutable brief and persists it across store instances", async () => {
    const fixture = await harness();
    const artifacts = await fixture.store.listArtifacts({ sessionId: fixture.session.id });

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ kind: "initial-brief", body: "Design a safe queue.", round: 0 });
    expect(artifacts[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/);

    const reloaded = new JsonCouncilStore({ filePath: fixture.filePath });
    expect(await reloaded.getSession(fixture.session.id)).toEqual(fixture.session);
    expect(await reloaded.getSessionProjection(fixture.session.id)).toMatchObject({
      currentBriefArtifactId: artifacts[0]?.id,
      phase: "briefing",
    });
  });

  it("can begin with a human-authored design as the current V1", async () => {
    const directory = await mkdtemp(join(tmpdir(), "council-design-start-"));
    const store = new JsonCouncilStore({ filePath: join(directory, "council.json") });
    await store.initialize();
    const session = await store.createSession({
      title: "Existing proposal",
      startingPoint: {
        kind: "design",
        body: "# Design V1\n\nUse an append-only ledger.",
      },
      createdByUserId: "user-1",
      createdByDisplayName: "Ada",
      agents: [DESIGNER, REVIEWER],
    });

    const artifacts = await store.listArtifacts({ sessionId: session.id });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      kind: "design",
      body: "# Design V1\n\nUse an append-only ledger.",
      author: { kind: "human", displayName: "Ada" },
      designBranchId: session.activeDesignBranchId,
      round: 1,
      metadata: { startingPoint: true, humanProvided: true },
    });
    expect(await store.getBranch(session.activeDesignBranchId!)).toMatchObject({
      currentDesignArtifactId: artifacts[0]!.id,
    });
    expect(await store.getSessionProjection(session.id)).toMatchObject({
      currentDesignArtifactId: artifacts[0]!.id,
      phase: "reviewing",
    });
    expect((await store.getSessionProjection(session.id)).currentBriefArtifactId).toBeUndefined();
  });

  it("projects the current design and only reviews targeting that exact version", async () => {
    const fixture = await harness();
    const branchId = fixture.session.activeDesignBranchId!;
    const design = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Design v1", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "design-1",
    });
    const review = await commitOutput(fixture, {
      action: { type: "review-design", designArtifactId: design.id, reviewerAgentIds: [REVIEWER.id] },
      kind: "review",
      author: fixture.reviewer,
      artifact: {
        kind: "review",
        body: "The retry invariant is missing.",
        designBranchId: branchId,
        control: {
          recommendation: "revise",
          hasBlockingConcerns: true,
          requiresHumanInput: false,
          blockingConcernSummaries: ["Missing retry invariant"],
          suggestedNextActions: ["revise-design"],
        },
      },
      links: [{ targetArtifactId: design.id, kind: "reviews" }],
      key: "review-1",
    });

    expect(await fixture.store.getSessionProjection(fixture.session.id)).toMatchObject({
      currentDesignArtifactId: design.id,
      currentReviewArtifactIds: [review.id],
      phase: "awaiting-human",
    });
    expect(await fixture.store.isArtifactStale(review.id)).toBe(false);

    const revised = await commitOutput(fixture, {
      action: { type: "revise-design", designArtifactId: design.id, instruction: "Add retry invariant" },
      kind: "revision",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Design v2\n\nRetries are bounded.", designBranchId: branchId },
      links: [{ targetArtifactId: design.id, kind: "revises" }],
      makeCurrentDesign: true,
      key: "revision-1",
    });

    expect(await fixture.store.isArtifactStale(review.id)).toBe(true);
    expect(await fixture.store.getSessionProjection(fixture.session.id)).toMatchObject({
      currentDesignArtifactId: revised.id,
      currentReviewArtifactIds: [],
    });
  });

  it("retains a superseded output without promoting it after concurrent human input", async () => {
    const fixture = await harness();
    const branchId = fixture.session.activeDesignBranchId!;
    const initial = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Design v1", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "design-stale-base",
    });
    const run = await fixture.store.createRun(
      {
        sessionId: fixture.session.id,
        action: { type: "revise-design", designArtifactId: initial.id, instruction: "Revise" },
        requestedByParticipantId: fixture.human.id,
        idempotencyKey: "stale-revision",
      },
      "revision",
    );
    await fixture.store.updateRun(run.id, { status: "running" });
    const snapshot = await fixture.store.createContextSnapshot({
      runId: run.id,
      systemPrompt: "revise",
      messages: [{ role: "user", content: "revise" }],
      sourceArtifactIds: [initial.id],
    });
    const call = await fixture.store.createModelCall({
      runId: run.id,
      agentConfigId: DESIGNER.id,
      provider: "openrouter",
      model: "test/designer",
      contextSnapshotId: snapshot.id,
      status: "running",
      attempt: 1,
    });

    await fixture.store.createArtifact({
      sessionId: fixture.session.id,
      kind: "human-message",
      author: fixture.human,
      body: "The queue must now be exactly-once.",
      metadata: { authoritative: true },
    });
    const staleDesign = await fixture.store.commitModelOutput({
      runId: run.id,
      modelCallId: call.id,
      artifact: {
        sessionId: fixture.session.id,
        kind: "design",
        author: fixture.designer,
        body: "# Design that missed the correction",
        designBranchId: branchId,
      },
      links: [{ targetArtifactId: initial.id, kind: "revises" }],
      makeCurrentDesign: true,
    });

    expect(await fixture.store.getRun(run.id)).toMatchObject({ status: "superseded" });
    expect(staleDesign.metadata).toMatchObject({ basedOnStaleContext: true, stale: true });
    expect((await fixture.store.getSessionProjection(fixture.session.id)).currentDesignArtifactId).toBe(initial.id);
  });

  it("does not prematurely complete a parent run when committing one parallel output", async () => {
    const fixture = await harness();
    const branchId = fixture.session.activeDesignBranchId!;
    const design = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Design", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "parallel-base",
    });
    await commitOutput(fixture, {
      action: { type: "review-design", designArtifactId: design.id, reviewerAgentIds: [REVIEWER.id] },
      kind: "review-batch",
      author: fixture.reviewer,
      artifact: { kind: "review", body: "First independent review", designBranchId: branchId },
      links: [{ targetArtifactId: design.id, kind: "reviews" }],
      finalizeRun: false,
      key: "parallel-review-batch",
    });

    const batch = (await fixture.store.listRuns(fixture.session.id)).find(
      (run) => run.idempotencyKey === "parallel-review-batch",
    );
    expect(batch?.status).toBe("running");
    expect(batch?.completedAt).toBeUndefined();
  });

  it("atomically claims one retry, clones frozen context, and rejects cancelled attempts", async () => {
    const fixture = await harness();
    const branchId = fixture.session.activeDesignBranchId!;
    const design = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Retry target", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "retry-claim-base",
    });
    const run = await fixture.store.createRun(
      {
        sessionId: fixture.session.id,
        action: {
          type: "review-design",
          designArtifactId: design.id,
          reviewerAgentIds: [REVIEWER.id],
        },
        requestedByParticipantId: fixture.human.id,
        idempotencyKey: "retry-claim-run",
      },
      "review",
    );
    await fixture.store.updateRun(run.id, { status: "running" });
    const snapshot = await fixture.store.createContextSnapshot({
      runId: run.id,
      systemPrompt: "Frozen reviewer prompt",
      messages: [{ role: "user", content: "Frozen design context" }],
      sourceArtifactIds: [design.id],
    });
    const failedCall = await fixture.store.createModelCall({
      runId: run.id,
      agentConfigId: REVIEWER.id,
      provider: "openrouter",
      model: "test/reviewer",
      contextSnapshotId: snapshot.id,
      status: "running",
      attempt: 1,
    });
    await fixture.store.updateModelCall(failedCall.id, {
      status: "failed",
      completedAt: "2026-01-01T00:01:00.000Z",
      error: { code: "timeout", message: "Timed out", retryable: true },
    });
    await fixture.store.updateRun(run.id, {
      status: "failed",
      completedAt: "2026-01-01T00:01:00.000Z",
      error: { code: "review_batch_failed", message: "All failed", retryable: true },
    });
    const originalCall = await fixture.store.getModelCall(failedCall.id);

    const claims = await Promise.all([
      fixture.store.claimReviewerRetry({
        runId: run.id,
        failedModelCallId: failedCall.id,
        modelCallId: "retry-call-a",
        contextSnapshotId: "retry-snapshot-a",
      }),
      fixture.store.claimReviewerRetry({
        runId: run.id,
        failedModelCallId: failedCall.id,
        modelCallId: "retry-call-b",
        contextSnapshotId: "retry-snapshot-b",
      }),
    ]);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(new Set(claims.map((claim) => claim.modelCall.id)).size).toBe(1);
    const claimed = claims[0]!;
    expect(claimed.modelCall).toMatchObject({
      attempt: 2,
      status: "queued",
      retryOfModelCallId: failedCall.id,
    });
    expect(claimed.run.status).toBe("running");
    expect(claimed.run.completedAt).toBeUndefined();
    expect(claimed.run.error).toBeUndefined();
    expect(claimed.contextSnapshot.id).not.toBe(snapshot.id);
    expect(claimed.contextSnapshot.contentHash).toBe(snapshot.contentHash);
    expect(claimed.contextSnapshot.messages).toEqual(snapshot.messages);
    expect(await fixture.store.getModelCall(failedCall.id)).toEqual(originalCall);

    const otherRun = (await fixture.store.listRuns(fixture.session.id)).find(
      (candidate) => candidate.idempotencyKey === "retry-claim-base",
    )!;
    await expect(
      fixture.store.abortReviewerRetry(otherRun.id, claimed.modelCall.id),
    ).rejects.toThrow("does not belong to the requested run");
    await expect(
      fixture.store.abortReviewerRetry(run.id, failedCall.id),
    ).rejects.toThrow("is not a reviewer retry attempt");

    await fixture.store.startReviewerRetry(run.id, claimed.modelCall.id);
    const outputsBeforeAbort = (await fixture.store.getRun(run.id)).outputArtifactIds;
    const aborted = await fixture.store.abortReviewerRetry(run.id, claimed.modelCall.id);
    expect(aborted.modelCall).toMatchObject({
      status: "cancelled",
      error: {
        code: "interrupted",
        retryable: true,
      },
    });
    expect(aborted.run).toMatchObject({
      status: "failed",
      outputArtifactIds: outputsBeforeAbort,
      metadata: {
        failedAgentIds: [REVIEWER.id],
        succeededReviewerCount: 0,
      },
    });
    expect(aborted.run.metadata).not.toHaveProperty("retryingModelCallId");
    await expect(
      fixture.store.abortReviewerRetry(run.id, claimed.modelCall.id),
    ).rejects.toBeInstanceOf(ConflictError);

    const nextAttempt = await fixture.store.claimReviewerRetry({
      runId: run.id,
      failedModelCallId: claimed.modelCall.id,
      modelCallId: "retry-call-c",
      contextSnapshotId: "retry-snapshot-c",
    });
    expect(nextAttempt).toMatchObject({
      claimed: true,
      modelCall: {
        status: "queued",
        attempt: 3,
        retryOfModelCallId: claimed.modelCall.id,
      },
    });
    const repeatedNextAttempt = await fixture.store.claimReviewerRetry({
      runId: run.id,
      failedModelCallId: claimed.modelCall.id,
      modelCallId: "retry-call-d",
      contextSnapshotId: "retry-snapshot-d",
    });
    expect(repeatedNextAttempt.claimed).toBe(false);
    expect(repeatedNextAttempt.modelCall.id).toBe(nextAttempt.modelCall.id);
    await expect(
      fixture.store.abortReviewerRetry(run.id, failedCall.id),
    ).rejects.toThrow("is not a reviewer retry attempt");
  });

  it("rejects retry when the frozen design moved or the session closed", async () => {
    const fixture = await harness();
    const branchId = fixture.session.activeDesignBranchId!;
    const design = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Old design", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "stale-retry-base",
    });
    const reviewRun = await fixture.store.createRun(
      {
        sessionId: fixture.session.id,
        action: {
          type: "review-design",
          designArtifactId: design.id,
          reviewerAgentIds: [REVIEWER.id],
        },
        requestedByParticipantId: fixture.human.id,
        idempotencyKey: "stale-retry-review",
      },
      "review",
    );
    await fixture.store.updateRun(reviewRun.id, { status: "running" });
    const snapshot = await fixture.store.createContextSnapshot({
      runId: reviewRun.id,
      systemPrompt: "Review old design",
      messages: [{ role: "user", content: "Old design" }],
      sourceArtifactIds: [design.id],
    });
    const failedCall = await fixture.store.createModelCall({
      runId: reviewRun.id,
      agentConfigId: REVIEWER.id,
      provider: "openrouter",
      model: "test/reviewer",
      contextSnapshotId: snapshot.id,
      status: "failed",
      attempt: 1,
      error: { code: "failure", message: "Failed", retryable: false },
    });
    await fixture.store.updateRun(reviewRun.id, {
      status: "failed",
      completedAt: "2026-01-01T00:02:00.000Z",
    });
    await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Replacement" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# New design", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "stale-retry-replacement",
    });

    await expect(
      fixture.store.claimReviewerRetry({
        runId: reviewRun.id,
        failedModelCallId: failedCall.id,
        modelCallId: "stale-retry-call",
        contextSnapshotId: "stale-retry-snapshot",
      }),
    ).rejects.toThrow("reviewed design context is stale");

    await fixture.store.updateSession(fixture.session.id, { status: "accepted" });
    await expect(
      fixture.store.claimReviewerRetry({
        runId: reviewRun.id,
        failedModelCallId: failedCall.id,
        modelCallId: "closed-retry-call",
        contextSnapshotId: "closed-retry-snapshot",
      }),
    ).rejects.toThrow("session is closed");
  });

  it("enforces optimistic versions and idempotent runs, links, and acceptance", async () => {
    const fixture = await harness();
    const initialVersion = fixture.session.version;
    await fixture.store.updateSession(fixture.session.id, { title: "Renamed council" }, initialVersion);
    await expect(
      fixture.store.updateSession(fixture.session.id, { title: "Stale rename" }, initialVersion),
    ).rejects.toBeInstanceOf(VersionConflictError);

    const branchId = fixture.session.activeDesignBranchId!;
    const design = await commitOutput(fixture, {
      action: { type: "produce-design", branchId, instruction: "Initial design" },
      kind: "design",
      author: fixture.designer,
      artifact: { kind: "design", body: "# Accepted design", designBranchId: branchId },
      makeCurrentDesign: true,
      key: "idempotent-design",
    });
    const firstRun = await fixture.store.createRun(
      {
        sessionId: fixture.session.id,
        action: { type: "verify-design", designArtifactId: design.id },
        requestedByParticipantId: fixture.human.id,
        idempotencyKey: "same-run",
        expectedSessionVersion: (await fixture.store.getSession(fixture.session.id)).version,
      },
      "verification",
    );
    const repeatedRun = await fixture.store.createRun(
      {
        sessionId: fixture.session.id,
        action: { type: "verify-design", designArtifactId: design.id },
        requestedByParticipantId: fixture.human.id,
        idempotencyKey: "same-run",
        expectedSessionVersion: initialVersion,
      },
      "verification",
    );
    expect(repeatedRun.id).toBe(firstRun.id);
    await expect(
      fixture.store.createRun(
        {
          sessionId: fixture.session.id,
          action: { type: "review-design", designArtifactId: design.id, reviewerAgentIds: [] },
          requestedByParticipantId: fixture.human.id,
          idempotencyKey: "same-run",
        },
        "review",
      ),
    ).rejects.toBeInstanceOf(ConflictError);

    const versionBeforeAcceptance = (await fixture.store.getSession(fixture.session.id)).version;
    const decision = await fixture.store.acceptDesign(
      fixture.session.id,
      design.id,
      fixture.human,
      "Ship it.",
      versionBeforeAcceptance,
      "accept-once",
    );
    const retried = await fixture.store.acceptDesign(
      fixture.session.id,
      design.id,
      fixture.human,
      "Ship it.",
      versionBeforeAcceptance,
      "accept-once",
    );
    expect(retried.id).toBe(decision.id);
    expect(await fixture.store.getSession(fixture.session.id)).toMatchObject({
      status: "accepted",
      acceptedDesignArtifactId: design.id,
    });
    expect(await fixture.store.getSessionProjection(fixture.session.id)).toMatchObject({ phase: "complete" });
  });
});
