import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentConfig,
  GenerateRequest,
  GenerateResponse,
  ModelProvider,
  ReviewControl,
} from "../../shared/types.js";
import { JsonCouncilStore } from "../store/index.js";
import { ManualCouncilOrchestrator } from "./orchestrator.js";
import { ProviderRegistry } from "./registry.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("ManualCouncilOrchestrator", () => {
  it("runs three reviewers independently in parallel against one frozen design", async () => {
    const directory = await mkdtemp(join(tmpdir(), "council-orchestrator-"));
    tempDirectories.push(directory);
    const store = new JsonCouncilStore({ filePath: join(directory, "database.json") });
    await store.initialize();

    let activeReviewCalls = 0;
    let maximumParallelReviewCalls = 0;
    let failReviewerB = false;
    let blockReviewerB = false;
    let reviewerBAbortObserved = false;
    let markReviewerBStarted: (() => void) | undefined;
    let blockAdjudicator = false;
    let releaseAdjudicator: (() => void) | undefined;
    let markAdjudicatorStarted: (() => void) | undefined;
    const requests: GenerateRequest<unknown>[] = [];
    const provider: ModelProvider = {
      async generate<TControl>(request: GenerateRequest<TControl>): Promise<GenerateResponse<TControl>> {
        requests.push(request as GenerateRequest<unknown>);
        if (request.model === "adjudicator-model") {
          if (blockAdjudicator) {
            await new Promise<void>((resolve) => {
              releaseAdjudicator = resolve;
              markAdjudicatorStarted?.();
            });
          }
          return {
            body:
              "# Council synthesis\n\n## Consensus\n\nKeep artifacts immutable.\n\n## Unresolved blockers\n\nNone.",
            usage: { inputTokens: 30, outputTokens: 12 },
          };
        }
        if (request.model === "designer-model") {
          return {
            body: "# Frozen design\n\nUse immutable artifacts.",
            control: {
              requiresHumanInput: false,
              openQuestions: [],
              suggestedReviewFocus: [],
              continuationOfCurrentBranch: true,
            } as TControl,
            usage: { inputTokens: 10, outputTokens: 10 },
          };
        }
        if (failReviewerB && request.model === "reviewer-model-b") {
          throw new TypeError("simulated timeout");
        }
        if (blockReviewerB && request.model === "reviewer-model-b") {
          await new Promise<void>((_resolve, reject) => {
            const abort = () => {
              reviewerBAbortObserved = true;
              reject(new DOMException("Reviewer retry aborted", "AbortError"));
            };
            if (request.abortSignal?.aborted) {
              abort();
              return;
            }
            request.abortSignal?.addEventListener("abort", abort, { once: true });
            markReviewerBStarted?.();
          });
        }
        activeReviewCalls += 1;
        maximumParallelReviewCalls = Math.max(maximumParallelReviewCalls, activeReviewCalls);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeReviewCalls -= 1;
        return {
          body: `Review from ${request.model}`,
          control: {
            recommendation: "accept",
            hasBlockingConcerns: false,
            requiresHumanInput: false,
            blockingConcernSummaries: [],
            suggestedNextActions: ["verify"],
          } satisfies ReviewControl as TControl,
          usage: { inputTokens: 20, outputTokens: 5 },
        };
      },
    };
    const orchestrator = new ManualCouncilOrchestrator(
      store,
      new ProviderRegistry([["openrouter", provider]]),
    );
    const agents = testAgents();
    const session = await store.createSession({
      title: "Test",
      startingPoint: { kind: "brief", body: "Design an immutable system." },
      createdByUserId: "test-user",
      agents,
      settings: {
        defaultDesignerAgentId: "designer",
        defaultReviewerAgentIds: ["reviewer-a", "reviewer-b", "reviewer-c"],
        defaultAdjudicatorAgentId: "adjudicator",
        allowParallelModelCalls: true,
      },
    });

    const designRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "design-1",
      action: { type: "produce-design", instruction: "Produce the initial design." },
    });
    expect(designRun.status).toBe("succeeded");
    const designId = (await store.getSessionProjection(session.id)).currentDesignArtifactId!;

    const reviewRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-1",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a", "reviewer-b", "reviewer-c"],
      },
    });

    expect(reviewRun.status).toBe("succeeded");
    expect(maximumParallelReviewCalls).toBe(3);
    const reviews = await store.listArtifacts({ sessionId: session.id, kind: "review" });
    expect(reviews).toHaveLength(3);
    const links = await store.listArtifactLinks(session.id);
    expect(
      reviews.map((review) =>
        links.find((link) => link.sourceArtifactId === review.id && link.kind === "reviews")?.targetArtifactId,
      ),
    ).toEqual([designId, designId, designId]);

    const reviewRequests = requests.filter((request) => request.model.startsWith("reviewer-model"));
    expect(reviewRequests).toHaveLength(3);
    for (const request of reviewRequests) {
      const context = request.messages.map((message) => message.content).join("\n");
      expect(context).toContain("Frozen design under review");
      expect(context).not.toContain("Review from reviewer-model");
    }
    const snapshots = await store.listContextSnapshots(reviewRun.id);
    expect(snapshots).toHaveLength(3);
    expect(new Set(snapshots.map((snapshot) => snapshot.sourceArtifactIds.join(","))).size).toBe(1);

    failReviewerB = true;
    const partialRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-partial-1",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a", "reviewer-b", "reviewer-c"],
      },
    });
    expect(partialRun.status).toBe("partially-succeeded");
    expect(partialRun.outputArtifactIds).toHaveLength(2);
    expect(await store.listArtifacts({ sessionId: session.id, kind: "review" })).toHaveLength(5);
    const partialCalls = await store.listModelCalls(partialRun.id);
    expect(partialCalls).toHaveLength(3);
    expect(partialCalls.find((call) => call.model === "reviewer-model-b")).toMatchObject({
      status: "failed",
      error: { message: "simulated timeout" },
    });

    const failedCall = partialCalls.find((call) => call.model === "reviewer-model-b")!;
    const failedCallBeforeRetry = structuredClone(failedCall);
    const failedSnapshot = await store.getContextSnapshot(failedCall.contextSnapshotId);
    failReviewerB = false;
    const [firstClaim, duplicateClaim] = await Promise.all([
      orchestrator.enqueueReviewerRetry(partialRun.id, failedCall.id),
      orchestrator.enqueueReviewerRetry(partialRun.id, failedCall.id),
    ]);
    expect(firstClaim.modelCall.id).toBe(duplicateClaim.modelCall.id);
    expect(firstClaim.modelCall).toMatchObject({
      runId: partialRun.id,
      agentConfigId: failedCall.agentConfigId,
      attempt: 2,
      retryOfModelCallId: failedCall.id,
    });
    expect(firstClaim.run.status).toBe("running");
    expect(firstClaim.run).not.toHaveProperty("completedAt");
    expect(firstClaim.run).not.toHaveProperty("error");

    const completedRetry = await orchestrator.retryReviewerCall(
      partialRun.id,
      failedCall.id,
    );
    expect(completedRetry.run).toMatchObject({
      status: "succeeded",
      outputArtifactIds: expect.arrayContaining(partialRun.outputArtifactIds),
      metadata: {
        failedAgentIds: [],
        succeededReviewerCount: 3,
      },
    });
    expect(completedRetry.run.outputArtifactIds).toHaveLength(3);
    expect(completedRetry.modelCall).toMatchObject({ status: "succeeded", attempt: 2 });
    expect(await store.getModelCall(failedCall.id)).toEqual(failedCallBeforeRetry);
    const retrySnapshot = await store.getContextSnapshot(
      completedRetry.modelCall.contextSnapshotId,
    );
    expect(retrySnapshot.id).not.toBe(failedSnapshot.id);
    expect(retrySnapshot.modelCallId).toBe(completedRetry.modelCall.id);
    expect(retrySnapshot.contentHash).toBe(failedSnapshot.contentHash);
    expect(retrySnapshot.systemPrompt).toBe(failedSnapshot.systemPrompt);
    expect(retrySnapshot.messages).toEqual(failedSnapshot.messages);
    expect(retrySnapshot.sourceArtifactIds).toEqual(failedSnapshot.sourceArtifactIds);
    expect((await store.listModelCalls(partialRun.id))).toHaveLength(4);
    await expect(
      orchestrator.enqueueReviewerRetry(partialRun.id, completedRetry.modelCall.id),
    ).rejects.toThrow("Only failed model calls or cancelled retry attempts can be retried");

    failReviewerB = true;
    const chainedRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-chained-retry-1",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a", "reviewer-b", "reviewer-c"],
      },
    });
    const chainedAttemptOne = (await store.listModelCalls(chainedRun.id)).find(
      (call) => call.model === "reviewer-model-b",
    )!;
    const failedAttemptTwo = await orchestrator.retryReviewerCall(
      chainedRun.id,
      chainedAttemptOne.id,
    );
    expect(failedAttemptTwo.run.status).toBe("partially-succeeded");
    expect(failedAttemptTwo.modelCall).toMatchObject({ status: "failed", attempt: 2 });
    const repeatedFirstAttempt = await orchestrator.enqueueReviewerRetry(
      chainedRun.id,
      chainedAttemptOne.id,
    );
    expect(repeatedFirstAttempt.modelCall.id).toBe(failedAttemptTwo.modelCall.id);
    expect(await store.listModelCalls(chainedRun.id)).toHaveLength(4);

    failReviewerB = false;
    const successfulAttemptThree = await orchestrator.retryReviewerCall(
      chainedRun.id,
      failedAttemptTwo.modelCall.id,
    );
    expect(successfulAttemptThree.run.status).toBe("succeeded");
    expect(successfulAttemptThree.modelCall).toMatchObject({
      status: "succeeded",
      attempt: 3,
      retryOfModelCallId: failedAttemptTwo.modelCall.id,
    });
    expect(await store.listModelCalls(chainedRun.id)).toHaveLength(5);

    failReviewerB = true;
    const interruptedRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-interrupted-retry-1",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a", "reviewer-b", "reviewer-c"],
      },
    });
    expect(interruptedRun).toMatchObject({
      status: "partially-succeeded",
      metadata: { succeededReviewerCount: 2 },
    });
    const preservedOutputIds = [...interruptedRun.outputArtifactIds];
    const interruptedAttemptOne = (await store.listModelCalls(interruptedRun.id)).find(
      (call) => call.model === "reviewer-model-b",
    )!;
    failReviewerB = false;
    blockReviewerB = true;
    const reviewerBStarted = new Promise<void>((resolve) => {
      markReviewerBStarted = resolve;
    });
    const interruptedAttemptTwo = await orchestrator.enqueueReviewerRetry(
      interruptedRun.id,
      interruptedAttemptOne.id,
    );
    await reviewerBStarted;
    expect(await store.getModelCall(interruptedAttemptTwo.modelCall.id)).toMatchObject({
      status: "running",
      attempt: 2,
    });
    const abortedAttempt = await orchestrator.abortReviewerRetry(
      interruptedRun.id,
      interruptedAttemptTwo.modelCall.id,
    );
    expect(reviewerBAbortObserved).toBe(true);
    expect(abortedAttempt.modelCall).toMatchObject({
      status: "cancelled",
      error: { code: "interrupted", retryable: true },
    });
    expect(abortedAttempt.run).toMatchObject({
      status: "partially-succeeded",
      outputArtifactIds: preservedOutputIds,
      metadata: {
        failedAgentIds: ["reviewer-b"],
        succeededReviewerCount: 2,
      },
    });
    expect(abortedAttempt.run.metadata).not.toHaveProperty("retryingModelCallId");
    blockReviewerB = false;
    markReviewerBStarted = undefined;
    const recoveredAttempt = await orchestrator.retryReviewerCall(
      interruptedRun.id,
      interruptedAttemptTwo.modelCall.id,
    );
    expect(recoveredAttempt.run).toMatchObject({
      status: "succeeded",
      outputArtifactIds: expect.arrayContaining(preservedOutputIds),
      metadata: { failedAgentIds: [], succeededReviewerCount: 3 },
    });
    expect(recoveredAttempt.run.outputArtifactIds).toHaveLength(3);
    expect(recoveredAttempt.modelCall).toMatchObject({
      status: "succeeded",
      attempt: 3,
      retryOfModelCallId: interruptedAttemptTwo.modelCall.id,
    });
    await expect(
      orchestrator.abortReviewerRetry(interruptedRun.id, recoveredAttempt.modelCall.id),
    ).rejects.toThrow("Only queued or running reviewer retry attempts can be aborted");

    const designCall = (await store.listModelCalls(designRun.id))[0]!;
    await expect(
      orchestrator.enqueueReviewerRetry(designRun.id, designCall.id),
    ).rejects.toThrow("Only review runs support model-call retry");

    const currentReviewsBeforeRace = await store.listCurrentReviewsForDesign(
      session.id,
      designId,
    );
    const requestCountBeforeSubsetSummary = requests.length;
    const subsetSummaryRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "summary-subset",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: currentReviewsBeforeRace
          .slice(0, -1)
          .map((review) => review.id),
      },
    });
    expect(subsetSummaryRun).toMatchObject({
      status: "failed",
      error: {
        message: "Selected reviews must exactly match the complete current review set",
      },
    });
    expect(requests).toHaveLength(requestCountBeforeSubsetSummary);

    blockAdjudicator = true;
    const adjudicatorStarted = new Promise<void>((resolve) => {
      markAdjudicatorStarted = resolve;
    });
    const racedSummaryPromise = orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "summary-review-race",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: currentReviewsBeforeRace.map((review) => review.id),
      },
    });
    await adjudicatorStarted;
    const lateReviewRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-arriving-during-summary",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a"],
      },
    });
    expect(lateReviewRun.status).toBe("succeeded");
    blockAdjudicator = false;
    releaseAdjudicator?.();
    const racedSummaryRun = await racedSummaryPromise;
    expect(racedSummaryRun.status).toBe("superseded");
    const racedSummary = await store.getArtifact(racedSummaryRun.outputArtifactIds[0]!);
    expect(racedSummary).toMatchObject({
      kind: "review-summary",
      metadata: { basedOnStaleContext: true, stale: true },
    });

    const completeReviews = await store.listCurrentReviewsForDesign(
      session.id,
      designId,
    );
    const summaryRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "summary-1",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: completeReviews.map((review) => review.id),
      },
    });
    expect(summaryRun.status).toBe("succeeded");
    const summary = await store.getArtifact(summaryRun.outputArtifactIds[0]!);
    expect(summary).toMatchObject({
      kind: "review-summary",
      designBranchId: completeReviews[0]!.designBranchId,
      metadata: {
        targetDesignArtifactId: designId,
        summarizedReviewArtifactIds: completeReviews.map((review) => review.id),
        reviewSetHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    const summaryLinks = (await store.listArtifactLinks(session.id)).filter(
      (link) => link.sourceArtifactId === summary.id,
    );
    expect(summaryLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "synthesizes", targetArtifactId: designId }),
        ...completeReviews.map((review) =>
          expect.objectContaining({ kind: "summarizes", targetArtifactId: review.id }),
        ),
      ]),
    );
    const summaryRequest = requests.find(
      (request) => request.model === "adjudicator-model",
    )!;
    const summaryContext = summaryRequest.messages
      .map((message) => message.content)
      .join("\n");
    expect(summaryContext).toContain("Current brief");
    expect(summaryContext).toContain("Frozen design reviewed by the council");
    expect(summaryContext).toContain("Use immutable artifacts.");
    for (const review of completeReviews) expect(summaryContext).toContain(review.body);

    const reorderedSummaryRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "summary-reordered",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: completeReviews.map((review) => review.id).reverse(),
      },
    });
    const latestSummary = await store.getArtifact(
      reorderedSummaryRun.outputArtifactIds[0]!,
    );
    expect(latestSummary.metadata.reviewSetHash).toBe(summary.metadata.reviewSetHash);

    const requestCountBeforeMismatchedRevision = requests.length;
    const mismatchedRevision = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "revision-mismatched-summary-set",
      action: {
        type: "revise-design",
        designArtifactId: designId,
        instruction: "This must not dispatch.",
        includeReviewArtifactIds: [completeReviews[0]!.id],
        includeReviewSummaryArtifactId: latestSummary.id,
      },
    });
    expect(mismatchedRevision).toMatchObject({
      status: "failed",
      error: {
        message:
          "Explicit review IDs must exactly match the selected summary's frozen review set",
      },
    });
    expect(requests).toHaveLength(requestCountBeforeMismatchedRevision);

    const projection = await store.getSessionProjection(session.id);
    const alternativeRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "alternative-for-mixed-summary",
      action: {
        type: "produce-alternative",
        fromBriefArtifactId: projection.currentBriefArtifactId!,
        name: "Alternative",
        instruction: "Produce an alternative.",
      },
    });
    const alternativeBranchId = String(alternativeRun.metadata.branchId);
    const alternativeDesignId = (await store.getBranch(alternativeBranchId))
      .currentDesignArtifactId!;
    const alternativeReviewRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "alternative-review",
      action: {
        type: "review-design",
        designArtifactId: alternativeDesignId,
        reviewerAgentIds: ["reviewer-a"],
      },
    });
    const alternativeReviewId = alternativeReviewRun.outputArtifactIds[0]!;
    const mixedSummaryRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "mixed-summary",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: [completeReviews[0]!.id, alternativeReviewId],
      },
    });
    expect(mixedSummaryRun).toMatchObject({
      status: "failed",
      error: { message: "All selected reviews must target the same exact design artifact" },
    });

    const requestCountBeforeRevision = requests.length;
    const revisionRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "revision-with-synthesis",
      action: {
        type: "revise-design",
        designArtifactId: designId,
        instruction: "Revise using the council synthesis.",
        includeReviewSummaryArtifactId: latestSummary.id,
      },
    });
    expect(revisionRun.status).toBe("succeeded");
    const revisionRequest = requests.slice(requestCountBeforeRevision).find(
      (request) => request.model === "designer-model",
    )!;
    const revisionContext = revisionRequest.messages
      .map((message) => message.content)
      .join("\n");
    expect(revisionContext).toContain("Selected review synthesis");
    expect(revisionContext).toContain(latestSummary.body);
    for (const review of completeReviews) expect(revisionContext).toContain(review.body);
    const revisionOutputs = await Promise.all(
      revisionRun.outputArtifactIds.map((artifactId) => store.getArtifact(artifactId)),
    );
    const revisedDesignId = revisionOutputs.find(
      (artifact) => artifact.kind === "design",
    )!.id;
    const revisionLinks = (await store.listArtifactLinks(session.id)).filter(
      (link) => link.sourceArtifactId === revisedDesignId,
    );
    expect(revisionLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "incorporates",
          targetArtifactId: latestSummary.id,
        }),
        ...completeReviews.map((review) =>
          expect.objectContaining({ kind: "incorporates", targetArtifactId: review.id }),
        ),
      ]),
    );
    expect(await store.isArtifactStale(latestSummary.id)).toBe(true);
    const requestCountBeforeStaleRawRevision = requests.length;
    const staleRawReviewRevision = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "revision-stale-raw-review",
      action: {
        type: "revise-design",
        designArtifactId: designId,
        instruction: "This stale raw review must not dispatch.",
        includeReviewArtifactIds: [completeReviews[0]!.id],
      },
    });
    expect(staleRawReviewRevision).toMatchObject({
      status: "failed",
      error: {
        message: `Review ${completeReviews[0]!.id} is stale and cannot guide a revision`,
      },
    });
    expect(requests).toHaveLength(requestCountBeforeStaleRawRevision);
    const requestCountBeforeStaleRevision = requests.length;
    const staleSummaryRevision = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "revision-stale-summary",
      action: {
        type: "revise-design",
        designArtifactId: designId,
        instruction: "This must not dispatch either.",
        includeReviewSummaryArtifactId: latestSummary.id,
      },
    });
    expect(staleSummaryRevision).toMatchObject({
      status: "failed",
      error: { message: `Review summary ${latestSummary.id} is stale and cannot guide a revision` },
    });
    expect(requests).toHaveLength(requestCountBeforeStaleRevision);
  });

  it("reviews a supplied design without a brief and carries attributed reviewer chat into synthesis", async () => {
    const directory = await mkdtemp(join(tmpdir(), "council-conversation-"));
    tempDirectories.push(directory);
    const store = new JsonCouncilStore({ filePath: join(directory, "database.json") });
    await store.initialize();
    const requests: GenerateRequest<unknown>[] = [];
    const provider: ModelProvider = {
      async generate<TControl>(request: GenerateRequest<TControl>): Promise<GenerateResponse<TControl>> {
        requests.push(request as GenerateRequest<unknown>);
        if (request.model === "adjudicator-model") {
          return { body: "# Synthesis\n\nThe attributed clarification resolves the race concern.", usage: {} };
        }
        if (request.metadata?.purpose === "question-answering") {
          return {
            body: request.model === "designer-model"
              ? "The ledger is append-only so every decision remains reproducible."
              : "The race is blocking because both writers can pass the stale version check.",
            usage: {},
          };
        }
        return {
          body: "The version check has a race.",
          control: {
            recommendation: "revise",
            hasBlockingConcerns: true,
            requiresHumanInput: false,
            blockingConcernSummaries: ["Concurrent writers can both proceed."],
            suggestedNextActions: ["revise-design"],
          } satisfies ReviewControl as TControl,
          usage: {},
        };
      },
    };
    const orchestrator = new ManualCouncilOrchestrator(
      store,
      new ProviderRegistry([["openrouter", provider]]),
    );
    const session = await store.createSession({
      title: "Imported proposal",
      startingPoint: {
        kind: "design",
        body: "# Design V1\n\nUse an append-only decision ledger.",
      },
      createdByUserId: "test-user",
      agents: testAgents(),
      settings: {
        defaultDesignerAgentId: "designer",
        defaultReviewerAgentIds: ["reviewer-a"],
        defaultAdjudicatorAgentId: "adjudicator",
      },
    });
    const designId = (await store.getSessionProjection(session.id)).currentDesignArtifactId!;

    const reviewRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "review-supplied-design",
      action: {
        type: "review-design",
        designArtifactId: designId,
        reviewerAgentIds: ["reviewer-a"],
      },
    });
    expect(reviewRun.status).toBe("succeeded");
    const review = (await store.listArtifacts({ sessionId: session.id, kind: "review" }))[0]!;
    const reviewRequest = requests.find((request) => request.model === "reviewer-model-a")!;
    expect(reviewRequest.messages[0]?.content).toContain("Frozen design under review");
    expect(reviewRequest.messages[0]?.content).not.toContain("Current brief");

    const designQuestionRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "ask-designer-1",
      action: {
        type: "ask-designer",
        designArtifactId: designId,
        question: "Why is the ledger append-only?",
      },
    });
    expect(designQuestionRun.status).toBe("succeeded");
    expect(await store.getArtifact(designQuestionRun.outputArtifactIds[0]!)).toMatchObject({
      kind: "answer",
      author: { displayName: "Designer" },
      metadata: { conversationTargetArtifactId: designId },
    });

    const reviewerQuestionRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "ask-reviewer-1",
      action: {
        type: "ask-reviewer",
        reviewArtifactId: review.id,
        question: "Why is the race blocking?",
      },
    });
    expect(reviewerQuestionRun.status).toBe("succeeded");
    const artifactsBeforeSummary = await store.listArtifacts({ sessionId: session.id });
    const reviewerConversation = artifactsBeforeSummary.filter(
      (artifact) => artifact.metadata.conversationTargetArtifactId === review.id,
    );
    expect(reviewerConversation).toHaveLength(2);
    expect(reviewerConversation.map((artifact) => artifact.author.displayName)).toEqual([
      "You",
      "Reviewer a",
    ]);

    const summaryRun = await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "summary-with-conversation",
      action: {
        type: "summarize-reviews",
        designArtifactId: designId,
        reviewArtifactIds: [review.id],
      },
    });
    expect(summaryRun.status).toBe("succeeded");
    const summary = await store.getArtifact(summaryRun.outputArtifactIds[0]!);
    expect(summary.metadata).toMatchObject({
      includedReviewerConversationArtifactIds: reviewerConversation.map(
        (artifact) => artifact.id,
      ),
      reviewerConversationSetHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const summaryContext = requests
      .filter((request) => request.model === "adjudicator-model")
      .at(-1)!
      .messages.map((message) => message.content)
      .join("\n");
    expect(summaryContext).toContain("Attributed follow-up with Reviewer a");
    expect(summaryContext).toContain("Why is the race blocking?");
    expect(summaryContext).toContain("both writers can pass the stale version check");
    expect(summaryContext).toContain('"authorDisplayName":"Reviewer a"');
    expect(
      (await store.listArtifactLinks(session.id)).filter(
        (link) => link.sourceArtifactId === summary.id && link.kind === "incorporates",
      ),
    ).toHaveLength(2);
    expect(await store.isArtifactStale(summary.id)).toBe(false);

    await orchestrator.start({
      sessionId: session.id,
      requestedByParticipantId: "user:test-user",
      idempotencyKey: "ask-reviewer-2",
      action: {
        type: "ask-reviewer",
        reviewArtifactId: review.id,
        question: "What lock would you use?",
      },
    });
    expect(await store.isArtifactStale(summary.id)).toBe(true);
  });
});

function testAgents(): AgentConfig[] {
  const designer: AgentConfig = {
    id: "designer",
    name: "Designer",
    role: "designer",
    model: { provider: "openrouter", model: "designer-model" },
    systemPrompt: "Design carefully.",
    metadata: {},
  };
  return [
    designer,
    ...["a", "b", "c"].map(
      (suffix): AgentConfig => ({
        id: `reviewer-${suffix}`,
        name: `Reviewer ${suffix}`,
        role: "reviewer",
        model: { provider: "openrouter", model: `reviewer-model-${suffix}` },
        systemPrompt: "Review carefully.",
        mandate: `Mandate ${suffix}`,
        metadata: {},
      }),
    ),
    {
      id: "adjudicator",
      name: "Adjudicator",
      role: "adjudicator",
      model: { provider: "openrouter", model: "adjudicator-model" },
      systemPrompt: "Synthesize reviews.",
      metadata: {},
    },
  ];
}
