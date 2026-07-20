import { createHash, randomUUID } from "node:crypto";
import type {
  AgentConfig,
  Artifact,
  ArtifactLink,
  ContextSnapshot,
  DesignerControl,
  GenerateResponse,
  JsonObject,
  ModelCall,
  ParticipantRef,
  PlannedAction,
  ReviewControl,
  RetryModelCallResult,
  Run,
  RunError,
  StartRunInput,
  VerificationControl,
} from "../../shared/types.js";
import { ValidationError } from "../../shared/errors.js";
import type { ClaimReviewerRetryResult, CouncilStore } from "../store/types.js";
import { conversationArtifactsForTargets } from "../store/projection.js";
import { ModelProviderError } from "../provider/types.js";
import {
  buildContext,
  type BuiltContext,
  type ContextSection,
} from "./context.js";
import {
  designerControlSchema,
  normalizeDesignerControl,
  normalizeReviewControl,
  normalizeRevisionControl,
  normalizeVerificationControl,
  reviewControlSchema,
  revisionControlSchema,
  type RevisionControl,
  verificationControlSchema,
} from "./controls.js";
import {
  DESIGNER_PROMPT,
  DESIGN_QA_PROMPT,
  FOLLOW_UP_PROMPT,
  REVIEWER_PROMPT,
  REVISION_PROMPT,
  SUMMARIZER_PROMPT,
  VERIFIER_PROMPT,
} from "./prompts.js";
import { ProviderRegistry } from "./registry.js";

interface OrchestratorOptions {
  maxEstimatedInputTokens?: number;
  now?: () => Date;
  id?: () => string;
}

interface Invocation<TControl> {
  agent: AgentConfig;
  call: ModelCall;
  snapshot: ContextSnapshot;
  response: GenerateResponse<TControl> & { warnings?: string[] };
  latencyMs: number;
}

interface ActionResult {
  status: Extract<Run["status"], "succeeded" | "partially-succeeded" | "superseded">;
  metadata?: JsonObject;
}

export class ManualCouncilOrchestrator {
  private readonly abortControllers = new Map<string, Set<AbortController>>();
  private readonly retryAbortControllers = new Map<string, AbortController>();
  private readonly inFlight = new Map<string, Promise<Run>>();
  private readonly retryInFlight = new Map<string, Promise<Run>>();
  private readonly maxEstimatedInputTokens: number;
  private readonly now: () => Date;
  private readonly id: () => string;

  constructor(
    private readonly store: CouncilStore,
    private readonly providers: ProviderRegistry,
    options: OrchestratorOptions = {},
  ) {
    this.maxEstimatedInputTokens = options.maxEstimatedInputTokens ?? 120_000;
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? randomUUID;
  }

  async start(input: StartRunInput): Promise<Run> {
    const run = await this.enqueue(input);
    return await (this.inFlight.get(run.id) ?? Promise.resolve(run));
  }

  async enqueue(input: StartRunInput): Promise<Run> {
    const session = await this.store.getSession(input.sessionId);
    if (session.status !== "active") {
      throw new ValidationError(`Session ${session.id} is not active`);
    }
    const kind = runKindFor(input.action);
    const run = await this.store.createRun(input, kind);
    if (run.status !== "queued") return run;

    const running = await this.store.updateRun(run.id, {
      status: "running",
      startedAt: this.timestamp(),
    });

    const execution = this.execute(running, input.action);
    this.inFlight.set(run.id, execution);
    void execution.then(
      () => this.inFlight.delete(run.id),
      () => this.inFlight.delete(run.id),
    );
    return running;
  }

  private async execute(run: Run, action: PlannedAction): Promise<Run> {
    try {
      const result = await this.dispatch(run, action);
      const current = await this.store.getRun(run.id);
      return await this.store.updateRun(run.id, {
        status: result.status,
        completedAt: this.timestamp(),
        metadata: { ...current.metadata, ...(result.metadata ?? {}) },
      });
    } catch (error) {
      const current = await this.store.getRun(run.id);
      if (current.status === "cancelled") return current;
      return await this.store.updateRun(run.id, {
        status: "failed",
        completedAt: this.timestamp(),
        error: toRunError(error),
      });
    } finally {
      this.abortControllers.delete(run.id);
      await this.store.rebuildSessionProjection(run.sessionId);
    }
  }

  async cancel(runId: string): Promise<Run> {
    const run = await this.store.getRun(runId);
    if (!["queued", "running"].includes(run.status)) return run;
    for (const controller of this.abortControllers.get(runId) ?? []) {
      controller.abort();
    }
    const calls = await this.store.listModelCalls(runId);
    await Promise.all(
      calls
        .filter((call) => call.status === "queued" || call.status === "running")
        .map((call) =>
          this.store.updateModelCall(call.id, {
            status: "cancelled",
            completedAt: this.timestamp(),
            error: { code: "cancelled", message: "Model call was cancelled", retryable: false },
          }),
        ),
    );
    return await this.store.updateRun(runId, {
      status: "cancelled",
      completedAt: this.timestamp(),
    });
  }

  async enqueueReviewerRetry(
    runId: string,
    failedModelCallId: string,
  ): Promise<RetryModelCallResult> {
    const claim = await this.store.claimReviewerRetry({
      runId,
      failedModelCallId,
      modelCallId: this.id(),
      contextSnapshotId: this.id(),
    });
    if (!claim.claimed) {
      return { run: claim.run, modelCall: claim.modelCall };
    }

    const execution = this.executeReviewerRetry(claim);
    this.retryInFlight.set(claim.modelCall.id, execution);
    void execution.then(
      () => this.retryInFlight.delete(claim.modelCall.id),
      () => this.retryInFlight.delete(claim.modelCall.id),
    );
    return { run: claim.run, modelCall: claim.modelCall };
  }

  async retryReviewerCall(
    runId: string,
    failedModelCallId: string,
  ): Promise<RetryModelCallResult> {
    const claimed = await this.enqueueReviewerRetry(runId, failedModelCallId);
    await (this.retryInFlight.get(claimed.modelCall.id) ?? Promise.resolve());
    return {
      run: await this.store.getRun(runId),
      modelCall: await this.store.getModelCall(claimed.modelCall.id),
    };
  }

  async abortReviewerRetry(
    runId: string,
    modelCallId: string,
  ): Promise<RetryModelCallResult> {
    const result = await this.store.abortReviewerRetry(runId, modelCallId);
    this.retryAbortControllers.get(modelCallId)?.abort();
    return result;
  }

  private async executeReviewerRetry(claim: ClaimReviewerRetryResult): Promise<Run> {
    const { run, modelCall: call, contextSnapshot: snapshot } = claim;
    const agent = await this.store.getAgentConfig(call.agentConfigId);
    this.assertRole(agent, ["reviewer"]);
    const controller = new AbortController();
    const controllers = this.abortControllers.get(run.id) ?? new Set<AbortController>();
    controllers.add(controller);
    this.abortControllers.set(run.id, controllers);
    this.retryAbortControllers.set(call.id, controller);
    const startedAt = Date.now();
    let terminalRun: Run | undefined;

    try {
      await this.store.startReviewerRetry(run.id, call.id);
      const response = await this.providers.get(call.provider).generate<ReviewControl>({
        model: call.model,
        systemPrompt: snapshot.systemPrompt,
        messages: snapshot.messages,
        ...(agent.temperature === undefined ? {} : { temperature: agent.temperature }),
        ...(agent.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: agent.reasoningEffort }),
        ...(agent.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: agent.maxOutputTokens }),
        controlSchema: reviewControlSchema,
        abortSignal: controller.signal,
        metadata: {
          runId: run.id,
          modelCallId: call.id,
          purpose: "review",
          retryOfModelCallId: call.retryOfModelCallId,
        },
      });
      const invocation: Invocation<ReviewControl> = {
        agent,
        call,
        snapshot,
        response,
        latencyMs: Date.now() - startedAt,
      };
      const normalized = normalizeReviewControl(response.control);
      const design = await this.reviewTargetFromSnapshot(run, snapshot);
      const stale = await this.isRunStale(run);
      await this.commitInvocation(invocation, run, {
        sessionId: run.sessionId,
        kind: "review",
        author: await this.agentAuthor(agent),
        body: response.body,
        control: normalized.control,
        ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
        metadata: {
          ...this.artifactMetadata(invocation, normalized.valid, stale),
          targetDesignArtifactId: design.id,
          reviewerMandate: agent.mandate ?? "general",
          retryOfModelCallId: call.retryOfModelCallId ?? "",
        },
        links: [{ targetArtifactId: design.id, kind: "reviews", metadata: {} }],
      });
      terminalRun = await this.store.getRun(run.id);
    } catch (error) {
      const currentCall = await this.store.getModelCall(call.id);
      if (currentCall.status === "queued" || currentCall.status === "running") {
        terminalRun = await this.store.failReviewerRetry({
          runId: run.id,
          modelCallId: call.id,
          status: controller.signal.aborted ? "cancelled" : "failed",
          latencyMs: Date.now() - startedAt,
          error: toRunError(error),
        });
      } else {
        terminalRun = await this.store.getRun(run.id);
      }
    } finally {
      controllers.delete(controller);
      if (this.retryAbortControllers.get(call.id) === controller) {
        this.retryAbortControllers.delete(call.id);
      }
      if (controllers.size === 0) this.abortControllers.delete(run.id);
    }
    return terminalRun ?? (await this.store.getRun(run.id));
  }

  private async dispatch(run: Run, action: PlannedAction): Promise<ActionResult> {
    switch (action.type) {
      case "produce-design":
        return await this.produceDesign(run, action);
      case "review-design":
        return await this.reviewDesign(run, action);
      case "revise-design":
        return await this.reviseDesign(run, action);
      case "ask-designer":
        return await this.askDesigner(run, action);
      case "ask-reviewer":
        return await this.askReviewer(run, action);
      case "summarize-reviews":
        return await this.summarizeReviews(run, action);
      case "verify-design":
        return await this.verifyDesign(run, action);
      case "produce-alternative":
        return await this.produceAlternative(run, action);
      case "ask-human":
      case "finish":
        throw new ValidationError(`${action.type} is not a model run in manual V1`);
    }
  }

  private async produceDesign(
    run: Run,
    action: Extract<PlannedAction, { type: "produce-design" }>,
  ): Promise<ActionResult> {
    const session = await this.store.getSession(run.sessionId);
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.requiredArtifact(projection.currentBriefArtifactId, "current brief");
    const branch = await this.store.getBranch(
      action.branchId ?? session.activeDesignBranchId ?? "",
    );
    this.assertInSession(branch.sessionId, run.sessionId, "branch");
    const humans = await this.authoritativeHumanArtifacts(run.sessionId, [brief.id]);
    const agent = await this.store.getAgentConfig(session.settings.defaultDesignerAgentId);
    this.assertRole(agent, ["designer"]);
    const context = this.context(
      "design",
      agent,
      DESIGNER_PROMPT,
      [section("Current brief", brief, "authoritative-human"), ...humanSections(humans)],
      action.instruction,
    );
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke<DesignerControl>(run, agent, context, designerControlSchema);
    const normalized = normalizeDesignerControl(invocation.response.control);
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "design",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      control: normalized.control,
      designBranchId: branch.id,
      metadata: this.artifactMetadata(invocation, normalized.valid, stale),
      links: [{ targetArtifactId: brief.id, kind: "derived-from", metadata: {} }],
      makeCurrentDesign: !stale,
    });
    return { status: stale ? "superseded" : "succeeded" };
  }

  private async reviewDesign(
    run: Run,
    action: Extract<PlannedAction, { type: "review-design" }>,
  ): Promise<ActionResult> {
    if (action.reviewerAgentIds.length === 0) {
      throw new ValidationError("Select at least one reviewer");
    }
    if (new Set(action.reviewerAgentIds).size !== action.reviewerAgentIds.length) {
      throw new ValidationError("Reviewer agent IDs must be unique");
    }
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const design = await this.requiredArtifact(action.designArtifactId, "design");
    this.assertArtifact(design, run.sessionId, "design");
    const humans = await this.authoritativeHumanArtifacts(
      run.sessionId,
      brief ? [brief.id] : [],
    );
    const commonSections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      section("Frozen design under review", design, "model-output"),
      ...humanSections(humans),
    ];
    await this.setRunInputs(run.id, commonSections.map((item) => item.artifact.id));

    const results = await Promise.allSettled(
      action.reviewerAgentIds.map(async (agentId) => {
        const agent = await this.store.getAgentConfig(agentId);
        this.assertRole(agent, ["reviewer"]);
        const context = this.context(
          "review",
          agent,
          REVIEWER_PROMPT,
          commonSections,
          "Independently review the frozen design using only your assigned mandate and the supplied source material.",
        );
        const invocation = await this.invoke<ReviewControl>(run, agent, context, reviewControlSchema);
        const normalized = normalizeReviewControl(invocation.response.control);
        const stale = await this.isRunStale(run);
        await this.commitInvocation(invocation, run, {
          sessionId: run.sessionId,
          kind: "review",
          author: await this.agentAuthor(agent),
          body: invocation.response.body,
          control: normalized.control,
          ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
          metadata: {
            ...this.artifactMetadata(invocation, normalized.valid, stale),
            targetDesignArtifactId: design.id,
            reviewerMandate: agent.mandate ?? "general",
          },
          links: [{ targetArtifactId: design.id, kind: "reviews", metadata: {} }],
        });
        return agent.id;
      }),
    );

    const succeeded = results.filter((result) => result.status === "fulfilled").length;
    const failedAgentIds = results.flatMap((result, index) =>
      result.status === "rejected" ? [action.reviewerAgentIds[index] ?? "unknown"] : [],
    );
    if (succeeded === 0) {
      throw new Error(`All reviewers failed: ${failedAgentIds.join(", ")}`);
    }
    const stale = await this.isRunStale(run);
    return {
      status: stale
        ? "superseded"
        : succeeded === action.reviewerAgentIds.length
          ? "succeeded"
          : "partially-succeeded",
      metadata: { failedAgentIds, succeededReviewerCount: succeeded },
    };
  }

  private async reviseDesign(
    run: Run,
    action: Extract<PlannedAction, { type: "revise-design" }>,
  ): Promise<ActionResult> {
    const session = await this.store.getSession(run.sessionId);
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const design = await this.requiredArtifact(action.designArtifactId, "design");
    this.assertArtifact(design, run.sessionId, "design");
    const explicitReviewIds = action.includeReviewArtifactIds ?? [];
    if (new Set(explicitReviewIds).size !== explicitReviewIds.length) {
      throw new ValidationError("Review artifact IDs must be unique");
    }
    const explicitlySelectedReviews = await this.artifacts(explicitReviewIds);
    const links = await this.store.listArtifactLinks(run.sessionId);
    const currentReviewsForDesign = await this.store.listCurrentReviewsForDesign(
      run.sessionId,
      design.id,
    );
    const currentReviewIds = currentReviewsForDesign.map((review) => review.id);
    let currentReviewerConversationIds: string[] = [];
    for (const review of explicitlySelectedReviews) {
      this.assertArtifact(review, run.sessionId, "review");
      if (this.exactReviewTarget(review, links) !== design.id) {
        throw new ValidationError(`Review ${review.id} does not target design ${design.id}`);
      }
      if (!currentReviewIds.includes(review.id)) {
        throw new ValidationError(
          `Review ${review.id} is stale and cannot guide a revision`,
        );
      }
    }
    const reviewSummary = action.includeReviewSummaryArtifactId
      ? await this.store.getArtifact(action.includeReviewSummaryArtifactId)
      : undefined;
    let summarizedReviews: Artifact[] = [];
    if (reviewSummary) {
      this.assertArtifact(reviewSummary, run.sessionId, "review-summary");
      const summaryDesignTargets = links
        .filter(
          (link) =>
            link.sourceArtifactId === reviewSummary.id &&
            link.kind === "synthesizes",
        )
        .map((link) => link.targetArtifactId);
      if (
        summaryDesignTargets.length !== 1 ||
        summaryDesignTargets[0] !== design.id ||
        reviewSummary.metadata.targetDesignArtifactId !== design.id
      ) {
        throw new ValidationError(
          `Review summary ${reviewSummary.id} does not target design ${design.id}`,
        );
      }
      const summarizedReviewIds = links
        .filter(
          (link) =>
            link.sourceArtifactId === reviewSummary.id &&
            link.kind === "summarizes",
        )
        .map((link) => link.targetArtifactId);
      if (summarizedReviewIds.length === 0) {
        throw new ValidationError(
          `Review summary ${reviewSummary.id} does not summarize any reviews`,
        );
      }
      if (await this.store.isArtifactStale(reviewSummary.id)) {
        throw new ValidationError(
          `Review summary ${reviewSummary.id} is stale and cannot guide a revision`,
        );
      }
      if (
        action.includeReviewArtifactIds !== undefined &&
        !sameStringSet(action.includeReviewArtifactIds, summarizedReviewIds)
      ) {
        throw new ValidationError(
          "Explicit review IDs must exactly match the selected summary's frozen review set",
        );
      }
      if (!sameStringSet(summarizedReviewIds, currentReviewIds)) {
        throw new ValidationError(
          `Review summary ${reviewSummary.id} does not contain the complete current review set`,
        );
      }
      currentReviewerConversationIds = (
        await this.conversationArtifacts(run.sessionId, currentReviewIds)
      ).map((artifact) => artifact.id);
      summarizedReviews = await this.artifacts(summarizedReviewIds);
      for (const review of summarizedReviews) {
        this.assertArtifact(review, run.sessionId, "review");
        if (this.exactReviewTarget(review, links) !== design.id) {
          throw new ValidationError(
            `Review summary ${reviewSummary.id} includes a review for another design`,
          );
        }
      }
      const metadataReviewIds = reviewSummary.metadata.summarizedReviewArtifactIds;
      if (
        !Array.isArray(metadataReviewIds) ||
        !metadataReviewIds.every((id) => typeof id === "string") ||
        JSON.stringify(metadataReviewIds) !== JSON.stringify(summarizedReviewIds) ||
        reviewSummary.metadata.reviewSetHash !== reviewSetHash(summarizedReviews)
      ) {
        throw new ValidationError(
          `Review summary ${reviewSummary.id} has inconsistent frozen review metadata`,
        );
      }
    }
    const reviews = uniqueArtifacts([
      ...explicitlySelectedReviews,
      ...summarizedReviews,
    ]);
    const humans = await this.artifacts(action.includeHumanArtifactIds ?? []);
    for (const human of humans) {
      if (human.author.kind !== "human") throw new ValidationError(`Artifact ${human.id} is not human-authored`);
      this.assertInSession(human.sessionId, run.sessionId, "human artifact");
    }
    const agent = await this.store.getAgentConfig(session.settings.defaultDesignerAgentId);
    this.assertRole(agent, ["designer"]);
    const sections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      section("Exact design to revise", design, "model-output"),
      ...humanSections(humans),
      ...reviews.map((review, index) => section(`Selected review ${index + 1}`, review, "model-output")),
      ...(reviewSummary
        ? [section("Selected review synthesis", reviewSummary, "model-output")]
        : []),
    ];
    const context = this.context("revision", agent, REVISION_PROMPT, sections, action.instruction);
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke<RevisionControl>(run, agent, context, revisionControlSchema);
    const normalized = normalizeRevisionControl(invocation.response.control);
    const { revisionNote, ...designerControl } = normalized.control;
    const stale = await this.isRunStale(run);
    const revised = await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "design",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      control: designerControl,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      metadata: this.artifactMetadata(invocation, normalized.valid, stale),
      links: [
        { targetArtifactId: design.id, kind: "revises", metadata: {} },
        ...reviews.map((review) => ({ targetArtifactId: review.id, kind: "incorporates" as const, metadata: {} })),
        ...(reviewSummary
          ? [
              {
                targetArtifactId: reviewSummary.id,
                kind: "incorporates" as const,
                metadata: {},
              },
            ]
          : []),
        ...humans.map((human) => ({ targetArtifactId: human.id, kind: "incorporates" as const, metadata: {} })),
      ],
      makeCurrentDesign: !stale,
      ...(reviewSummary
        ? {
            expectedCurrentReviewSet: {
              designArtifactId: design.id,
              reviewArtifactIds: currentReviewIds,
              reviewerConversationArtifactIds: currentReviewerConversationIds,
            },
          }
        : {}),
    });
    const staleAfterCommit =
      stale || (await this.store.getRun(run.id)).status === "superseded";
    const note = await this.store.createArtifact({
      sessionId: run.sessionId,
      kind: "revision-note",
      author: await this.agentAuthor(agent),
      body: revisionNote,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      createdByRunId: run.id,
      metadata: { basedOnStaleContext: staleAfterCommit },
    });
    await this.store.createArtifactLink({
      sessionId: run.sessionId,
      sourceArtifactId: note.id,
      targetArtifactId: revised.id,
      kind: "responds-to",
    });
    const current = await this.store.getRun(run.id);
    await this.store.updateRun(run.id, {
      outputArtifactIds: [...new Set([...current.outputArtifactIds, note.id])],
    });
    return { status: staleAfterCommit ? "superseded" : "succeeded" };
  }

  private async produceAlternative(
    run: Run,
    action: Extract<PlannedAction, { type: "produce-alternative" }>,
  ): Promise<ActionResult> {
    const session = await this.store.getSession(run.sessionId);
    const brief = await this.requiredArtifact(action.fromBriefArtifactId, "brief");
    this.assertInSession(brief.sessionId, run.sessionId, "brief");
    if (brief.kind !== "initial-brief" && brief.kind !== "brief-revision") {
      throw new ValidationError(`Artifact ${brief.id} is not a brief`);
    }
    const branch = await this.store.createBranch({
      sessionId: run.sessionId,
      name: action.name,
      ...(session.activeDesignBranchId ? { parentBranchId: session.activeDesignBranchId } : {}),
      status: "candidate",
      makeActive: false,
    });
    const agent = await this.store.getAgentConfig(session.settings.defaultDesignerAgentId);
    const context = this.context(
      "design",
      agent,
      DESIGNER_PROMPT,
      [section("Current brief", brief, "authoritative-human")],
      `${action.instruction}\n\nProduce an independent alternative. You have deliberately not been shown the current design.`,
    );
    await this.setRunInputs(run.id, [brief.id]);
    const invocation = await this.invoke<DesignerControl>(run, agent, context, designerControlSchema);
    const normalized = normalizeDesignerControl(invocation.response.control);
    normalized.control.continuationOfCurrentBranch = false;
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "design",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      control: normalized.control,
      designBranchId: branch.id,
      metadata: { ...this.artifactMetadata(invocation, normalized.valid, stale), independentAlternative: true },
      links: [{ targetArtifactId: brief.id, kind: "derived-from", metadata: {} }],
      makeCurrentDesign: !stale,
    });
    return { status: stale ? "superseded" : "succeeded", metadata: { branchId: branch.id } };
  }

  private async askDesigner(
    run: Run,
    action: Extract<PlannedAction, { type: "ask-designer" }>,
  ): Promise<ActionResult> {
    const session = await this.store.getSession(run.sessionId);
    const design = await this.requiredArtifact(action.designArtifactId, "design");
    this.assertArtifact(design, run.sessionId, "design");
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const requester = await this.store.getParticipant(run.requestedByParticipantId);
    const question = await this.store.createArtifact({
      sessionId: run.sessionId,
      kind: "question",
      author: participantRef(requester),
      body: action.question,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      createdByRunId: run.id,
      metadata: {
        conversationTargetArtifactId: design.id,
        conversationTargetKind: "design",
      },
    });
    await this.store.createArtifactLink({
      sessionId: run.sessionId,
      sourceArtifactId: question.id,
      targetArtifactId: design.id,
      kind: "responds-to",
    });
    const priorConversation = (
      await this.conversationArtifacts(run.sessionId, [design.id])
    ).filter((artifact) => artifact.id !== question.id);
    const agent = await this.store.getAgentConfig(session.settings.defaultDesignerAgentId);
    this.assertRole(agent, ["designer"]);
    const sections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      section("Frozen design under discussion", design, "model-output"),
      ...conversationSections("Earlier design conversation", priorConversation),
      section("Human question", question, "human-message"),
    ];
    const context = this.context(
      "question-answering",
      agent,
      DESIGN_QA_PROMPT,
      sections,
      action.question,
    );
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke(run, agent, context);
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "answer",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      metadata: {
        ...this.artifactMetadata(invocation, true, stale),
        conversationTargetArtifactId: design.id,
        conversationTargetKind: "design",
      },
      links: [
        { targetArtifactId: question.id, kind: "answers", metadata: {} },
        { targetArtifactId: design.id, kind: "responds-to", metadata: {} },
      ],
    });
    return { status: stale ? "superseded" : "succeeded" };
  }

  private async askReviewer(
    run: Run,
    action: Extract<PlannedAction, { type: "ask-reviewer" }>,
  ): Promise<ActionResult> {
    const review = await this.requiredArtifact(action.reviewArtifactId, "review");
    this.assertArtifact(review, run.sessionId, "review");
    const links = await this.store.listArtifactLinks(run.sessionId);
    const targetId = links.find((link) => link.sourceArtifactId === review.id && link.kind === "reviews")?.targetArtifactId;
    const design = await this.requiredArtifact(targetId, "review target");
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const requester = await this.store.getParticipant(run.requestedByParticipantId);
    const question = await this.store.createArtifact({
      sessionId: run.sessionId,
      kind: "question",
      author: participantRef(requester),
      body: action.question,
      ...(review.designBranchId ? { designBranchId: review.designBranchId } : {}),
      createdByRunId: run.id,
      metadata: {
        conversationTargetArtifactId: review.id,
        conversationTargetKind: "review",
      },
    });
    await this.store.createArtifactLink({
      sessionId: run.sessionId,
      sourceArtifactId: question.id,
      targetArtifactId: review.id,
      kind: "responds-to",
    });
    const agentId = String(review.metadata.agentConfigId ?? "");
    if (!agentId) throw new ValidationError(`Review ${review.id} has no producing agent metadata`);
    const agent = await this.store.getAgentConfig(agentId);
    this.assertRole(agent, ["reviewer"]);
    const priorConversation = (
      await this.conversationArtifacts(run.sessionId, [review.id])
    ).filter((artifact) => artifact.id !== question.id);
    const sections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      section("Frozen design originally reviewed", design, "model-output"),
      section("Original review", review, "model-output"),
      ...conversationSections("Earlier reviewer conversation", priorConversation),
      section("Human follow-up question", question, "human-message"),
    ];
    const context = this.context("question-answering", agent, FOLLOW_UP_PROMPT, sections, action.question);
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke(run, agent, context);
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "answer",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      ...(review.designBranchId ? { designBranchId: review.designBranchId } : {}),
      metadata: {
        ...this.artifactMetadata(invocation, true, stale),
        conversationTargetArtifactId: review.id,
        conversationTargetKind: "review",
      },
      links: [
        { targetArtifactId: question.id, kind: "answers", metadata: {} },
        { targetArtifactId: review.id, kind: "responds-to", metadata: {} },
      ],
    });
    return { status: stale ? "superseded" : "succeeded" };
  }

  private async summarizeReviews(
    run: Run,
    action: Extract<PlannedAction, { type: "summarize-reviews" }>,
  ): Promise<ActionResult> {
    if (action.reviewArtifactIds.length === 0) throw new ValidationError("Select at least one review");
    if (new Set(action.reviewArtifactIds).size !== action.reviewArtifactIds.length) {
      throw new ValidationError("Review artifact IDs must be unique");
    }
    const session = await this.store.getSession(run.sessionId);
    const design = await this.store.getArtifact(action.designArtifactId);
    this.assertArtifact(design, run.sessionId, "design");
    const selectedReviews = await this.artifacts(action.reviewArtifactIds);
    const links = await this.store.listArtifactLinks(run.sessionId);
    const currentReviews = await this.store.listCurrentReviewsForDesign(
      run.sessionId,
      design.id,
    );
    const currentReviewIds = currentReviews.map((review) => review.id);
    for (const review of selectedReviews) {
      this.assertArtifact(review, run.sessionId, "review");
      const targetDesignId = this.exactReviewTarget(review, links);
      if (targetDesignId !== design.id) {
        throw new ValidationError(
          "All selected reviews must target the same exact design artifact",
          { reviewArtifactId: review.id, expectedDesignArtifactId: design.id, targetDesignId },
        );
      }
      if (!currentReviewIds.includes(review.id)) {
        throw new ValidationError(`Review ${review.id} is stale and cannot be summarized`);
      }
    }
    if (!sameStringSet(action.reviewArtifactIds, currentReviewIds)) {
      throw new ValidationError(
        "Selected reviews must exactly match the complete current review set",
      );
    }
    const reviews = currentReviews;
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const reviewerConversation = await this.conversationArtifacts(
      run.sessionId,
      currentReviewIds,
    );
    const agentId = session.settings.defaultAdjudicatorAgentId ?? session.settings.defaultDesignerAgentId;
    const agent = await this.store.getAgentConfig(agentId);
    this.assertRole(agent, ["adjudicator", "summarizer", "designer"]);
    const sections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      section("Frozen design reviewed by the council", design, "model-output"),
      ...reviews.flatMap((review, index) => [
        section(
          `Independent review ${index + 1} · ${review.author.displayName}`,
          review,
          "model-output",
        ),
        ...conversationSections(
          `Attributed follow-up with ${review.author.displayName}`,
          conversationArtifactsForTargets([review.id], reviewerConversation, links),
        ),
      ]),
    ];
    const context = this.context("adjudication", agent, SUMMARIZER_PROMPT, sections, "Synthesize the selected reviews.");
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke(run, agent, context);
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "review-summary",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      metadata: {
        ...this.artifactMetadata(invocation, true, stale),
        targetDesignArtifactId: design.id,
        summarizedReviewArtifactIds: reviews.map((review) => review.id),
        reviewSetHash: reviewSetHash(reviews),
        includedReviewerConversationArtifactIds: reviewerConversation.map(
          (artifact) => artifact.id,
        ),
        reviewerConversationSetHash: artifactSetHash(reviewerConversation),
      },
      links: [
        { targetArtifactId: design.id, kind: "synthesizes", metadata: {} },
        ...reviews.map((review) => ({
          targetArtifactId: review.id,
          kind: "summarizes" as const,
          metadata: {},
        })),
        ...reviewerConversation.map((artifact) => ({
          targetArtifactId: artifact.id,
          kind: "incorporates" as const,
          metadata: { attribution: artifact.author.displayName },
        })),
      ],
      expectedCurrentReviewSet: {
        designArtifactId: design.id,
        reviewArtifactIds: currentReviewIds,
        reviewerConversationArtifactIds: reviewerConversation.map(
          (artifact) => artifact.id,
        ),
      },
    });
    const staleAfterCommit =
      stale || (await this.store.getRun(run.id)).status === "superseded";
    return { status: staleAfterCommit ? "superseded" : "succeeded" };
  }

  private async verifyDesign(
    run: Run,
    action: Extract<PlannedAction, { type: "verify-design" }>,
  ): Promise<ActionResult> {
    const session = await this.store.getSession(run.sessionId);
    const verifierId = session.settings.defaultVerifierAgentId;
    if (!verifierId) throw new ValidationError("This session has no verifier agent configured");
    const agent = await this.store.getAgentConfig(verifierId);
    this.assertRole(agent, ["verifier"]);
    const design = await this.requiredArtifact(action.designArtifactId, "design");
    this.assertArtifact(design, run.sessionId, "design");
    const links = await this.store.listArtifactLinks(run.sessionId);
    const priorId = links.find((link) => link.sourceArtifactId === design.id && link.kind === "revises")?.targetArtifactId;
    const prior = priorId ? await this.store.getArtifact(priorId) : undefined;
    const projection = await this.store.getSessionProjection(run.sessionId);
    const brief = await this.optionalArtifact(projection.currentBriefArtifactId);
    const artifacts = await this.store.listArtifacts({ sessionId: run.sessionId });
    const relevantReviews = prior
      ? artifacts.filter((artifact) => artifact.kind === "review" && links.some((link) => link.sourceArtifactId === artifact.id && link.targetArtifactId === prior.id && link.kind === "reviews"))
      : [];
    const revisionNotes = artifacts.filter((artifact) => artifact.kind === "revision-note" && links.some((link) => link.sourceArtifactId === artifact.id && link.targetArtifactId === design.id && link.kind === "responds-to"));
    const humans = await this.authoritativeHumanArtifacts(
      run.sessionId,
      brief ? [brief.id] : [],
    );
    const sections = [
      ...(brief ? [section("Current brief", brief, "authoritative-human")] : []),
      ...(prior ? [section("Prior design", prior, "model-output")] : []),
      section("Revised design to verify", design, "model-output"),
      ...humanSections(humans),
      ...relevantReviews.map((review, index) => section(`Motivating review ${index + 1}`, review, "model-output")),
      ...revisionNotes.map((note) => section("Revision note", note, "model-output")),
    ];
    const context = this.context("verification", agent, VERIFIER_PROMPT, sections, "Verify this exact design revision.");
    await this.setRunInputs(run.id, context.sourceArtifactIds);
    const invocation = await this.invoke<VerificationControl>(run, agent, context, verificationControlSchema);
    const normalized = normalizeVerificationControl(invocation.response.control);
    const stale = await this.isRunStale(run);
    await this.commitInvocation(invocation, run, {
      sessionId: run.sessionId,
      kind: "verification",
      author: await this.agentAuthor(agent),
      body: invocation.response.body,
      control: normalized.control,
      ...(design.designBranchId ? { designBranchId: design.designBranchId } : {}),
      metadata: this.artifactMetadata(invocation, normalized.valid, stale),
      links: [{ targetArtifactId: design.id, kind: "verifies", metadata: {} }],
    });
    return { status: stale ? "superseded" : "succeeded" };
  }

  private context(
    purpose: Parameters<typeof buildContext>[0]["purpose"],
    agent: AgentConfig,
    rolePrompt: string,
    sections: ContextSection[],
    taskInstruction: string,
  ): BuiltContext {
    return buildContext({
      purpose,
      systemPrompt: [rolePrompt, agent.systemPrompt].filter(Boolean).join("\n\n"),
      ...(agent.mandate ? { mandate: agent.mandate } : {}),
      sections,
      taskInstruction,
      maxEstimatedInputTokens: this.maxEstimatedInputTokens,
    });
  }

  private async invoke<TControl = undefined>(
    run: Run,
    agent: AgentConfig,
    context: BuiltContext,
    controlSchema?: JsonObject,
  ): Promise<Invocation<TControl>> {
    const callId = this.id();
    const snapshotId = this.id();
    const startedAt = Date.now();
    const controller = new AbortController();
    const controllers = this.abortControllers.get(run.id) ?? new Set<AbortController>();
    controllers.add(controller);
    this.abortControllers.set(run.id, controllers);
    let call: ModelCall | undefined;

    try {
      if ((await this.store.getRun(run.id)).status === "cancelled") {
        controller.abort();
      }
      const snapshot = await this.store.createContextSnapshot({
        id: snapshotId,
        runId: run.id,
        modelCallId: callId,
        systemPrompt: context.systemPrompt,
        messages: context.messages,
        sourceArtifactIds: context.sourceArtifactIds,
      });
      call = await this.store.createModelCall({
        id: callId,
        runId: run.id,
        agentConfigId: agent.id,
        provider: agent.model.provider,
        model: agent.model.model,
        contextSnapshotId: snapshot.id,
        status: "running",
        attempt: 1,
      });
      if (controller.signal.aborted) {
        throw new ModelProviderError("Model call was cancelled", {
          code: "cancelled",
          retryable: false,
        });
      }
      const response = await this.providers.get(agent.model.provider).generate<TControl>({
        model: agent.model.model,
        systemPrompt: context.systemPrompt,
        messages: context.messages,
        ...(agent.temperature === undefined ? {} : { temperature: agent.temperature }),
        ...(agent.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: agent.reasoningEffort }),
        ...(agent.maxOutputTokens === undefined ? {} : { maxOutputTokens: agent.maxOutputTokens }),
        ...(controlSchema ? { controlSchema } : {}),
        abortSignal: controller.signal,
        metadata: { runId: run.id, modelCallId: call.id, purpose: context.purpose },
      });
      return { agent, call, snapshot, response, latencyMs: Date.now() - startedAt };
    } catch (error) {
      if (call) {
        await this.store.updateModelCall(call.id, {
          status: controller.signal.aborted ? "cancelled" : "failed",
          completedAt: this.timestamp(),
          latencyMs: Date.now() - startedAt,
          error: toRunError(error),
        });
      }
      throw error;
    } finally {
      controllers.delete(controller);
    }
  }

  private async commitInvocation<TControl>(
    invocation: Invocation<TControl>,
    run: Run,
    input: {
      sessionId: string;
      kind: Artifact["kind"];
      author: ParticipantRef;
      body: string;
      control?: unknown;
      designBranchId?: string;
      metadata: JsonObject;
      links: Array<{ targetArtifactId: string; kind: import("../../shared/types.js").ArtifactLinkKind; metadata: JsonObject }>;
      makeCurrentDesign?: boolean;
      expectedCurrentReviewSet?: {
        designArtifactId: string;
        reviewArtifactIds: string[];
        reviewerConversationArtifactIds?: string[];
      };
    },
  ): Promise<Artifact> {
    if ((await this.store.getRun(run.id)).status === "cancelled") {
      await this.store.updateModelCall(invocation.call.id, {
        status: "cancelled",
        completedAt: this.timestamp(),
        latencyMs: invocation.latencyMs,
        error: { code: "cancelled", message: "Model call was cancelled", retryable: false },
      });
      throw new ModelProviderError("Model call was cancelled", {
        code: "cancelled",
        retryable: false,
      });
    }
    const commitInput = {
      runId: run.id,
      modelCallId: invocation.call.id,
      artifact: {
        sessionId: input.sessionId,
        kind: input.kind,
        author: input.author,
        body: input.body,
        ...(input.control === undefined ? {} : { control: input.control }),
        ...(input.designBranchId ? { designBranchId: input.designBranchId } : {}),
        metadata: input.metadata,
      },
      links: input.links,
      ...(input.makeCurrentDesign === undefined ? {} : { makeCurrentDesign: input.makeCurrentDesign }),
      ...(input.expectedCurrentReviewSet
        ? { expectedCurrentReviewSet: input.expectedCurrentReviewSet }
        : {}),
      modelCallPatch: {
        ...invocation.response.usage,
        latencyMs: invocation.latencyMs,
        ...(invocation.response.providerRequestId ? { providerRequestId: invocation.response.providerRequestId } : {}),
        ...(invocation.response.finishReason ? { finishReason: invocation.response.finishReason } : {}),
        ...(invocation.response.rawMetadata ? { rawMetadata: invocation.response.rawMetadata } : {}),
      },
    };
    if (invocation.call.retryOfModelCallId) {
      return (await this.store.completeReviewerRetry(commitInput)).artifact;
    }
    return await this.store.commitModelOutput(commitInput);
  }

  private artifactMetadata<TControl>(
    invocation: Invocation<TControl>,
    validControl: boolean,
    stale: boolean,
  ): JsonObject {
    return {
      agentConfigId: invocation.agent.id,
      contextSnapshotId: invocation.snapshot.id,
      modelCallId: invocation.call.id,
      controlValid: validControl,
      basedOnStaleContext: stale,
      ...(invocation.response.warnings?.length ? { warnings: invocation.response.warnings } : {}),
    };
  }

  private async authoritativeHumanArtifacts(sessionId: string, excluded: string[]): Promise<Artifact[]> {
    const projection = await this.store.getSessionProjection(sessionId);
    const excludedIds = new Set(excluded);
    return (await this.artifacts(projection.authoritativeHumanArtifactIds))
      .filter(
        (artifact) =>
          !excludedIds.has(artifact.id) &&
          (artifact.kind !== "human-message" || artifact.metadata.authoritative === true),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private async artifacts(ids: string[]): Promise<Artifact[]> {
    return await Promise.all(ids.map((id) => this.store.getArtifact(id)));
  }

  private async conversationArtifacts(
    sessionId: string,
    targetArtifactIds: string[],
  ): Promise<Artifact[]> {
    const [artifacts, links] = await Promise.all([
      this.store.listArtifacts({ sessionId }),
      this.store.listArtifactLinks(sessionId),
    ]);
    return conversationArtifactsForTargets(targetArtifactIds, artifacts, links);
  }

  private async optionalArtifact(id: string | undefined): Promise<Artifact | undefined> {
    return id ? await this.store.getArtifact(id) : undefined;
  }

  private async requiredArtifact(id: string | undefined, label: string): Promise<Artifact> {
    if (!id) throw new ValidationError(`The session has no ${label}`);
    return await this.store.getArtifact(id);
  }

  private exactReviewTarget(review: Artifact, links: ArtifactLink[]): string {
    const targets = links
      .filter(
        (link) =>
          link.sourceArtifactId === review.id && link.kind === "reviews",
      )
      .map((link) => link.targetArtifactId);
    if (targets.length !== 1) {
      throw new ValidationError(
        `Review ${review.id} must target exactly one design artifact`,
      );
    }
    return targets[0]!;
  }

  private async reviewTargetFromSnapshot(
    run: Run,
    snapshot: ContextSnapshot,
  ): Promise<Artifact> {
    const artifacts = await this.artifacts(snapshot.sourceArtifactIds);
    const designs = artifacts.filter(
      (artifact) => artifact.sessionId === run.sessionId && artifact.kind === "design",
    );
    if (designs.length !== 1) {
      throw new ValidationError(
        `Reviewer context ${snapshot.id} must contain exactly one frozen design`,
      );
    }
    return designs[0]!;
  }

  private async agentAuthor(agent: AgentConfig): Promise<ParticipantRef> {
    const participant = (await this.store.listParticipants()).find(
      (candidate) => candidate.kind === "agent" && candidate.agentConfigId === agent.id,
    );
    return participant ? participantRef(participant) : { id: `agent:${agent.id}`, kind: "agent", displayName: agent.name };
  }

  private assertArtifact(artifact: Artifact, sessionId: string, kind: Artifact["kind"]): void {
    this.assertInSession(artifact.sessionId, sessionId, kind);
    if (artifact.kind !== kind) throw new ValidationError(`Artifact ${artifact.id} is not a ${kind}`);
  }

  private assertInSession(actual: string, expected: string, label: string): void {
    if (actual !== expected) throw new ValidationError(`The ${label} does not belong to session ${expected}`);
  }

  private assertRole(agent: AgentConfig, roles: AgentConfig["role"][]): void {
    if (!roles.includes(agent.role)) throw new ValidationError(`Agent ${agent.id} cannot perform this action`);
  }

  private async setRunInputs(runId: string, ids: string[]): Promise<void> {
    await this.store.updateRun(runId, { inputArtifactIds: [...new Set(ids)] });
  }

  private async isRunStale(run: Run): Promise<boolean> {
    return (await this.store.getRun(run.id)).status === "superseded";
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function section(
  label: string,
  artifact: Artifact,
  authority: ContextSection["authority"],
): ContextSection {
  return { label, artifact, authority };
}

function humanSections(artifacts: Artifact[]): ContextSection[] {
  return artifacts.map((artifact, index) =>
    section(`Authoritative human statement ${index + 1}`, artifact, "authoritative-human"),
  );
}

function conversationSections(label: string, artifacts: Artifact[]): ContextSection[] {
  return artifacts.map((artifact, index) =>
    section(
      `${label} ${index + 1} · ${artifact.author.displayName} · ${artifact.kind}`,
      artifact,
      artifact.author.kind === "human" ? "human-message" : "model-output",
    ),
  );
}

function uniqueArtifacts(artifacts: Artifact[]): Artifact[] {
  const seen = new Set<string>();
  return artifacts.filter((artifact) => {
    if (seen.has(artifact.id)) return false;
    seen.add(artifact.id);
    return true;
  });
}

function reviewSetHash(reviews: Artifact[]): string {
  return artifactSetHash(reviews);
}

function artifactSetHash(artifacts: Artifact[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        artifacts
          .map((artifact) => ({
            artifactId: artifact.id,
            contentHash: artifact.contentHash,
          }))
          .sort((a, b) => a.artifactId.localeCompare(b.artifactId)),
      ),
    )
    .digest("hex");
}

function sameStringSet(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((value) => right.includes(value))
  );
}

function participantRef(participant: Awaited<ReturnType<CouncilStore["getParticipant"]>>): ParticipantRef {
  return { id: participant.id, kind: participant.kind, displayName: participant.displayName };
}

function runKindFor(action: PlannedAction): Run["kind"] {
  switch (action.type) {
    case "produce-design":
    case "produce-alternative":
      return "design";
    case "review-design":
      return action.reviewerAgentIds.length === 1 ? "review" : "review-batch";
    case "revise-design":
      return "revision";
    case "ask-designer":
    case "ask-reviewer":
      return "question-answer";
    case "summarize-reviews":
      return "review-summary";
    case "verify-design":
      return "verification";
    case "ask-human":
    case "finish":
      return "routing";
  }
}

function toRunError(error: unknown): RunError {
  if (error instanceof ModelProviderError) {
    return {
      code: error.details.code,
      message: error.message,
      retryable: error.details.retryable,
      details: {
        ...(error.details.status ? { status: error.details.status } : {}),
        ...(error.details.providerRequestId ? { providerRequestId: error.details.providerRequestId } : {}),
      },
    };
  }
  if (error instanceof Error) {
    return { code: "run_failed", message: error.message, retryable: false };
  }
  return { code: "run_failed", message: "The run failed", retryable: false };
}
