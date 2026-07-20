import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { councilApi } from "./api";
import { MarkdownArticle } from "./MarkdownArticle";
import type {
  AgentConfigSummary,
  Artifact,
  ContextSnapshot,
  DesignBranch,
  ReviewControl,
  Run,
  RunDetails,
  SessionListItem,
  SessionView,
  StartRunAction,
} from "./types";

type ActionDialog = "new-session" | "review" | "revise" | "alternative" | "accept" | null;
type MainSurface = "design" | "brief" | "activity";

const DEFAULT_REVIEWERS: AgentConfigSummary[] = [
  {
    id: "reviewer-correctness",
    name: "Correctness & invariants",
    role: "reviewer",
    mandate: "Contradictions, state transitions, invalid assumptions",
    model: { provider: "openrouter", model: "anthropic/claude-sonnet-4" },
  },
  {
    id: "reviewer-failure",
    name: "Failure & adversarial",
    role: "reviewer",
    mandate: "Partial failures, races, resource exhaustion, recovery",
    model: { provider: "openrouter", model: "openai/gpt-4.1" },
  },
  {
    id: "reviewer-simplicity",
    name: "Simplicity & API quality",
    role: "reviewer",
    mandate: "Unnecessary machinery, awkward boundaries, implementation cost",
    model: { provider: "openrouter", model: "google/gemini-2.5-pro" },
  },
  {
    id: "reviewer-storage",
    name: "Storage & operations",
    role: "reviewer",
    mandate: "Durability, migration, replay, observability, recovery",
    model: { provider: "openrouter", model: "anthropic/claude-sonnet-4" },
  },
  {
    id: "reviewer-security",
    name: "Security & trust",
    role: "reviewer",
    mandate: "Authority, tenant isolation, leakage, unsafe tool access",
    model: { provider: "openrouter", model: "openai/gpt-4.1" },
  },
  {
    id: "reviewer-product",
    name: "Product coverage",
    role: "reviewer",
    mandate: "Missing workflows, acceptance criteria, human interaction gaps",
    model: { provider: "openrouter", model: "google/gemini-2.5-pro" },
  },
];

function shortId(id: string) {
  return id.slice(0, 7);
}

function displayDate(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function elapsed(ms?: number) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function money(value?: number) {
  if (value == null) return "—";
  return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(value);
}

function titleCase(value: string) {
  return value
    .replace(/-/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function statusLabel(value: string) {
  return value === "awaiting-human" ? "Decision needed" : titleCase(value);
}

function sameIds(left: Iterable<string>, right: Iterable<string>) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((id) => rightSet.has(id));
}

function runActionMetadata(run: Run): Record<string, unknown> | undefined {
  const action = run.metadata.action;
  return action && typeof action === "object" && !Array.isArray(action)
    ? action as Record<string, unknown>
    : undefined;
}

function artifactLabel(artifact?: Artifact) {
  if (!artifact) return "Unknown artifact";
  if (artifact.kind === "design") return `Design · R${artifact.round}`;
  if (artifact.kind === "review") return `Review · ${artifact.author.displayName}`;
  return `${titleCase(artifact.kind)} · R${artifact.round}`;
}

function conversationForTarget(
  targetArtifactId: string,
  artifacts: Artifact[],
  links: SessionView["links"],
) {
  const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const questionIds = new Set(
    links
      .filter(
        (link) =>
          link.kind === "responds-to" &&
          link.targetArtifactId === targetArtifactId &&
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

function statusTone(status: string) {
  if (["succeeded", "accepted", "complete", "accept"].includes(status)) return "positive";
  if (["failed", "reconsider-fundamentally", "cancelled"].includes(status)) return "negative";
  if (["running", "reviewing", "designing", "revising", "verifying"].includes(status)) return "active";
  if (["partially-succeeded", "revise", "awaiting-human", "superseded"].includes(status)) return "warning";
  return "neutral";
}

function StatusMark({ value, label }: { value: string; label?: string }) {
  return (
    <span className={`status-mark tone-${statusTone(value)}`}>
      <i aria-hidden="true" />
      {label ?? statusLabel(value)}
    </span>
  );
}

function EmptyState({ eyebrow, title, body, action }: { eyebrow: string; title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="empty-state">
      <span className="empty-figure" aria-hidden="true">
        §
      </span>
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
        <p>{body}</p>
        {action}
      </div>
    </div>
  );
}

function LoadingLedger() {
  return (
    <div className="loading-ledger" aria-label="Loading">
      <span />
      <span />
      <span />
      <p>Opening the working papers…</p>
    </div>
  );
}

function ConversationThread({
  title,
  description,
  artifacts,
  isSubmitting,
  onSubmit,
  compact = false,
}: {
  title: string;
  description: string;
  artifacts: Artifact[];
  isSubmitting: boolean;
  onSubmit: (question: string) => void;
  compact?: boolean;
}) {
  const [question, setQuestion] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = question.trim();
    if (!value || isSubmitting) return;
    setQuestion("");
    onSubmit(value);
  };
  return (
    <section className={`conversation-thread${compact ? " is-compact" : ""}`}>
      <header>
        <div>
          <p className="eyebrow">Attributed conversation</p>
          <h3>{title}</h3>
        </div>
        <span>{artifacts.filter((artifact) => artifact.kind === "answer").length} replies</span>
      </header>
      <p className="conversation-description">{description}</p>
      {artifacts.length > 0 && (
        <div className="conversation-messages" aria-label={title}>
          {artifacts.map((artifact) => (
            <article className={artifact.author.kind === "human" ? "from-human" : "from-agent"} key={artifact.id}>
              <div>
                <strong>{artifact.author.displayName}</strong>
                <small>{titleCase(artifact.kind)} · {displayDate(artifact.createdAt)}</small>
              </div>
              <MarkdownArticle source={artifact.body} compact />
            </article>
          ))}
        </div>
      )}
      <form onSubmit={submit}>
        <textarea
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask about an assumption, tradeoff, or missing detail…"
          rows={compact ? 2 : 3}
        />
        <button type="submit" disabled={isSubmitting || !question.trim()}>
          {isSubmitting ? "Waiting…" : "Ask"} <span>→</span>
        </button>
      </form>
    </section>
  );
}

function Modal({ title, eyebrow, children, onClose, wide = false }: { title: string; eyebrow: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="modal-scrim" role="presentation" onMouseDown={onClose}>
      <section className={`modal-sheet${wide ? " modal-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-header">
          <div>
            <p className="eyebrow">{eyebrow}</p>
            <h2>{title}</h2>
          </div>
          <button className="icon-button" onClick={onClose} type="button" aria-label="Close dialog">
            ×
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

function SessionRail({ sessions, selectedId, onSelect, onCreate }: { sessions: SessionListItem[]; selectedId: string | undefined; onSelect: (id: string) => void; onCreate: () => void }) {
  return (
    <aside className="session-rail">
      <div className="rail-heading">
        <div>
          <p className="eyebrow">Open dossiers</p>
          <span>{sessions.length} total</span>
        </div>
        <button className="square-add" onClick={onCreate} type="button" aria-label="Create session">
          +
        </button>
      </div>
      <nav className="session-list" aria-label="Design sessions">
        {sessions.length === 0 ? (
          <p className="rail-empty">No working dossiers yet.</p>
        ) : (
          sessions.map((session, index) => (
            <button
              className={`session-row${selectedId === session.id ? " is-selected" : ""}`}
              key={session.id}
              onClick={() => onSelect(session.id)}
              type="button"
            >
              <span className="session-index">{String(index + 1).padStart(2, "0")}</span>
              <span className="session-copy">
                <strong>{session.title}</strong>
                <small>
                  {session.phase ? titleCase(session.phase) : titleCase(session.status)} · {displayDate(session.updatedAt)}
                </small>
              </span>
              {(session.activeRunCount ?? 0) > 0 && <i className="live-dot" title="Active run" />}
            </button>
          ))
        )}
      </nav>
      <div className="rail-colophon">
        <span>Provider</span>
        <strong>OpenRouter</strong>
        <small>Model identities recorded per call</small>
      </div>
    </aside>
  );
}

function BranchTabs({ branches, currentId, onSelect }: { branches: DesignBranch[]; currentId: string | undefined; onSelect: (id: string) => void }) {
  if (!branches.length) return null;
  return (
    <div className="branch-tabs" role="tablist" aria-label="Design branches">
      {branches.map((branch) => (
        <button className={branch.id === currentId ? "is-active" : ""} key={branch.id} onClick={() => onSelect(branch.id)} type="button" role="tab">
          <span>{branch.parentBranchId ? "↳" : "●"}</span>
          {branch.name}
          {branch.status === "accepted" && <em>accepted</em>}
        </button>
      ))}
    </div>
  );
}

function ReviewPanel({
  reviews,
  selectedDesign,
  currentDesignId,
  artifacts,
  links,
  summary,
  hasStaleSummary,
  synthesisInProgress,
  reviewsStillArriving,
  synthesisSubmitting,
  designAccepted,
  designIsCurrent,
  activeId,
  isSubmitting,
  onActivate,
  onReference,
  onQuestion,
  onRunReview,
  onSynthesize,
  onRevise,
  onAccept,
}: {
  reviews: Artifact<ReviewControl>[];
  selectedDesign: Artifact | undefined;
  currentDesignId: string | undefined;
  artifacts: Artifact[];
  links: SessionView["links"];
  summary: Artifact | undefined;
  hasStaleSummary: boolean;
  synthesisInProgress: boolean;
  reviewsStillArriving: boolean;
  synthesisSubmitting: boolean;
  designAccepted: boolean;
  designIsCurrent: boolean;
  activeId: string | undefined;
  isSubmitting: boolean;
  onActivate: (id: string) => void;
  onReference: (artifact: Artifact) => void;
  onQuestion: (artifact: Artifact, question: string) => void;
  onRunReview: () => void;
  onSynthesize: () => void;
  onRevise: () => void;
  onAccept: () => void;
}) {
  const targetFor = (review: Artifact) =>
    links.find((link) => link.sourceArtifactId === review.id && link.kind === "reviews")?.targetArtifactId ??
    (typeof review.metadata.targetDesignArtifactId === "string" ? review.metadata.targetDesignArtifactId : undefined);
  const recommendationCounts = reviews.reduce<Record<string, number>>((counts, review) => {
    const recommendation = review.control?.recommendation ?? "unclassified";
    counts[recommendation] = (counts[recommendation] ?? 0) + 1;
    return counts;
  }, {});
  const blockerCount = reviews.filter((review) => review.control?.hasBlockingConcerns).length;
  const reviewerConversationCount = reviews.reduce(
    (count, review) => count + conversationForTarget(review.id, artifacts, links).length,
    0,
  );

  return (
    <aside className="review-column">
      <header className="review-heading">
        <div>
          <p className="eyebrow">Independent record</p>
          <h2>Review desk</h2>
        </div>
        <button className="text-button" onClick={onRunReview} type="button" disabled={!selectedDesign || !designIsCurrent}>
          + Convene
        </button>
      </header>
      {selectedDesign && (
        <section className={`synthesis-panel${summary ? " has-summary" : ""}`}>
          <header>
            <div>
              <p className="eyebrow">Council synthesis</p>
              <h3>{!designIsCurrent ? "Historical council record" : summary ? "The council record" : hasStaleSummary ? "The record has changed" : "Make the dissent legible"}</h3>
            </div>
            {!designIsCurrent ? (
              <StatusMark value="superseded" label="Historical" />
            ) : synthesisInProgress ? (
              <StatusMark value="running" label="Synthesizing" />
            ) : reviewsStillArriving ? (
              <StatusMark value="running" label="Reviews arriving" />
            ) : summary ? (
              <StatusMark value="succeeded" label="Current" />
            ) : hasStaleSummary ? (
              <StatusMark value="superseded" label="Refresh needed" />
            ) : (
              <span className="synthesis-folio">Σ</span>
            )}
          </header>
          <p className="synthesis-instruction">
            The council consolidates reviews and attributed follow-up conversations. You choose whether to revise, ask more, or accept.
          </p>
          {reviews.length > 0 && (
            <div className="synthesis-signals" aria-label="Aggregate review signals">
              <span><strong>{reviews.length}</strong> filed</span>
              {(recommendationCounts.accept ?? 0) > 0 && <span className="signal-positive"><strong>{recommendationCounts.accept}</strong> accept</span>}
              {(recommendationCounts["accept-with-minor-changes"] ?? 0) > 0 && <span><strong>{recommendationCounts["accept-with-minor-changes"]}</strong> minor</span>}
              {(recommendationCounts.revise ?? 0) > 0 && <span className="signal-warning"><strong>{recommendationCounts.revise}</strong> revise</span>}
              {(recommendationCounts["reconsider-fundamentally"] ?? 0) > 0 && <span className="signal-negative"><strong>{recommendationCounts["reconsider-fundamentally"]}</strong> reconsider</span>}
              {blockerCount > 0 && <span className="signal-negative"><strong>{blockerCount}</strong> blocker{blockerCount === 1 ? "" : "s"}</span>}
              {reviewerConversationCount > 0 && <span><strong>{reviewerConversationCount}</strong> Q&amp;A artifacts</span>}
            </div>
          )}
          {!designIsCurrent ? (
            <div className="synthesis-unavailable">This is a prior frozen version. Its reviews and summaries remain in the artifact history, but only the branch’s current design can carry a current council record.</div>
          ) : synthesisInProgress ? (
            <div className="synthesis-progress" role="status">
              <span><i /><i /><i /></span>
              <div><strong>Synthesis in progress</strong><small>The adjudicator is reading this exact frozen review set.</small></div>
            </div>
          ) : reviewsStillArriving ? (
            <div className="synthesis-waiting">
              <strong>Reviews still arriving</strong>
              <span>Wait for the current batch or retry to finish before freezing the set for synthesis.</span>
            </div>
          ) : summary ? (
            <>
              <div className="synthesis-copy">
                <MarkdownArticle source={summary.body} compact />
                <footer><span>Summary · {shortId(summary.id)}</span><button type="button" onClick={() => onReference(summary)}>Reference</button></footer>
              </div>
              <div className="synthesis-decisions">
                <button type="button" onClick={onRevise}><span>01</span><strong>Request revision</strong></button>
                <button type="button" onClick={onRunReview}><span>02</span><strong>Follow-up review</strong></button>
                <button className="decision-accept" type="button" onClick={onAccept} disabled={designAccepted}><span>03</span><strong>{designAccepted ? "Design accepted" : "Accept design"}</strong></button>
              </div>
            </>
          ) : reviews.length > 0 ? (
            <button className="synthesize-button" type="button" onClick={onSynthesize} disabled={synthesisSubmitting}>
              <span aria-hidden="true">Σ</span>
              <strong>{synthesisSubmitting ? "Commissioning…" : `${hasStaleSummary ? "Refresh synthesis" : "Synthesize"} ${reviews.length} review${reviews.length === 1 ? "" : "s"}`}</strong>
              <i aria-hidden="true">→</i>
            </button>
          ) : (
            <div className="synthesis-unavailable">Convene reviewers to create the evidence this synthesis will reconcile.</div>
          )}
        </section>
      )}
      {!selectedDesign ? (
        <div className="quiet-empty">Select a design to inspect its council record.</div>
      ) : reviews.length === 0 ? (
        <div className="quiet-empty">
          <strong>{designIsCurrent ? "No opinions filed" : "Historical version"}</strong>
          <span>{designIsCurrent ? "This frozen version has not been reviewed." : "Stale review artifacts are excluded from the current council set."}</span>
          {designIsCurrent && (
            <button className="secondary-button" onClick={onRunReview} type="button">
              Select reviewers
            </button>
          )}
        </div>
      ) : (
        <div className="review-stack">
          {reviews.map((review) => {
            const control = review.control as ReviewControl | undefined;
            const target = targetFor(review);
            const isStale = Boolean(review.metadata.stale) || target !== currentDesignId;
            const expanded = activeId === review.id;
            const conversation = conversationForTarget(review.id, artifacts, links);
            return (
              <article className={`review-file${expanded ? " is-open" : ""}`} key={review.id}>
                <button className="review-file-summary" onClick={() => onActivate(expanded ? "" : review.id)} type="button">
                  <span className="review-avatar">{review.author.displayName.slice(0, 2).toUpperCase()}</span>
                  <span>
                    <strong>{review.author.displayName}</strong>
                    <small>{String(review.metadata.reviewerMandate ?? "Independent reviewer")}</small>
                  </span>
                  <span className="review-chevron">{expanded ? "−" : "+"}</span>
                </button>
                <div className="review-signals">
                  <StatusMark value={control?.recommendation ?? "pending"} />
                  <span className={`stale-tag${isStale ? " is-stale" : ""}`}>{isStale ? "Stale" : "Current"}</span>
                  <span title={target}>targets {target ? shortId(target) : "unknown"}</span>
                </div>
                {expanded && (
                  <div className="review-body">
                    {control?.hasBlockingConcerns && (
                      <div className="blocking-note">
                        <strong>Blocking concern</strong>
                        {control.blockingConcernSummaries[0] ?? "See the full review for detail."}
                      </div>
                    )}
                    <MarkdownArticle source={review.body} compact />
                    <footer>
                      <button onClick={() => onReference(review)} type="button">Reference in note</button>
                    </footer>
                    <ConversationThread
                      title={`Talk with ${review.author.displayName}`}
                      description="The original reviewer answers against this exact review and design version. This attributed exchange is included in the next synthesis."
                      artifacts={conversation}
                      isSubmitting={isSubmitting}
                      onSubmit={(question) => onQuestion(review, question)}
                      compact
                    />
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </aside>
  );
}

function RunInspector({
  open,
  runs,
  selected,
  onClose,
  onSelect,
  onCancel,
  onRetry,
  retryingCallIds,
  onAbort,
  abortingCallIds,
  onOpenContext,
}: {
  open: boolean;
  runs: Run[];
  selected: RunDetails | undefined;
  onClose: () => void;
  onSelect: (run: Run) => void;
  onCancel: (run: Run) => void;
  onRetry: (run: Run, modelCallId: string) => void;
  retryingCallIds: ReadonlySet<string>;
  onAbort: (run: Run, modelCallId: string) => void;
  abortingCallIds: ReadonlySet<string>;
  onOpenContext: (context: ContextSnapshot) => void;
}) {
  if (!open) return null;
  const totalInput = selected?.modelCalls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0) ?? 0;
  const totalOutput = selected?.modelCalls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0) ?? 0;
  const totalCost = selected?.modelCalls.reduce((sum, call) => sum + (call.estimatedCost ?? 0), 0) ?? 0;

  return (
    <div className="inspector-scrim" onMouseDown={onClose} role="presentation">
      <aside className="run-inspector" onMouseDown={(event) => event.stopPropagation()}>
        <header className="inspector-header">
          <div>
            <p className="eyebrow">Execution provenance</p>
            <h2>Run ledger</h2>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close diagnostics">×</button>
        </header>
        <div className="inspector-layout">
          <nav className="run-list" aria-label="Session runs">
            {runs.length === 0 ? (
              <div className="quiet-empty">No model work has been commissioned.</div>
            ) : (
              runs.map((run) => (
                <button className={selected?.run.id === run.id ? "is-selected" : ""} key={run.id} onClick={() => onSelect(run)} type="button">
                  <span className="run-icon">{run.kind === "review-batch" ? "≋" : run.kind === "design" ? "✎" : "◇"}</span>
                  <span>
                    <strong>{titleCase(run.kind)}</strong>
                    <small>{displayDate(run.startedAt ?? run.createdAt)}</small>
                  </span>
                  <StatusMark value={run.status} />
                </button>
              ))
            )}
          </nav>
          <section className="run-detail">
            {!selected ? (
              <EmptyState eyebrow="Audit view" title="Select a run" body="Inspect the exact provider calls and context supplied to each model." />
            ) : (
              <>
                <header className="run-detail-heading">
                  <div>
                    <p className="eyebrow">Run {shortId(selected.run.id)}</p>
                    <h3>{titleCase(selected.run.kind)}</h3>
                  </div>
                  <StatusMark value={selected.run.status} />
                </header>
                {selected.run.error && (
                  <div className="error-callout">
                    <strong>{selected.run.error.code ?? "Run failed"}</strong>
                    <span>{selected.run.error.message}</span>
                  </div>
                )}
                <div className="metric-strip">
                  <div><span>Input</span><strong>{totalInput.toLocaleString()}</strong><small>tokens</small></div>
                  <div><span>Output</span><strong>{totalOutput.toLocaleString()}</strong><small>tokens</small></div>
                  <div><span>Calls</span><strong>{selected.modelCalls.length}</strong><small>models</small></div>
                  <div><span>Est. cost</span><strong>{money(totalCost)}</strong><small>OpenRouter</small></div>
                </div>
                <div className="call-ledger">
                  <header><span>Model call</span><span>Usage</span><span>Latency</span><span>Record</span></header>
                  {selected.modelCalls.map((call) => {
                    const context = selected.contextSnapshots.find((snapshot) => snapshot.id === call.contextSnapshotId || snapshot.modelCallId === call.id);
                    const latestAgentCall = selected.modelCalls
                      .filter((candidate) => candidate.agentConfigId === call.agentConfigId)
                      .sort((a, b) => b.attempt - a.attempt || b.createdAt.localeCompare(a.createdAt))[0];
                    const canRetry =
                      (call.status === "failed" || (call.status === "cancelled" && Boolean(call.retryOfModelCallId))) &&
                      latestAgentCall?.id === call.id &&
                      (selected.run.status === "partially-succeeded" || selected.run.status === "failed") &&
                      (selected.run.kind === "review" || selected.run.kind === "review-batch");
                    const isRetrying = retryingCallIds.has(call.id);
                    const canAbort =
                      Boolean(call.retryOfModelCallId) &&
                      (call.status === "queued" || call.status === "running");
                    const isAborting = abortingCallIds.has(call.id);
                    return (
                      <div className={`call-row${call.status === "failed" ? " call-row-failed" : call.status === "cancelled" ? " call-row-cancelled" : ""}`} key={call.id}>
                        <div>
                          <strong>{call.agentConfigId}</strong>
                          <small>{call.provider} · {call.model}</small>
                          {call.error && <em>{call.error.message}</em>}
                        </div>
                        <div><strong>{((call.inputTokens ?? 0) + (call.outputTokens ?? 0)).toLocaleString()}</strong><small>{money(call.estimatedCost)}</small></div>
                        <div><strong>{elapsed(call.latencyMs)}</strong><small>attempt {call.attempt}{call.retryOfModelCallId ? " · retry" : ""}</small></div>
                        <div>
                          <StatusMark value={call.status} />
                          {context && <button className="context-link" type="button" onClick={() => onOpenContext(context)}>View context →</button>}
                          {canAbort && (
                            <button
                              className="abort-attempt-button"
                              type="button"
                              disabled={isAborting}
                              aria-label={`Abort active retry attempt for ${call.agentConfigId}`}
                              onClick={() => onAbort(selected.run, call.id)}
                            >
                              <span aria-hidden="true">■</span>
                              {isAborting ? "Aborting…" : "Abort attempt"}
                            </button>
                          )}
                          {canRetry && (
                            <button
                              className="retry-call-button"
                              type="button"
                              disabled={isRetrying}
                              aria-label={`Retry reviewer call for ${call.agentConfigId}`}
                              onClick={() => onRetry(selected.run, call.id)}
                            >
                              <span aria-hidden="true">↻</span>
                              {isRetrying ? "Retrying…" : "Retry reviewer"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {(["running", "queued"] as string[]).includes(selected.run.status) && (
                  <button
                    className="danger-button"
                    disabled={abortingCallIds.size > 0}
                    onClick={() => onCancel(selected.run)}
                    type="button"
                  >
                    Cancel active run
                  </button>
                )}
              </>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}

export default function App() {
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>();
  const [view, setView] = useState<SessionView>();
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadingView, setLoadingView] = useState(false);
  const [error, setError] = useState<string>();
  const [toast, setToast] = useState<string>();
  const [dialog, setDialog] = useState<ActionDialog>(null);
  const [surface, setSurface] = useState<MainSurface>("design");
  const [selectedBranchId, setSelectedBranchId] = useState<string>();
  const [selectedDesignId, setSelectedDesignId] = useState<string>();
  const [activeReviewId, setActiveReviewId] = useState<string>();
  const [feedbackBody, setFeedbackBody] = useState("");
  const [feedbackRefs, setFeedbackRefs] = useState<string[]>([]);
  const [feedbackIntent, setFeedbackIntent] = useState("general-discussion");
  const [authoritative, setAuthoritative] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [runDetails, setRunDetails] = useState<RunDetails>();
  const [contextSnapshot, setContextSnapshot] = useState<ContextSnapshot>();
  const [retryingCallIds, setRetryingCallIds] = useState<Set<string>>(() => new Set());
  const [abortingCallIds, setAbortingCallIds] = useState<Set<string>>(() => new Set());
  const inspectedRunId = runDetails?.run.id;
  const inspectedRunIsActive = Boolean(
    runDetails &&
    (
      runDetails.run.status === "running" ||
      runDetails.run.status === "queued" ||
      runDetails.modelCalls.some((call) => call.status === "running" || call.status === "queued")
    ),
  );

  const notify = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(undefined), 3500);
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const next = await councilApi.listSessions();
      setSessions(next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setError(undefined);
      setSelectedSessionId((current) => current ?? next[0]?.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load design sessions.");
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  const loadView = useCallback(async (sessionId: string, quiet = false) => {
    if (!quiet) setLoadingView(true);
    try {
      const next = await councilApi.getSession(sessionId);
      setView(next);
      setError(undefined);
      setSelectedBranchId((current) => current && next.branches.some((branch) => branch.id === current) ? current : next.projection.activeDesignBranchId ?? next.branches[0]?.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open this dossier.");
    } finally {
      if (!quiet) setLoadingView(false);
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (!selectedSessionId) {
      setView(undefined);
      return;
    }
    setSelectedDesignId(undefined);
    setActiveReviewId(undefined);
    setFeedbackRefs([]);
    void loadView(selectedSessionId);
  }, [selectedSessionId, loadView]);

  useEffect(() => {
    if (!view || !view.runs.some((run) => run.status === "running" || run.status === "queued")) return;
    const interval = window.setInterval(() => {
      void loadView(view.session.id, true);
      void loadSessions();
    }, 3500);
    return () => window.clearInterval(interval);
  }, [view, loadSessions, loadView]);

  useEffect(() => {
    if (!inspectedRunId || !inspectedRunIsActive) return;

    const runId = inspectedRunId;
    const interval = window.setInterval(() => {
      void councilApi.getRun(runId).then((next) => {
        setRunDetails((current) => current?.run.id === runId ? next : current);
      }).catch((cause: unknown) => {
        notify(cause instanceof Error ? cause.message : "Could not refresh the retry status.");
      });
    }, 1800);
    return () => window.clearInterval(interval);
  }, [inspectedRunId, inspectedRunIsActive, notify]);

  const artifacts = view?.artifacts ?? [];
  const artifactById = useMemo(() => new Map(artifacts.map((artifact) => [artifact.id, artifact])), [artifacts]);
  const activeBranch = view?.branches.find((branch) => branch.id === selectedBranchId) ?? view?.branches[0];
  const branchDesigns = useMemo(
    () => artifacts
      .filter((artifact) => artifact.kind === "design" && (!activeBranch || artifact.designBranchId === activeBranch.id))
      .sort((a, b) => b.round - a.round || b.createdAt.localeCompare(a.createdAt)),
    [artifacts, activeBranch],
  );
  const selectedDesign = artifactById.get(selectedDesignId ?? "") ??
    artifactById.get(activeBranch?.currentDesignArtifactId ?? "") ??
    artifactById.get(view?.projection.currentDesignArtifactId ?? "") ??
    branchDesigns[0];
  const selectedDesignIsBranchCurrent = Boolean(
    selectedDesign &&
    activeBranch?.currentDesignArtifactId &&
    selectedDesign.id === activeBranch.currentDesignArtifactId,
  );
  const brief = artifactById.get(view?.projection.currentBriefArtifactId ?? "") ?? artifacts.findLast?.((artifact) => artifact.kind === "brief-revision") ?? artifacts.find((artifact) => artifact.kind === "initial-brief");
  const designConversation = useMemo(
    () => selectedDesign && view
      ? conversationForTarget(selectedDesign.id, artifacts, view.links)
      : [],
    [artifacts, selectedDesign, view],
  );

  const reviews = useMemo(() => {
    if (!selectedDesign || !view || !selectedDesignIsBranchCurrent) return [];
    const linkedReviewIds = new Set(view.links.filter((link) => link.kind === "reviews" && link.targetArtifactId === selectedDesign.id).map((link) => link.sourceArtifactId));
    return artifacts
      .filter(
        (artifact) =>
          artifact.kind === "review" &&
          artifact.metadata.stale !== true &&
          artifact.metadata.basedOnStaleContext !== true &&
          (!artifact.designBranchId || artifact.designBranchId === activeBranch?.id) &&
          (linkedReviewIds.has(artifact.id) || artifact.metadata.targetDesignArtifactId === selectedDesign.id),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)) as Artifact<ReviewControl>[];
  }, [activeBranch?.id, artifacts, selectedDesign, selectedDesignIsBranchCurrent, view]);

  const humanMessages = artifacts.filter((artifact) => artifact.kind === "human-message").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const reviewerConfigs = useMemo(() => {
    const configured = view?.agents?.filter((agent) => agent.role === "reviewer") ?? [];
    if (configured.length) return configured;
    const ids = view?.session.settings.defaultReviewerAgentIds ?? [];
    if (!ids.length) return DEFAULT_REVIEWERS;
    return ids.map((id) => DEFAULT_REVIEWERS.find((reviewer) => reviewer.id === id) ?? {
      id,
      name: titleCase(id.replace(/^reviewer-/, "")),
      role: "reviewer" as const,
      mandate: "Configured independent review",
      model: { provider: "openrouter", model: "configured model" },
    });
  }, [view]);
  const displayRuns = useMemo(
    () => [...(view?.runs ?? [])].sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt)),
    [view],
  );
  const reviewIds = useMemo(() => reviews.map((review) => review.id), [reviews]);
  const reviewerConversationIds = useMemo(
    () => view
      ? reviews.flatMap((review) =>
          conversationForTarget(review.id, artifacts, view.links).map((artifact) => artifact.id),
        )
      : [],
    [artifacts, reviews, view],
  );
  const summaryState = useMemo(() => {
    if (!selectedDesign || !view || !selectedDesignIsBranchCurrent || reviewIds.length === 0) {
      return { current: undefined, hasStale: false } as const;
    }
    const candidates = artifacts
      .filter((artifact) => artifact.kind === "review-summary")
      .filter((artifact) => view.links.some(
        (link) =>
          link.sourceArtifactId === artifact.id &&
          String(link.kind) === "synthesizes" &&
          link.targetArtifactId === selectedDesign.id,
      ))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const current = candidates.find((summary) => {
      if (summary.metadata.basedOnStaleContext === true || summary.metadata.stale === true) return false;
      const summarizedReviewIds = view.links
        .filter((link) => link.sourceArtifactId === summary.id && link.kind === "summarizes")
        .map((link) => link.targetArtifactId);
      const frozenConversationIds = Array.isArray(
        summary.metadata.includedReviewerConversationArtifactIds,
      )
        ? summary.metadata.includedReviewerConversationArtifactIds.filter(
            (id): id is string => typeof id === "string",
          )
        : [];
      return (
        sameIds(summarizedReviewIds, reviewIds) &&
        sameIds(frozenConversationIds, reviewerConversationIds)
      );
    });
    return { current, hasStale: !current && candidates.length > 0 } as const;
  }, [artifacts, reviewIds, reviewerConversationIds, selectedDesign, selectedDesignIsBranchCurrent, view]);
  const summaryRunActive = Boolean(selectedDesignIsBranchCurrent && selectedDesign && displayRuns.some((run) => {
    if (run.kind !== "review-summary" || (run.status !== "queued" && run.status !== "running")) return false;
    const action = runActionMetadata(run);
    return action?.type === "summarize-reviews" && action.designArtifactId === selectedDesign.id;
  }));
  const selectedDesignReviewsActive = Boolean(selectedDesignIsBranchCurrent && selectedDesign && displayRuns.some((run) => {
    if (
      (run.kind !== "review" && run.kind !== "review-batch") ||
      (run.status !== "queued" && run.status !== "running")
    ) return false;
    const action = runActionMetadata(run);
    return action?.designArtifactId === selectedDesign.id || run.inputArtifactIds.includes(selectedDesign.id);
  }));

  const refresh = useCallback(async () => {
    if (!selectedSessionId) return;
    await Promise.all([loadView(selectedSessionId, true), loadSessions()]);
  }, [loadSessions, loadView, selectedSessionId]);

  const runAction = async (action: StartRunAction, successMessage: string) => {
    if (!view) return;
    setIsSubmitting(true);
    try {
      await councilApi.startRun({
        sessionId: view.session.id,
        expectedSessionVersion: view.session.version,
        action,
      });
      setDialog(null);
      notify(successMessage);
      await refresh();
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "The action could not be started.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const addReference = (artifact: Artifact) => {
    setFeedbackRefs((current) => current.includes(artifact.id) ? current : [...current, artifact.id]);
    notify(`${artifactLabel(artifact)} added to your note.`);
  };

  const submitFeedback = async (event: FormEvent) => {
    event.preventDefault();
    if (!view || !feedbackBody.trim()) return;
    setIsSubmitting(true);
    try {
      await councilApi.addHumanMessage(view.session.id, {
        body: feedbackBody.trim(),
        referencedArtifactIds: feedbackRefs,
        authoritative,
        intent: feedbackIntent,
        expectedSessionVersion: view.session.version,
      });
      setFeedbackBody("");
      setFeedbackRefs([]);
      setAuthoritative(false);
      notify("Your note is now part of the immutable record.");
      await refresh();
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "Your note could not be filed.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const openRun = async (run: Run) => {
    try {
      setRunDetails(await councilApi.getRun(run.id));
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "Could not load run details.");
    }
  };

  const cancelRun = async (run: Run) => {
    try {
      await councilApi.cancelRun(run.id);
      notify("Cancellation requested.");
      await refresh();
      setRunDetails(await councilApi.getRun(run.id));
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "Could not cancel the run.");
    }
  };

  const retryModelCall = async (run: Run, modelCallId: string) => {
    if (retryingCallIds.has(modelCallId)) return;
    setRetryingCallIds((current) => new Set(current).add(modelCallId));
    try {
      await councilApi.retryModelCall(run.id, modelCallId);
      notify("Reviewer retry commissioned with the original frozen context.");
      const next = await councilApi.getRun(run.id);
      setRunDetails(next);
      await refresh();
      setRetryingCallIds((current) => {
        const remaining = new Set(current);
        remaining.delete(modelCallId);
        return remaining;
      });
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "The reviewer call could not be retried.");
      setRetryingCallIds((current) => {
        const next = new Set(current);
        next.delete(modelCallId);
        return next;
      });
    }
  };

  const abortModelCall = async (run: Run, modelCallId: string) => {
    if (abortingCallIds.has(modelCallId)) return;
    setAbortingCallIds((current) => new Set(current).add(modelCallId));
    try {
      await councilApi.abortModelCall(run.id, modelCallId);
      notify("Reviewer retry attempt aborted. Its history remains in the ledger.");
      const next = await councilApi.getRun(run.id);
      setRunDetails(next);
      await refresh();
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "The reviewer retry attempt could not be aborted.");
    } finally {
      setAbortingCallIds((current) => {
        const remaining = new Set(current);
        remaining.delete(modelCallId);
        return remaining;
      });
    }
  };

  if (loadingSessions) return <LoadingLedger />;

  return (
    <div className="app-shell">
      <header className="masthead">
        <button className="wordmark" type="button" onClick={() => setSelectedSessionId(undefined)}>
          <span className="wordmark-seal">C</span>
          <span><strong>Council</strong><small>design ledger</small></span>
        </button>
        <div className="masthead-rule"><span>Working dossier</span></div>
        <div className="masthead-actions">
          {view && <StatusMark value={view.projection.phase} />}
          <button className="diagnostics-button" type="button" onClick={() => {
            setDiagnosticsOpen(true);
            const latest = displayRuns[0];
            if (latest) void openRun(latest);
          }}>
            <span>⌁</span> Run ledger
            {(view?.runs.filter((run) => run.status === "running").length ?? 0) > 0 && <i />}
          </button>
          <button className="primary-button compact" type="button" onClick={() => setDialog("new-session")}>New dossier</button>
        </div>
      </header>

      {error && (
        <div className="global-error" role="alert">
          <span>{error}</span>
          <button onClick={() => void loadSessions()} type="button">Try again</button>
        </div>
      )}

      <main className="workspace">
        <SessionRail sessions={sessions} selectedId={selectedSessionId} onSelect={setSelectedSessionId} onCreate={() => setDialog("new-session")} />

        {!selectedSessionId ? (
          <section className="welcome-canvas">
            <div className="welcome-copy">
              <p className="eyebrow">Multi-model design council</p>
              <h1>Good designs survive<br /><em>cross-examination.</em></h1>
              <p>Freeze each proposal, invite independent critique, preserve every correction, and know exactly what every model saw.</p>
              <button className="primary-button" type="button" onClick={() => setDialog("new-session")}>Open a working dossier <span>→</span></button>
            </div>
            <div className="welcome-proof" aria-hidden="true">
              <span className="proof-number">01</span>
              <div className="proof-sheet sheet-one"><i>SOURCE</i><strong>Brief or design V1</strong></div>
              <div className="proof-sheet sheet-two"><i>DIALOGUE</i><strong>Question the proposal</strong></div>
              <div className="proof-sheet sheet-three"><i>REVIEW</i><strong>Expose the weak joints</strong></div>
              <span className="proof-caption">immutable record · independent review · human authority</span>
            </div>
          </section>
        ) : loadingView || !view ? (
          <section className="document-canvas"><LoadingLedger /></section>
        ) : (
          <>
            <section className="document-canvas">
              <div className="dossier-heading">
                <div>
                  <p className="eyebrow">Session {shortId(view.session.id)} · updated {displayDate(view.session.updatedAt)}</p>
                  <h1>{view.session.title}</h1>
                </div>
                <div className="dossier-status">
                  <span>Mode <strong>{titleCase(view.session.settings.orchestrationMode)}</strong></span>
                  <span>Record <strong>v{view.session.version}</strong></span>
                  <StatusMark value={view.session.status} />
                </div>
              </div>

              <BranchTabs branches={view.branches} currentId={activeBranch?.id} onSelect={(id) => {
                setSelectedBranchId(id);
                setSelectedDesignId(undefined);
                setActiveReviewId(undefined);
                setSurface("design");
              }} />

              <div className="document-toolbar">
                <div className="surface-tabs" role="tablist">
                  <button className={surface === "design" ? "is-active" : ""} onClick={() => setSurface("design")} type="button">Design</button>
                  <button className={surface === "brief" ? "is-active" : ""} onClick={() => setSurface("brief")} type="button">Brief</button>
                  <button className={surface === "activity" ? "is-active" : ""} onClick={() => setSurface("activity")} type="button">Human record <span>{humanMessages.length}</span></button>
                </div>
                {surface === "design" && branchDesigns.length > 0 && (
                  <label className="version-picker">
                    <span>Frozen version</span>
                    <select value={selectedDesign?.id ?? ""} onChange={(event) => {
                      setSelectedDesignId(event.target.value);
                      setActiveReviewId(undefined);
                    }}>
                      {branchDesigns.map((design, index) => (
                        <option key={design.id} value={design.id}>V{branchDesigns.length - index} · round {design.round} · {displayDate(design.createdAt)}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div className="paper-stage">
                {surface === "design" && (
                  selectedDesign ? (
                    <>
                      <div className="paper-meta">
                        <span>Design artifact · {shortId(selectedDesign.id)}</span>
                        <span>{selectedDesign.author.displayName}</span>
                        <span>{displayDate(selectedDesign.createdAt)}</span>
                        {selectedDesign.id !== view.projection.currentDesignArtifactId && <span className="superseded-stamp">Prior version</span>}
                        {view.session.acceptedDesignArtifactId === selectedDesign.id && <span className="accepted-stamp">Accepted</span>}
                      </div>
                      <MarkdownArticle source={selectedDesign.body} />
                      <div className="paper-footer">
                        <span>sha · {selectedDesign.contentHash.slice(0, 12)}</span>
                        <button type="button" onClick={() => addReference(selectedDesign)}>Reference this version</button>
                      </div>
                      <ConversationThread
                        title="Ask the design agent"
                        description="Questions stay anchored to this exact frozen version. The agent explains the record without silently changing it."
                        artifacts={designConversation}
                        isSubmitting={isSubmitting}
                        onSubmit={(question) => void runAction(
                          { type: "ask-designer", designArtifactId: selectedDesign.id, question },
                          "Question sent to the design agent.",
                        )}
                      />
                    </>
                  ) : (
                    <EmptyState
                      eyebrow="Unwritten"
                      title="The brief is ready. The design is not."
                      body="Commission the designated model to produce the first complete proposal for this branch."
                      action={<button className="primary-button" type="button" onClick={() => brief && void runAction({ type: "produce-design", instruction: "Produce the initial implementation design.", ...(activeBranch ? { branchId: activeBranch.id } : {}) }, "Initial design commissioned.")}>Produce initial design →</button>}
                    />
                  )
                )}
                {surface === "brief" && (
                  brief ? (
                    <>
                      <div className="paper-meta"><span>{titleCase(brief.kind)} · {shortId(brief.id)}</span><span>Human authority</span><span>{displayDate(brief.createdAt)}</span></div>
                      <MarkdownArticle source={brief.body} />
                      <div className="paper-footer"><span>sha · {brief.contentHash.slice(0, 12)}</span><button type="button" onClick={() => addReference(brief)}>Reference brief</button></div>
                    </>
                  ) : <EmptyState eyebrow="Source record" title="This dossier began with a design" body="No separate brief was supplied. Reviewers use the frozen design and later authoritative human notes as their source material." />
                )}
                {surface === "activity" && (
                  <div className="human-record">
                    <header><p className="eyebrow">Authority trail</p><h2>Human interventions</h2><span>Preserved verbatim</span></header>
                    {humanMessages.length === 0 ? <div className="quiet-empty">No corrections or questions have been filed.</div> : humanMessages.map((message) => (
                      <article key={message.id}>
                        <div><span className="human-monogram">H</span><strong>{message.author.displayName}</strong><small>{displayDate(message.createdAt)} · {titleCase(String(message.metadata.intent ?? "message"))}</small></div>
                        <MarkdownArticle source={message.body} compact />
                        <footer><span>{message.metadata.authoritative ? "Authoritative correction" : "Human note"}</span><button type="button" onClick={() => addReference(message)}>Reference</button></footer>
                      </article>
                    ))}
                  </div>
                )}
              </div>

              <div className="action-dock">
                <div className="dock-label"><span>Next move</span><small>Human-controlled</small></div>
                <button type="button" onClick={() => setDialog("review")} disabled={!selectedDesign}><span>01</span><strong>Convene review</strong><small>Independent models</small></button>
                <button type="button" onClick={() => setDialog("revise")} disabled={!selectedDesign}><span>02</span><strong>Request revision</strong><small>Complete replacement</small></button>
                <button type="button" onClick={() => setDialog("alternative")} disabled={!brief}><span>03</span><strong>Seek alternative</strong><small>New branch</small></button>
                <button className="accept-action" type="button" onClick={() => setDialog("accept")} disabled={!selectedDesign || view.session.acceptedDesignArtifactId === selectedDesign.id}><span>04</span><strong>Accept design</strong><small>Explicit decision</small></button>
              </div>

              <form className="feedback-composer" onSubmit={submitFeedback}>
                <div className="composer-title">
                  <span className="human-monogram">H</span>
                  <div><strong>Add to the record</strong><small>Ask, correct, extend, or redirect in prose.</small></div>
                </div>
                {feedbackRefs.length > 0 && (
                  <div className="reference-chips">
                    {feedbackRefs.map((id) => (
                      <button key={id} type="button" onClick={() => setFeedbackRefs((current) => current.filter((ref) => ref !== id))} title="Remove reference">
                        <span>↗</span>{artifactLabel(artifactById.get(id))}<i>×</i>
                      </button>
                    ))}
                  </div>
                )}
                <textarea value={feedbackBody} onChange={(event) => setFeedbackBody(event.target.value)} placeholder="The design assumes…, but the requirement is…" rows={3} />
                <footer>
                  <div className="composer-controls">
                    <label><span>Intent</span><select value={feedbackIntent} onChange={(event) => setFeedbackIntent(event.target.value)}><option value="general-discussion">Let council infer</option><option value="correct-assumption">Correct assumption</option><option value="extend-brief">Extend brief</option><option value="request-explanation">Ask for explanation</option><option value="request-revision">Request revision</option><option value="request-review">Request review</option></select></label>
                    <label className="check-label"><input type="checkbox" checked={authoritative} onChange={(event) => setAuthoritative(event.target.checked)} /><span>Authoritative correction</span></label>
                  </div>
                  <button className="primary-button" type="submit" disabled={isSubmitting || !feedbackBody.trim()}>File note <span>→</span></button>
                </footer>
              </form>
            </section>

            <ReviewPanel
              reviews={reviews}
              selectedDesign={selectedDesign}
              currentDesignId={activeBranch?.currentDesignArtifactId}
              artifacts={artifacts}
              links={view.links}
              summary={summaryState.current}
              hasStaleSummary={summaryState.hasStale}
              synthesisInProgress={summaryRunActive}
              reviewsStillArriving={selectedDesignReviewsActive}
              synthesisSubmitting={isSubmitting}
              designAccepted={view.session.acceptedDesignArtifactId === selectedDesign?.id}
              designIsCurrent={selectedDesignIsBranchCurrent}
              activeId={activeReviewId}
              isSubmitting={isSubmitting}
              onActivate={setActiveReviewId}
              onReference={addReference}
              onQuestion={(review, question) => void runAction(
                { type: "ask-reviewer", reviewArtifactId: review.id, question },
                `Follow-up sent to ${review.author.displayName}.`,
              )}
              onRunReview={() => setDialog("review")}
              onSynthesize={() => {
                if (!selectedDesign || !selectedDesignIsBranchCurrent || reviews.length === 0 || summaryRunActive || selectedDesignReviewsActive) return;
                void runAction(
                  { type: "summarize-reviews", designArtifactId: selectedDesign.id, reviewArtifactIds: reviewIds },
                  `Synthesis commissioned for ${reviews.length} review${reviews.length === 1 ? "" : "s"}.`,
                );
              }}
              onRevise={() => setDialog("revise")}
              onAccept={() => setDialog("accept")}
            />
          </>
        )}
      </main>

      {dialog === "new-session" && <NewSessionModal isSubmitting={isSubmitting} onClose={() => setDialog(null)} onSubmit={async (input) => {
        setIsSubmitting(true);
        try {
          const session = await councilApi.createSession(input);
          await loadSessions();
          setSelectedSessionId(session.id);
          setDialog(null);
          notify(
            input.startingPoint.kind === "brief"
              ? "Dossier opened. The initial brief is on record."
              : "Dossier opened. Design V1 is ready for review.",
          );
        } catch (cause) {
          notify(cause instanceof Error ? cause.message : "Could not create the session.");
        } finally {
          setIsSubmitting(false);
        }
      }} />}

      {dialog === "review" && selectedDesign && <ReviewModal reviewers={reviewerConfigs} isSubmitting={isSubmitting} onClose={() => setDialog(null)} onSubmit={(reviewerAgentIds) => runAction({ type: "review-design", designArtifactId: selectedDesign.id, reviewerAgentIds }, `Review commissioned from ${reviewerAgentIds.length} reviewer${reviewerAgentIds.length === 1 ? "" : "s"}.`)} />}

      {dialog === "revise" && selectedDesign && <TextActionModal eyebrow="Accountable revision" title="Request a complete replacement" label="Revision instruction" placeholder="Resolve the concurrency concern while preserving the prose-first artifact boundary…" submitLabel="Commission revision" isSubmitting={isSubmitting} onClose={() => setDialog(null)} onSubmit={(instruction) => runAction({
        type: "revise-design",
        designArtifactId: selectedDesign.id,
        instruction,
        ...(summaryState.current
          ? { includeReviewSummaryArtifactId: summaryState.current.id }
          : { includeReviewArtifactIds: reviews.map((review) => review.id) }),
        includeHumanArtifactIds: humanMessages.map((message) => message.id),
      }, "Revision commissioned.")} note={summaryState.current
        ? `The current council synthesis and its ${reviews.length} source review${reviews.length === 1 ? "" : "s"} will be included with ${humanMessages.length} human note${humanMessages.length === 1 ? "" : "s"}.`
        : `${reviews.length} review${reviews.length === 1 ? "" : "s"} and ${humanMessages.length} human note${humanMessages.length === 1 ? "" : "s"} will be included in context.`} />}

      {dialog === "alternative" && brief && <AlternativeModal isSubmitting={isSubmitting} onClose={() => setDialog(null)} onSubmit={(name, instruction) => runAction({ type: "produce-alternative", fromBriefArtifactId: brief.id, name, instruction }, `Alternative “${name}” commissioned.`)} />}

      {dialog === "accept" && selectedDesign && view && <AcceptModal design={selectedDesign} blockerCount={reviews.filter((review) => review.control?.hasBlockingConcerns).length} isSubmitting={isSubmitting} onClose={() => setDialog(null)} onSubmit={async (note) => {
        setIsSubmitting(true);
        try {
          await councilApi.acceptDesign(view.session.id, selectedDesign.id, note, view.session.version);
          setDialog(null);
          notify("Design accepted by explicit human decision.");
          await refresh();
        } catch (cause) {
          notify(cause instanceof Error ? cause.message : "The design could not be accepted.");
        } finally {
          setIsSubmitting(false);
        }
      }} />}

      <RunInspector
        open={diagnosticsOpen}
        runs={displayRuns}
        selected={runDetails}
        onClose={() => setDiagnosticsOpen(false)}
        onSelect={(run) => void openRun(run)}
        onCancel={(run) => void cancelRun(run)}
        onRetry={(run, modelCallId) => void retryModelCall(run, modelCallId)}
        retryingCallIds={retryingCallIds}
        onAbort={(run, modelCallId) => void abortModelCall(run, modelCallId)}
        abortingCallIds={abortingCallIds}
        onOpenContext={setContextSnapshot}
      />

      {contextSnapshot && <ContextModal snapshot={contextSnapshot} artifacts={artifactById} onClose={() => setContextSnapshot(undefined)} />}
      {toast && <div className="toast" role="status"><span>✓</span>{toast}</div>}
    </div>
  );
}

function NewSessionModal({ onClose, onSubmit, isSubmitting }: { onClose: () => void; onSubmit: (input: { title: string; startingPoint: { kind: "brief" | "design"; body: string }; orchestrationMode: "manual" }) => void; isSubmitting: boolean }) {
  const [title, setTitle] = useState("");
  const [startingKind, setStartingKind] = useState<"brief" | "design">("brief");
  const [body, setBody] = useState("");
  const isDesign = startingKind === "design";
  return (
    <Modal title="Open a working dossier" eyebrow="New design session" onClose={onClose} wide>
      <form className="modal-form two-column-form" onSubmit={(event) => { event.preventDefault(); onSubmit({ title: title.trim(), startingPoint: { kind: startingKind, body: body.trim() }, orchestrationMode: "manual" }); }}>
        <div className="form-intro">
          <span className="folio-number">01</span>
          <h3>{isDesign ? "Bring the first proposal straight to the room." : "State the problem before convening the room."}</h3>
          <p>{isDesign ? "Your design becomes frozen V1, ready for questions and independent review." : "The brief becomes an immutable source artifact. Amendments can follow; the original words remain."}</p>
          <dl><div><dt>Provider</dt><dd>OpenRouter</dd></div><div><dt>Mode</dt><dd>Manual council</dd></div><div><dt>Artifacts</dt><dd>Markdown · immutable</dd></div></dl>
        </div>
        <div className="form-fields">
          <div className="starting-point-picker" role="group" aria-label="Starting point">
            <button className={!isDesign ? "is-selected" : ""} type="button" aria-pressed={!isDesign} onClick={() => setStartingKind("brief")}><span>01</span><strong>Start with a brief</strong><small>Commission the first design</small></button>
            <button className={isDesign ? "is-selected" : ""} type="button" aria-pressed={isDesign} onClick={() => setStartingKind("design")}><span>02</span><strong>Start with design V1</strong><small>Review an existing proposal</small></button>
          </div>
          <label><span>Dossier title</span><input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Event-sourced document architecture" required /></label>
          <label><span>{isDesign ? "First design version" : "Initial brief"}</span><textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder={isDesign ? "# Proposed architecture\n\nThe system…" : "Design a system that…\n\nThe design must…"} rows={12} required /></label>
          <p className="field-note">{isDesign ? "Paste the complete Markdown proposal. It will be recorded as human-authored design V1." : "Write naturally. Requirements, constraints, examples, and open questions are all useful."}</p>
          <button className="primary-button full" type="submit" disabled={isSubmitting || !title.trim() || !body.trim()}>{isSubmitting ? "Opening dossier…" : isDesign ? "Create with design V1" : "Create from brief"}<span>→</span></button>
        </div>
      </form>
    </Modal>
  );
}

function ReviewModal({ reviewers, onClose, onSubmit, isSubmitting }: { reviewers: AgentConfigSummary[]; onClose: () => void; onSubmit: (ids: string[]) => void; isSubmitting: boolean }) {
  const [selected, setSelected] = useState(() => new Set(reviewers.map((reviewer) => reviewer.id)));
  const toggle = (id: string) => setSelected((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  return (
    <Modal title="Convene an independent review" eyebrow="Frozen artifact review" onClose={onClose} wide>
      <div className="reviewer-select">
        <div className="reviewer-select-heading"><p>Each reviewer receives the same exact design version and available source material. They do not see one another’s work.</p><button className="text-button" type="button" onClick={() => setSelected(new Set(reviewers.map((reviewer) => reviewer.id)))}>Select all</button></div>
        <div className="reviewer-grid">
          {reviewers.map((reviewer, index) => (
            <label className={selected.has(reviewer.id) ? "is-selected" : ""} key={reviewer.id}>
              <input type="checkbox" checked={selected.has(reviewer.id)} onChange={() => toggle(reviewer.id)} />
              <span className="reviewer-number">0{index + 1}</span>
              <strong>{reviewer.name}</strong>
              <p>{reviewer.mandate}</p>
              <small>{reviewer.model.provider} · {reviewer.model.model}{reviewer.reasoningEffort ? ` · ${reviewer.reasoningEffort}` : ""}</small>
              <i aria-hidden="true">{selected.has(reviewer.id) ? "✓" : "+"}</i>
            </label>
          ))}
        </div>
        <footer className="modal-actions"><span>{selected.size} model call{selected.size === 1 ? "" : "s"} · parallel where available</span><button className="primary-button" type="button" disabled={!selected.size || isSubmitting} onClick={() => onSubmit([...selected])}>{isSubmitting ? "Convening…" : "Run selected reviewers"}<span>→</span></button></footer>
      </div>
    </Modal>
  );
}

function TextActionModal({ title, eyebrow, label, placeholder, note, submitLabel, onClose, onSubmit, isSubmitting }: { title: string; eyebrow: string; label: string; placeholder: string; note: string; submitLabel: string; onClose: () => void; onSubmit: (value: string) => void; isSubmitting: boolean }) {
  const [value, setValue] = useState("");
  return (
    <Modal title={title} eyebrow={eyebrow} onClose={onClose}>
      <form className="modal-form" onSubmit={(event) => { event.preventDefault(); onSubmit(value.trim()); }}>
        <label><span>{label}</span><textarea autoFocus value={value} onChange={(event) => setValue(event.target.value)} placeholder={placeholder} rows={7} required /></label>
        <p className="context-note"><span>↗</span>{note}</p>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={onClose}>Keep reading</button><button className="primary-button" type="submit" disabled={isSubmitting || !value.trim()}>{isSubmitting ? "Commissioning…" : submitLabel}<span>→</span></button></div>
      </form>
    </Modal>
  );
}

function AlternativeModal({ onClose, onSubmit, isSubmitting }: { onClose: () => void; onSubmit: (name: string, instruction: string) => void; isSubmitting: boolean }) {
  const [name, setName] = useState("");
  const [instruction, setInstruction] = useState("");
  return (
    <Modal title="Seek a distinct alternative" eyebrow="Branch the design space" onClose={onClose}>
      <form className="modal-form" onSubmit={(event) => { event.preventDefault(); onSubmit(name.trim(), instruction.trim()); }}>
        <div className="independence-note"><span>∥</span><div><strong>Independence preserved</strong><p>The designer receives the current brief, not the active design, unless your instruction asks for a direct variation.</p></div></div>
        <label><span>Branch name</span><input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Snapshot-oriented alternative" required /></label>
        <label><span>Design instruction</span><textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="Produce an alternative that minimizes event-sourcing machinery…" rows={6} required /></label>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={isSubmitting || !name.trim() || !instruction.trim()}>{isSubmitting ? "Branching…" : "Create branch & design"}<span>→</span></button></div>
      </form>
    </Modal>
  );
}

function AcceptModal({ design, blockerCount, onClose, onSubmit, isSubmitting }: { design: Artifact; blockerCount: number; onClose: () => void; onSubmit: (note: string) => void; isSubmitting: boolean }) {
  const [note, setNote] = useState("Accepted for implementation.");
  return (
    <Modal title="Record a human decision" eyebrow="Explicit acceptance" onClose={onClose}>
      <form className="modal-form" onSubmit={(event) => { event.preventDefault(); onSubmit(note.trim()); }}>
        <div className="accept-proof"><span>A</span><div><strong>{artifactLabel(design)} · {shortId(design.id)}</strong><p>This exact immutable artifact will become the accepted design.</p></div></div>
        {blockerCount > 0 && <div className="warning-callout"><strong>{blockerCount} unresolved blocking review{blockerCount === 1 ? "" : "s"}</strong><span>Model approval is advisory. You may accept anyway; the dissent remains on record.</span></div>}
        <label><span>Decision note</span><textarea value={note} onChange={(event) => setNote(event.target.value)} rows={4} /></label>
        <label className="confirm-label"><input type="checkbox" required /><span>I am explicitly accepting this design version.</span></label>
        <div className="modal-actions"><button className="secondary-button" type="button" onClick={onClose}>Not yet</button><button className="primary-button accept" type="submit" disabled={isSubmitting}>{isSubmitting ? "Recording…" : "Accept this design"}<span>✓</span></button></div>
      </form>
    </Modal>
  );
}

function ContextModal({ snapshot, artifacts, onClose }: { snapshot: ContextSnapshot; artifacts: Map<string, Artifact>; onClose: () => void }) {
  return (
    <Modal title="Exact model context" eyebrow={`Snapshot ${shortId(snapshot.id)} · immutable`} onClose={onClose} wide>
      <div className="context-view">
        <header>
          <div><span>Purpose</span><strong>{titleCase(snapshot.purpose ?? "model call")}</strong></div>
          <div><span>Estimated input</span><strong>{snapshot.estimatedInputTokens?.toLocaleString() ?? "—"} tokens</strong></div>
          <div><span>Content hash</span><strong>{snapshot.contentHash.slice(0, 14)}</strong></div>
          <div><span>Created</span><strong>{displayDate(snapshot.createdAt)}</strong></div>
        </header>
        <section className="source-register">
          <p className="eyebrow">Source artifacts · {snapshot.sourceArtifactIds.length}</p>
          <div>{snapshot.sourceArtifactIds.map((id) => <span key={id}>{artifactLabel(artifacts.get(id))} <i>{shortId(id)}</i></span>)}</div>
        </section>
        <details className="prompt-disclosure"><summary>System prompt <span>{snapshot.systemPrompt.length.toLocaleString()} characters</span></summary><pre>{snapshot.systemPrompt}</pre></details>
        <div className="message-register">
          {snapshot.messages.map((message, index) => (
            <article key={index} className={`message-${message.role}`}>
              <header><span>{message.role}</span><small>message {index + 1}</small></header>
              <pre>{message.content}</pre>
            </article>
          ))}
        </div>
        {(snapshot.omittedArtifacts?.length ?? 0) > 0 && <div className="omissions"><strong>Recorded omissions</strong>{snapshot.omittedArtifacts?.map((omission) => <p key={omission.artifactId}>{shortId(omission.artifactId)} · {omission.reason}</p>)}</div>}
      </div>
    </Modal>
  );
}
