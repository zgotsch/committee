# Multi-Model Design Council

**Status:** Proposed
**Audience:** Engineering, Product, Applied AI
**Primary implementation language:** TypeScript
**Document purpose:** Define a system in which one or more LLMs collaboratively produce, review, revise, and validate a design through multiple rounds of human interaction.

---

## 1. Summary

The Multi-Model Design Council is a collaborative design environment in which:

1. A human provides either an initial problem statement or a complete first design version.
2. When starting from a brief, a designated designer model produces the first design document.
3. Multiple reviewer models independently critique a frozen version of that design.
4. The human may inspect the design and reviews, hold attributed question-and-answer threads with the designer or a reviewer, correct assumptions, extend requirements, request alternatives, or redirect the work.
5. The designer revises the design in response.
6. Additional targeted or broad review rounds may occur.
7. The process continues until the human accepts a design.

The system is **prose-first**. Designs, reviews, explanations, and human feedback are primarily Markdown documents rather than deeply structured model outputs.

Structure is applied selectively where software needs to:

* Route work.
* Identify artifact relationships.
* Track versions.
* Detect blockers.
* Record explicit decisions.
* Manage workflow state.
* Render useful UI.
* Validate that a model followed a control protocol.

The central architectural distinction is between:

1. **Content:** Rich prose exchanged among humans and models.
2. **Artifacts:** Immutable, versioned records containing that prose.
3. **Control metadata:** Small structured values used by the software to operate the workflow.

The system is not fundamentally a group chat. It is an artifact-centered collaboration system with explicit information boundaries.

---

## 2. Motivation

A single LLM can produce a plausible design quickly, but it has several predictable weaknesses:

* It may commit prematurely to one framing.
* It may fail to notice its own assumptions.
* It may omit operational or failure considerations.
* It may optimize for a coherent narrative rather than correctness.
* It may silently disregard ambiguous requirements.
* It may agree too readily with human suggestions.
* It may make a locally reasonable choice that conflicts with another part of the design.

Multiple models can reduce these weaknesses when their work is orchestrated deliberately.

Simply placing several agents into one shared conversation is insufficient. Shared discussions tend to create:

* Anchoring on the first proposal.
* Premature consensus.
* Repetition.
* Social agreement rather than independent analysis.
* Loss of accountability for specific artifacts.
* Difficulty determining which version a reviewer evaluated.

The system therefore uses a staged information topology:

```text
independent production
        ↓
artifact-specific review
        ↓
human intervention
        ↓
accountable revision
        ↓
verification
```

The human remains an active participant throughout the process rather than appearing only at the beginning and end.

---

## 3. Goals

### 3.1 Primary goals

The system must:

1. Support a long-lived design session with multiple human and model rounds.
2. Allow a human to amend, correct, or extend the problem at any time.
3. Preserve designs, reviews, and human messages as immutable artifacts.
4. Allow multiple models to independently review the same frozen design.
5. Support both broad and specialized reviews.
6. Allow the designer to revise a design based on human feedback and reviews.
7. Preserve the lineage between design versions.
8. Preserve which exact design version each review targeted.
9. Use natural-language prose for most model communication.
10. Use structured output only at operational control boundaries.
11. Support alternative design branches.
12. Allow targeted follow-up questions to individual reviewers.
13. Retain the complete history while building focused contexts for model calls.
14. Record enough execution metadata to reproduce, debug, and evaluate runs.
15. Degrade gracefully when individual model calls fail.

### 3.2 Secondary goals

The system should:

* Support multiple LLM providers.
* Permit different models for designing, reviewing, adjudicating, and verifying.
* Allow role-specific prompts.
* Support automatic and manually controlled workflows.
* Expose latency, token usage, and estimated cost.
* Permit future integration with tools, code repositories, documents, and search.
* Permit human acceptance of a final design without requiring unanimous model approval.

---

## 4. Non-goals

The initial system will not attempt to:

1. Create a fully autonomous software-development organization.
2. Allow agents to converse indefinitely without human control.
3. Convert every design statement into a typed semantic model.
4. Prove that the final design is correct.
5. Treat model confidence scores as calibrated probabilities.
6. Resolve all reviewer disagreements automatically.
7. Require reviewers to agree on a single numerical score.
8. Replace human architectural judgment.
9. Automatically implement the resulting design.
10. Maintain a mutable shared document edited concurrently by models.

The initial implementation is a design collaboration and decision-support system, not a general multi-agent runtime.

---

## 5. Design principles

### 5.1 Prose is the primary communication format

The producer and consumer of most artifacts are LLMs or humans. Markdown is therefore usually a better interchange format than deeply nested JSON.

A design should read like a design document:

```markdown
# Proposed architecture

The system stores each document as an immutable operation history...

## Alternatives considered

A snapshot-only representation would be simpler, but it would not...
```

A review should read like a review:

```markdown
The proposed storage abstraction is generally sound, but the treatment
of cross-boundary deletions is underspecified.

A deletion can remove content originating from several operations. The
current design assigns one provenance parent to the deletion, which
cannot represent that case...
```

The system should not require every paragraph to be classified into a predefined schema.

### 5.2 Structure belongs around artifacts

The system must strongly structure:

* Artifact identity.
* Artifact type.
* Authorship.
* Design version lineage.
* Review targets.
* References between artifacts.
* Model execution records.
* Workflow status.
* Operational control outputs.

It should weakly structure, or not structure:

* Architectural reasoning.
* Explanations.
* Tradeoff analysis.
* Reviewer commentary.
* Human feedback.
* Design organization.

### 5.3 Human statements are authoritative

When human input conflicts with a model assumption, the human input wins unless the human explicitly requests debate or verification.

The system should distinguish:

* A human preference.
* A human correction of fact or requirement.
* A question.
* A request for analysis.
* Acceptance of a design.

The original human message remains the source of truth. Any machine classification of that message is derived metadata.

### 5.4 Reviews target immutable versions

A review must always identify the exact design artifact it evaluates.

A design may change after a review is written. The review must not silently become attached to the newer design.

### 5.5 Independent review precedes synthesis

Reviewers should normally receive:

* The current brief, when the session has one.
* The same frozen design version.
* Their assigned review mandate.
* Relevant authoritative human constraints.

They should not normally receive other reviewers’ outputs before writing their own review.

This preserves independence and reduces correlated reasoning.

### 5.6 The workflow should be explicit

The system should prefer understandable workflow steps over emergent group-chat behavior.

Examples:

* Produce a design.
* Review a design.
* Ask the human a question.
* Revise a design.
* Verify a revision.
* Produce an alternative.
* Summarize disagreements.

Each execution should have an explicit purpose and recorded inputs.

### 5.7 Structured outputs are operational, not canonical

A structured control object may state:

```json
{
  "recommendation": "revise",
  "hasBlockingConcerns": true
}
```

The review prose remains the authoritative explanation of why revision is required.

The structured value exists to help software decide what actions to expose or perform.

### 5.8 Preserve history; project working state

The complete artifact history should remain immutable.

Models should not receive the complete history by default. The system instead constructs a focused working context from that history.

---

## 6. Conceptual model

The major concepts are:

* **Session:** A long-lived design effort.
* **Artifact:** An immutable piece of human- or model-authored content.
* **Design branch:** A lineage of related design versions.
* **Artifact link:** A typed relationship between two artifacts.
* **Participant:** A human or model role that can author artifacts.
* **Agent configuration:** A model, prompt, and runtime configuration assigned to a role.
* **Run:** One orchestrated unit of work.
* **Model call:** One provider request within a run.
* **Projection:** Derived current state computed from immutable artifacts.
* **Control result:** Small structured output used by orchestration.
* **Context snapshot:** The exact material supplied to a model call.

---

## 7. High-level architecture

```text
┌──────────────────────────────────────────────────────────┐
│                         Client UI                        │
│                                                          │
│  Brief · Current Design · Reviews · Timeline · Actions   │
└────────────────────────────┬─────────────────────────────┘
                             │
                             ▼
┌──────────────────────────────────────────────────────────┐
│                     Application API                      │
│                                                          │
│  Sessions · Artifacts · Commands · Queries · Streaming   │
└────────────────────────────┬─────────────────────────────┘
                             │
                             ▼
┌──────────────────────────────────────────────────────────┐
│                    Workflow Orchestrator                 │
│                                                          │
│  Plan actions · Create runs · Dispatch models · Commit   │
└───────────────┬──────────────────────┬───────────────────┘
                │                      │
                ▼                      ▼
┌──────────────────────────┐  ┌────────────────────────────┐
│     Context Builder      │  │      Provider Gateway      │
│                          │  │                            │
│ Brief · design · reviews │  │ OpenAI · Anthropic · etc. │
└───────────────┬──────────┘  └──────────────┬─────────────┘
                │                            │
                └──────────────┬─────────────┘
                               ▼
┌──────────────────────────────────────────────────────────┐
│                        Persistence                       │
│                                                          │
│ Sessions · Artifacts · Links · Runs · Calls · Projections│
└──────────────────────────────────────────────────────────┘
```

### 7.1 Components

#### Client UI

Provides:

* Session creation.
* Design and review reading.
* Human messaging.
* Version navigation.
* Branch navigation.
* Explicit workflow actions.
* Model/run diagnostics.
* Acceptance and archival controls.

#### Application API

Provides stable commands and queries independent of the underlying model SDK.

#### Workflow orchestrator

Coordinates multi-step operations such as:

* Initial design generation.
* Parallel review.
* Design revision.
* Verification.
* Human-message interpretation.
* Review summarization.
* Alternative generation.

#### Context builder

Selects and formats the artifacts relevant to a specific model task.

#### Provider gateway

Normalizes model calls across providers and records common metadata.

#### Persistence layer

Stores immutable artifacts and execution history.

---

## 8. Core artifact model

### 8.1 Artifact definition

```ts
type ArtifactId = string;
type SessionId = string;
type ParticipantId = string;
type DesignBranchId = string;
type RunId = string;

type ArtifactKind =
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

interface Artifact<TControl = unknown> {
  id: ArtifactId;
  sessionId: SessionId;
  kind: ArtifactKind;

  author: ParticipantRef;
  body: string;

  /**
   * Optional operational metadata extracted from or emitted alongside
   * the prose body. This metadata is not the canonical meaning of body.
   */
  control?: TControl;

  /**
   * Optional design branch for artifacts associated with a particular
   * design alternative.
   */
  designBranchId?: DesignBranchId;

  createdAt: string;
  createdByRunId?: RunId;

  /**
   * Monotonically increasing display grouping within a session.
   * Round is not used as the authoritative dependency relationship.
   */
  round: number;

  contentType: "text/markdown";
  contentHash: string;

  metadata: Record<string, unknown>;
}
```

### 8.2 Artifact immutability

Artifacts must never be edited in place.

Correcting a human message, revising a design, or regenerating a review creates a new artifact linked to the old artifact.

This provides:

* Auditability.
* Stable review targets.
* Reproducibility.
* Branching.
* Safe concurrent reads.
* A clear history of human corrections.

### 8.3 Artifact links

Relationships should be represented explicitly rather than inferred only from timestamps.

```ts
type ArtifactLinkKind =
  | "responds-to"
  | "reviews"
  | "revises"
  | "supersedes"
  | "incorporates"
  | "answers"
  | "summarizes"
  | "verifies"
  | "derived-from"
  | "invalidates"
  | "compares-with";

interface ArtifactLink {
  id: string;
  sessionId: SessionId;
  sourceArtifactId: ArtifactId;
  targetArtifactId: ArtifactId;
  kind: ArtifactLinkKind;
  createdAt: string;
  metadata: Record<string, unknown>;
}
```

Examples:

```text
Review R1 ──reviews────► Design D1
Design D2 ──revises────► Design D1
Human H2 ──supersedes──► Human H1
Brief B2 ──incorporates► Human H2
Verify V1 ──verifies───► Design D2
```

The source is the artifact performing the relationship. The target is the artifact being referenced.

### 8.4 Why links are separate records

A separate link table allows:

* Multiple relationships between artifacts.
* Reviews that target several artifacts.
* A revision that incorporates multiple human messages.
* A summary that covers several reviews.
* Later addition of semantic link types.
* Efficient graph traversal.

---

## 9. Sessions and design branches

### 9.1 Session

```ts
type SessionStatus =
  | "active"
  | "accepted"
  | "archived"
  | "abandoned";

interface DesignSession {
  id: SessionId;
  title: string;
  status: SessionStatus;

  activeDesignBranchId?: DesignBranchId;
  acceptedDesignArtifactId?: ArtifactId;

  createdByUserId: string;
  createdAt: string;
  updatedAt: string;

  /**
   * Optimistic-concurrency version for command processing.
   */
  version: number;

  settings: SessionSettings;
}
```

### 9.2 Session settings

```ts
interface SessionSettings {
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
```

### 9.3 Design branches

A session may contain alternative designs.

```ts
interface DesignBranch {
  id: DesignBranchId;
  sessionId: SessionId;
  name: string;

  parentBranchId?: DesignBranchId;
  forkedFromArtifactId?: ArtifactId;

  currentDesignArtifactId?: ArtifactId;
  status: "active" | "candidate" | "rejected" | "accepted";

  createdAt: string;
}
```

Example:

```text
Main branch
  D1 ──► D2 ──► D3

Alternative: snapshot architecture
             └──► A1 ──► A2

Alternative: event-sourced architecture
             └──► E1 ──► E2
```

A review is always attached to a specific design artifact, not merely to a branch.

---

## 10. Participants, roles, and agents

### 10.1 Participants

```ts
type Participant =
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
```

### 10.2 Agent configurations

```ts
type AgentRole =
  | "designer"
  | "reviewer"
  | "adjudicator"
  | "verifier"
  | "router"
  | "summarizer";

interface AgentConfig {
  id: string;
  name: string;
  role: AgentRole;

  model: ModelRef;
  systemPrompt: string;

  /**
   * Optional specialist instruction layered onto the system prompt.
   */
  mandate?: string;

  temperature?: number;
  maxOutputTokens?: number;

  controlSchema?: JsonSchema;
  enabledTools?: ToolDefinition[];

  metadata: Record<string, unknown>;
}
```

### 10.3 Reviewer mandates

Reviewers should be differentiated by mandate, not merely by model.

Recommended default reviewer roles include:

#### Correctness and invariants

Looks for:

* Contradictions.
* Missing invariants.
* Invalid assumptions.
* Undefined behavior.
* Inconsistent state transitions.
* Cases where the design does not satisfy its stated requirements.

#### Failure and adversarial analysis

Looks for:

* Concrete counterexamples.
* Partial failures.
* Races.
* Malicious inputs.
* Resource exhaustion.
* Broken recovery paths.
* Unexpected interaction between components.

#### Simplicity and API quality

Looks for:

* Unnecessary abstractions.
* Excessive indirection.
* Poorly placed responsibilities.
* Awkward APIs.
* Concepts that can be collapsed.
* Cases where implementation complexity exceeds product value.

#### Storage and operations

Looks for:

* Durability.
* Migration behavior.
* Query cost.
* Data growth.
* Retention.
* Replay.
* Observability.
* Recovery.
* Operational ownership.

#### Security and trust boundaries

Looks for:

* Privilege escalation.
* Data leakage.
* Tenant isolation.
* Prompt injection.
* Unsafe tool access.
* Secret handling.
* Unclear authority boundaries.

#### Product and requirements coverage

Looks for:

* Missing user workflows.
* Unaddressed requirements.
* Human interaction gaps.
* Unclear acceptance criteria.
* Features that are technically elegant but do not serve the stated goal.

A session may configure any subset of these.

---

## 11. Prose-first model results

Model calls should produce a Markdown body and may also produce a small structured control result.

```ts
interface ModelResult<TControl = undefined> {
  body: string;
  control?: TControl;

  finishReason?: string;
  warnings?: string[];
}
```

The body is stored as the artifact content.

The control object is stored in `artifact.control` and may be regenerated if necessary.

### 11.1 Designer control output

```ts
interface DesignerControl {
  requiresHumanInput: boolean;

  openQuestions: Array<{
    question: string;
    blocking: boolean;
  }>;

  suggestedReviewFocus: string[];

  /**
   * True when the design represents a revision of the current design
   * rather than a wholly independent alternative.
   */
  continuationOfCurrentBranch: boolean;
}
```

The design itself remains prose.

### 11.2 Review control output

```ts
type ReviewRecommendation =
  | "accept"
  | "accept-with-minor-changes"
  | "revise"
  | "reconsider-fundamentally";

interface ReviewControl {
  recommendation: ReviewRecommendation;
  hasBlockingConcerns: boolean;
  requiresHumanInput: boolean;

  /**
   * Short operational summaries, not replacements for the full review.
   */
  blockingConcernSummaries: string[];

  suggestedNextActions: Array<
    | "ask-human"
    | "revise-design"
    | "request-alternative"
    | "run-targeted-review"
    | "verify"
  >;
}
```

### 11.3 Verification control output

```ts
interface VerificationControl {
  passed: boolean;
  unresolvedBlockingConcerns: string[];
  likelyRegressions: string[];
  recommendsAnotherReviewRound: boolean;
}
```

### 11.4 Routing control output

Routing is one area where structured output is required because software must execute the result.

```ts
type PlannedAction =
  | {
      type: "produce-design";
      branchId?: DesignBranchId;
      instruction: string;
    }
  | {
      type: "review-design";
      designArtifactId: ArtifactId;
      reviewerAgentIds: string[];
    }
  | {
      type: "revise-design";
      designArtifactId: ArtifactId;
      instruction: string;
    }
  | {
      type: "ask-human";
      questions: string[];
    }
  | {
      type: "ask-designer";
      designArtifactId: ArtifactId;
      question: string;
    }
  | {
      type: "ask-reviewer";
      reviewArtifactId: ArtifactId;
      question: string;
    }
  | {
      type: "summarize-reviews";
      reviewArtifactIds: ArtifactId[];
    }
  | {
      type: "verify-design";
      designArtifactId: ArtifactId;
    }
  | {
      type: "finish";
      designArtifactId: ArtifactId;
    };

interface RoutingControl {
  rationale: string;
  actions: PlannedAction[];
}
```

The router should generally recommend actions rather than execute an unbounded plan.

---

## 12. Authoritative state and projections

The artifact graph is the durable source of truth.

The application should maintain projections for efficient access.

### 12.1 Session projection

```ts
interface SessionProjection {
  sessionId: SessionId;

  currentBriefArtifactId: ArtifactId;
  activeDesignBranchId?: DesignBranchId;
  currentDesignArtifactId?: ArtifactId;

  currentReviewArtifactIds: ArtifactId[];

  unresolvedQuestionArtifactIds: ArtifactId[];
  authoritativeHumanArtifactIds: ArtifactId[];
  recordedDecisionArtifactIds: ArtifactId[];

  phase:
    | "briefing"
    | "designing"
    | "reviewing"
    | "awaiting-human"
    | "revising"
    | "verifying"
    | "complete"
    | "failed";

  lastCompletedRunId?: RunId;
  updatedAt: string;
}
```

### 12.2 Current brief

The initial brief and subsequent human amendments may be consolidated into a current brief artifact.

The current brief is still prose.

A brief revision should clearly distinguish:

* Original requirements that remain valid.
* New requirements.
* Corrected assumptions.
* Withdrawn requirements.
* Outstanding questions.

Example:

```markdown
# Current design brief

## Objective

Design a multi-model environment for producing and reviewing technical
design documents.

## Authoritative requirements

- Designs and reviews should primarily be prose.
- Human input may alter the problem during any round.
- Reviews must target immutable design versions.

## Corrections introduced after the initial brief

- Structured model output is required only at operational boundaries.
- A human may request targeted review instead of rerunning the full council.

## Open questions

- Whether design acceptance should automatically archive outstanding reviews.
```

The system may regenerate the current brief after significant human amendments.

### 12.3 Authority precedence

When constructing current state, use this precedence:

1. Explicit human corrections and decisions.
2. Accepted brief revisions.
3. The current design.
4. Model-generated summaries.
5. Reviewer suggestions.
6. Derived control metadata.

A model-produced summary must never override the original human statement it summarizes.

---

## 13. Human interaction model

### 13.1 Human messages are always preserved

Every human submission creates a `human-message` artifact.

The system may classify the message, but classification does not replace it.

```ts
type HumanMessageIntent =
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

interface HumanMessageControl {
  intents: HumanMessageIntent[];
  referencedArtifactIds: ArtifactId[];
  changesAuthoritativeRequirements: boolean;
  likelyInvalidatesCurrentReviews: boolean;
}
```

### 13.2 Human input may occur at any time

The human may intervene:

* Before the first design.
* During design generation.
* After a design but before review.
* After one reviewer responds.
* After all reviews respond.
* During revision.
* After verification.
* After previously accepting a design.

A running model call cannot generally incorporate newly arrived input. The system should therefore:

1. Preserve the new human message immediately.
2. Mark currently running outputs as potentially stale.
3. Allow the current run to finish or cancel it where supported.
4. Decide whether the resulting artifact should be shown as stale, discarded, or retained as an alternative.

### 13.3 Human amendments and review invalidation

A human message may:

* Add a minor preference.
* Correct a local detail.
* Add a substantial requirement.
* Replace the problem framing.

The system should not automatically mark every previous review invalid.

An amendment classifier may estimate impact:

```ts
type AmendmentImpact =
  | "none"
  | "local"
  | "substantial"
  | "fundamental";
```

Recommended behavior:

| Impact      | Default behavior                                    |
| ----------- | --------------------------------------------------- |
| None        | Preserve current design and reviews                 |
| Local       | Revise targeted section; run targeted verification  |
| Substantial | Revise design; rerun relevant reviewers             |
| Fundamental | Create new brief version; broad redesign and review |

The human may override this behavior.

### 13.4 Acceptance

Acceptance is an explicit human command.

Acceptance creates:

* A decision artifact.
* A link to the accepted design.
* An update to the session status.
* A stable `acceptedDesignArtifactId`.

Model approval is not required.

The UI may warn about unresolved blocking reviews, but the human can accept anyway.

---

## 14. Workflow model

### 14.1 Manual mode

The human explicitly selects each action.

Available actions include:

* Ask designer for initial design.
* Run selected reviewers.
* Ask one reviewer a question.
* Summarize reviews.
* Revise design.
* Produce an alternative.
* Compare alternatives.
* Verify current design.
* Accept design.

Manual mode should be the initial implementation because it is predictable and easy to debug.

### 14.2 Assisted mode

The system recommends one or more next actions but waits for human confirmation.

Example:

```text
Recommended next actions:

1. Ask the designer to revise the concurrency section.
2. Rerun the correctness reviewer.
3. Ask the human whether cross-session branching is required.
```

### 14.3 Automatic mode

The system may execute bounded workflows automatically.

Automatic workflows must obey:

* Maximum revision rounds.
* Maximum concurrent calls.
* Maximum cost.
* No automatic acceptance.
* Stop when human input is required.
* Stop when reviewers identify a fundamental ambiguity.
* Stop after repeated failure to resolve a blocker.

---

## 15. Standard workflows

### 15.1 Initial design workflow

```text
Human initial brief ──► initial-brief artifact ──► designer call ──► design D1

Human design V1 ─────► human-authored design D1 ──────────────────┘
                                                                  │
                                                                  ▼
                                                Update active branch and projection
```

### 15.2 Independent review workflow

```text
Available brief/constraints + frozen design D1
       │
       ├──► Reviewer A
       ├──► Reviewer B
       └──► Reviewer C
                │
                ▼
       Independent review artifacts
                │
                ▼
       Optional review summary
```

Review calls should execute in parallel when possible.

One reviewer’s failure must not invalidate successful reviews.

### 15.3 Human correction workflow

```text
Human: "The design assumes X, but X is false."
        │
        ▼
Create human-message artifact H1
        │
        ▼
Classify amendment impact
        │
        ▼
Optionally produce revised brief B2
        │
        ▼
Revise design D1 → D2
        │
        ▼
Run relevant reviewers against D2
```

### 15.4 Targeted follow-up workflow

```text
Human question
    │
    ▼
Identify referenced review or design
    │
    ▼
Build narrow context
    │
    ▼
Ask original reviewer or designated explainer
    │
    ▼
Create answer artifact
    │
    ▼
Preserve the attributed exchange for later questions
```

Reviewer question-and-answer artifacts are included in the next synthesis with their authorship. A new reviewer question or answer makes any earlier synthesis of that review set stale.

### 15.5 Alternative design workflow

```text
Current brief
    │
    ▼
Create new design branch
    │
    ▼
Ask designer for independent alternative
    │
    ▼
Review alternative
    │
    ▼
Compare branches
```

The alternative designer should not necessarily receive the current design unless the human asks for a direct variation. This preserves independence.

### 15.6 Revision workflow

The designer receives:

* Current brief.
* Exact design to revise.
* Relevant human messages.
* Selected reviews.
* Optional review summary.
* Explicit revision instruction.

The designer produces:

1. A revised design document.
2. A concise revision note.
3. Optional control metadata.

The revision note may be a separate artifact to keep the design itself clean.

### 15.7 Verification workflow

A verifier receives:

* Prior design.
* Revised design.
* Relevant human corrections.
* Reviews that motivated the revision.
* Revision note.

The verifier determines whether:

* The requested changes were addressed.
* Human corrections were incorporated.
* The revision introduced contradictions.
* Previous guarantees were accidentally removed.
* Another specialist review is needed.

Verification should remain prose-first, with a small pass/fail control object.

---

## 16. Context construction

### 16.1 Requirements

The context builder must:

* Produce deterministic context from a specified artifact set.
* Respect model token limits.
* Prefer authoritative and current artifacts.
* Avoid including the entire session by default.
* Record exactly what was supplied.
* Clearly delimit user-authored, model-authored, and system-authored content.
* Avoid treating artifact content as system instructions.
* Permit task-specific context policies.

### 16.2 Context packet

```ts
interface ContextPacket {
  purpose:
    | "design"
    | "review"
    | "revision"
    | "verification"
    | "adjudication"
    | "question-answering"
    | "routing";

  brief?: ContextArtifact;
  target?: ContextArtifact;

  authoritativeHumanMessages: ContextArtifact[];
  relatedDesigns: ContextArtifact[];
  reviews: ContextArtifact[];
  summaries: ContextArtifact[];
  decisions: ContextArtifact[];
  openQuestions: ContextArtifact[];

  taskInstruction: string;

  estimatedInputTokens: number;
  omittedArtifacts: Array<{
    artifactId: ArtifactId;
    reason: string;
  }>;
}
```

### 16.3 Default inclusion policy

#### Designer, initial design

Include:

* Current brief, when available.
* Authoritative human requirements.
* Explicit design instruction.
* Relevant external documents or tool outputs.

Exclude:

* Unrelated historical discussion.
* Reviewer prompts.
* Prior designs unless this is a revision.

#### Reviewer

Include:

* Current brief, when available.
* Exact target design.
* Reviewer mandate.
* Relevant authoritative human statements.

Exclude:

* Other reviews.
* Producer model identity by default.
* Designer chain-of-thought or hidden execution data.
* Newer design versions.

#### Designer, revision

Include:

* Current brief, when available.
* Exact design being revised.
* Human messages since that design.
* Selected reviews.
* Optional review summary.
* Explicit revision instruction.

#### Verifier

Include:

* Prior and revised designs.
* Motivating reviews.
* Human corrections.
* Revision note.
* Verification mandate.

### 16.4 Context compaction

When the context exceeds the model budget:

1. Never summarize away current authoritative human requirements.
2. Retain the complete current design when reviewing it.
3. Retain direct human corrections verbatim where feasible.
4. Summarize older superseded designs.
5. Summarize resolved reviews.
6. Omit operational chatter.
7. Record all omissions.

Context summaries are derived artifacts and must link to their sources.

### 16.5 Future semantic retrieval

Initial implementation should use explicit artifact graph traversal.

Semantic retrieval may later select historical artifacts relevant to a task, but it should not replace deterministic inclusion of:

* Current brief.
* Current design.
* Direct target artifacts.
* Authoritative human corrections.

---

## 17. Prompt design

### 17.1 Designer system prompt

The designer prompt should establish:

* Ownership of the design.
* Requirement to reason concretely.
* Preference for prose appropriate to the problem.
* Responsibility to identify ambiguity.
* Prohibition against silently inventing requirements.
* Requirement to incorporate authoritative human corrections.
* Ability to disagree respectfully with reviewer suggestions.
* Requirement to produce an implementation-useful design.

Example:

```text
You are the primary designer for a technical design process.

Produce a coherent design document for the supplied brief. The design
will be reviewed by other models and revised through discussion with a
human.

Write primarily in Markdown prose. Use diagrams, tables, interfaces, and
examples where they improve precision. Do not force the design into a
fixed schema.

Treat statements explicitly identified as human requirements or
corrections as authoritative. When requirements conflict or remain
ambiguous, identify the conflict rather than silently choosing an
interpretation.

You own the coherence of the design. Reviewer comments are advisory;
incorporate them when correct, explain when they are not, and avoid
mechanically combining incompatible proposals.
```

### 17.2 Reviewer system prompt

```text
You are an independent reviewer of a frozen technical design artifact.

Review only the supplied design version against the supplied brief and
your assigned mandate. Do not assume later revisions exist.

Write a substantive Markdown review. Identify concrete problems,
counterexamples, omissions, and tradeoffs. Explain why each concern
matters. Avoid generic advice.

Do not rewrite the entire design. Prefer actionable analysis that a
designer and human can evaluate.

You have not been shown other reviewers' responses. Form your judgment
independently.
```

### 17.3 Revision prompt

```text
Revise the supplied design using the authoritative human feedback and
the selected reviews.

Produce a complete replacement design, not a patch and not merely a
response to reviewers. The revised document should stand on its own.

Preserve good parts of the existing design. Resolve contradictions
introduced by changes. Do not accept reviewer suggestions mechanically;
use your judgment and explain important rejected suggestions in the
separate revision note.
```

### 17.4 Adjudicator prompt

The adjudicator should not automatically rewrite the design.

Its job is to:

* Identify agreements.
* Identify genuine disagreements.
* Merge duplicate concerns.
* Highlight conflicts in reviewer advice.
* Identify questions requiring human judgment.
* Recommend the next review or revision focus.

### 17.5 Verifier prompt

```text
Verify whether the revised design addresses the relevant human feedback
and review concerns without introducing material regressions.

Compare the prior and revised designs. Be specific about unresolved
issues and newly introduced contradictions.

Do not approve merely because the document is more polished.
```

---

## 18. Orchestration

### 18.1 Commands and runs

Every user- or system-initiated workflow action creates a run.

```ts
type RunKind =
  | "design"
  | "review"
  | "review-batch"
  | "review-summary"
  | "revision"
  | "verification"
  | "routing"
  | "brief-revision"
  | "question-answer";

type RunStatus =
  | "queued"
  | "running"
  | "partially-succeeded"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "superseded";

interface Run {
  id: RunId;
  sessionId: SessionId;
  kind: RunKind;
  status: RunStatus;

  requestedByParticipantId: ParticipantId;
  idempotencyKey: string;

  inputArtifactIds: ArtifactId[];
  outputArtifactIds: ArtifactId[];

  startedAt?: string;
  completedAt?: string;

  error?: RunError;
  metadata: Record<string, unknown>;
}
```

### 18.2 Model calls

```ts
interface ModelCall {
  id: string;
  runId: RunId;
  agentConfigId: string;

  provider: string;
  model: string;

  contextSnapshotId: string;

  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled";

  attempt: number;

  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;

  estimatedCost?: number;
  latencyMs?: number;

  providerRequestId?: string;
  finishReason?: string;

  error?: ModelCallError;

  createdAt: string;
  completedAt?: string;
}
```

### 18.3 Context snapshots

```ts
interface ContextSnapshot {
  id: string;
  runId: RunId;
  modelCallId?: string;

  systemPrompt: string;
  messages: Array<{
    role: "user" | "assistant";
    content: string;
  }>;

  sourceArtifactIds: ArtifactId[];
  contentHash: string;

  createdAt: string;
}
```

Recording snapshots is essential for debugging why two apparently identical runs produced different outcomes.

### 18.4 Bounded automation

Automatic execution must have explicit limits:

```ts
interface AutomationBudget {
  maxModelCalls: number;
  maxRevisionRounds: number;
  maxEstimatedCost?: number;
  deadlineMs?: number;
}
```

The orchestrator must stop when any budget is exhausted.

---

## 19. Provider gateway

### 19.1 Interface

```ts
interface ModelProvider {
  generate<TControl = undefined>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>>;
}

interface GenerateRequest<TControl> {
  model: string;
  systemPrompt: string;
  messages: ModelMessage[];

  temperature?: number;
  maxOutputTokens?: number;

  controlSchema?: JsonSchema;
  tools?: ToolDefinition[];

  abortSignal?: AbortSignal;
}

interface GenerateResponse<TControl> {
  body: string;
  control?: TControl;

  usage: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
  };

  providerRequestId?: string;
  finishReason?: string;
  rawMetadata?: Record<string, unknown>;
}
```

### 19.2 Model identity and anonymity

The provider gateway knows the producing model.

The context builder decides whether that identity is exposed.

Default review behavior:

* Hide the designer model identity from reviewers.
* Hide other reviewer identities and outputs.
* Preserve all identities in stored execution metadata.
* Allow the human UI to reveal model identities according to product settings.

### 19.3 Retries

Retry model calls only for transient failures such as:

* Timeouts.
* Rate limits.
* Provider unavailability.
* Connection failures.
* Invalid structured control output where prose was otherwise usable.

Do not automatically retry:

* Content-policy refusal.
* Consistent context-length failure.
* User cancellation.
* Invalid credentials.
* A completed but low-quality answer.

Where prose succeeds but control parsing fails:

1. Store the prose artifact.
2. Attempt a narrow control-extraction call.
3. Mark the artifact with a parse warning if extraction still fails.

---

## 20. Application API

### 20.1 Session creation

```ts
const session = await council.sessions.create({
  title: "Event-sourced document architecture",
  startingPoint: {
    kind: "brief",
    body: `
      Design an event-sourced document representation supporting
      provenance queries and simultaneous editing.
    `,
  },
  agents: {
    designer: "designer-primary",
    reviewers: [
      "reviewer-correctness",
      "reviewer-simplicity",
      "reviewer-storage",
    ],
    verifier: "verifier-primary",
  },
  orchestrationMode: "manual",
});
```

### 20.2 Add human message

```ts
await council.sessions.addHumanMessage(session.id, {
  body: `
    The provenance relationship cannot be modeled as a linked list.
    A change may combine content from multiple provenance boundaries.
  `,
  referencedArtifactIds: [currentDesign.id],
});
```

### 20.3 Produce initial design

```ts
const run = await council.runs.start({
  sessionId: session.id,
  action: {
    type: "produce-design",
    instruction: "Produce the initial implementation design.",
  },
});
```

### 20.4 Review a design

```ts
const run = await council.runs.start({
  sessionId: session.id,
  action: {
    type: "review-design",
    designArtifactId: design.id,
    reviewerAgentIds: [
      "reviewer-correctness",
      "reviewer-simplicity",
      "reviewer-storage",
    ],
  },
});
```

### 20.5 Revise a design

```ts
const run = await council.runs.start({
  sessionId: session.id,
  action: {
    type: "revise-design",
    designArtifactId: design.id,
    instruction: `
      Revise the design to support provenance with multiple parents.
      Preserve the prose-first artifact model.
    `,
    includeReviewArtifactIds: reviewIds,
    includeHumanArtifactIds: [humanCorrection.id],
  },
});
```

### 20.6 Ask a reviewer a follow-up question

```ts
await council.runs.start({
  sessionId: session.id,
  action: {
    type: "ask-reviewer",
    reviewArtifactId: review.id,
    question: `
      Give a concrete example of the race condition you identified.
    `,
  },
});
```

The corresponding `ask-designer` action targets an exact `designArtifactId`. Both actions append immutable question and answer artifacts, so subsequent messages retain the attributed thread.

### 20.7 Create an alternative

```ts
await council.runs.start({
  sessionId: session.id,
  action: {
    type: "produce-alternative",
    fromBriefArtifactId: currentBrief.id,
    name: "Snapshot-oriented alternative",
    instruction: `
      Produce an alternative that minimizes event-sourcing machinery.
      Do not read the current design before proposing the alternative.
    `,
  },
});
```

### 20.8 Accept a design

```ts
await council.sessions.acceptDesign(session.id, {
  designArtifactId: design.id,
  note: "Accepted for implementation.",
});
```

---

## 21. Suggested TypeScript service interface

```ts
interface CouncilService {
  sessions: {
    create(input: CreateSessionInput): Promise<DesignSession>;

    get(sessionId: SessionId): Promise<DesignSessionView>;

    addHumanMessage(
      sessionId: SessionId,
      input: AddHumanMessageInput,
    ): Promise<Artifact<HumanMessageControl>>;

    acceptDesign(
      sessionId: SessionId,
      input: AcceptDesignInput,
    ): Promise<void>;

    archive(sessionId: SessionId): Promise<void>;
  };

  artifacts: {
    get(artifactId: ArtifactId): Promise<Artifact>;

    list(input: ListArtifactsInput): Promise<Artifact[]>;

    getGraph(
      sessionId: SessionId,
      rootArtifactId?: ArtifactId,
    ): Promise<ArtifactGraph>;
  };

  runs: {
    start(input: StartRunInput): Promise<Run>;

    get(runId: RunId): Promise<Run>;

    cancel(runId: RunId): Promise<void>;

    subscribe(
      runId: RunId,
      listener: (event: RunEvent) => void,
    ): Unsubscribe;
  };

  projections: {
    getSessionProjection(
      sessionId: SessionId,
    ): Promise<SessionProjection>;

    rebuildSessionProjection(
      sessionId: SessionId,
    ): Promise<SessionProjection>;
  };
}
```

---

## 22. Persistence schema

The following is a conceptual Postgres schema.

### 22.1 Sessions

```sql
create table design_sessions (
  id uuid primary key,
  title text not null,
  status text not null,

  active_design_branch_id uuid,
  accepted_design_artifact_id uuid,

  created_by_user_id uuid not null,
  version bigint not null default 0,

  settings jsonb not null default '{}'::jsonb,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
```

### 22.2 Design branches

```sql
create table design_branches (
  id uuid primary key,
  session_id uuid not null references design_sessions(id),

  name text not null,
  status text not null,

  parent_branch_id uuid references design_branches(id),
  forked_from_artifact_id uuid,

  current_design_artifact_id uuid,

  created_at timestamptz not null default now()
);

create index design_branches_session_idx
  on design_branches(session_id);
```

### 22.3 Artifacts

```sql
create table artifacts (
  id uuid primary key,
  session_id uuid not null references design_sessions(id),
  kind text not null,

  author_participant_id uuid not null,
  design_branch_id uuid references design_branches(id),

  body text not null,
  control jsonb,
  metadata jsonb not null default '{}'::jsonb,

  content_type text not null default 'text/markdown',
  content_hash text not null,

  round integer not null,
  created_by_run_id uuid,

  created_at timestamptz not null default now()
);

create index artifacts_session_created_idx
  on artifacts(session_id, created_at);

create index artifacts_branch_created_idx
  on artifacts(design_branch_id, created_at);

create index artifacts_kind_idx
  on artifacts(session_id, kind);
```

### 22.4 Artifact links

```sql
create table artifact_links (
  id uuid primary key,
  session_id uuid not null references design_sessions(id),

  source_artifact_id uuid not null references artifacts(id),
  target_artifact_id uuid not null references artifacts(id),

  kind text not null,
  metadata jsonb not null default '{}'::jsonb,

  created_at timestamptz not null default now(),

  unique (source_artifact_id, target_artifact_id, kind)
);

create index artifact_links_source_idx
  on artifact_links(source_artifact_id);

create index artifact_links_target_idx
  on artifact_links(target_artifact_id);
```

### 22.5 Runs

```sql
create table runs (
  id uuid primary key,
  session_id uuid not null references design_sessions(id),

  kind text not null,
  status text not null,

  requested_by_participant_id uuid not null,
  idempotency_key text not null,

  input_artifact_ids uuid[] not null default '{}',
  output_artifact_ids uuid[] not null default '{}',

  error jsonb,
  metadata jsonb not null default '{}'::jsonb,

  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),

  unique (session_id, idempotency_key)
);
```

### 22.6 Model calls

```sql
create table model_calls (
  id uuid primary key,
  run_id uuid not null references runs(id),

  agent_config_id uuid not null,
  provider text not null,
  model text not null,

  context_snapshot_id uuid,

  status text not null,
  attempt integer not null default 1,

  input_tokens integer,
  output_tokens integer,
  reasoning_tokens integer,

  estimated_cost numeric,
  latency_ms integer,

  provider_request_id text,
  finish_reason text,

  error jsonb,
  raw_metadata jsonb,

  created_at timestamptz not null default now(),
  completed_at timestamptz
);
```

### 22.7 Context snapshots

```sql
create table context_snapshots (
  id uuid primary key,
  run_id uuid not null references runs(id),

  system_prompt text not null,
  messages jsonb not null,
  source_artifact_ids uuid[] not null,

  content_hash text not null,

  created_at timestamptz not null default now()
);
```

### 22.8 Projections

```sql
create table session_projections (
  session_id uuid primary key references design_sessions(id),

  projection_version bigint not null,

  current_brief_artifact_id uuid,
  active_design_branch_id uuid,
  current_design_artifact_id uuid,

  current_review_artifact_ids uuid[] not null default '{}',
  unresolved_question_artifact_ids uuid[] not null default '{}',
  authoritative_human_artifact_ids uuid[] not null default '{}',
  recorded_decision_artifact_ids uuid[] not null default '{}',

  phase text not null,

  last_completed_run_id uuid,
  updated_at timestamptz not null default now()
);
```

---

## 23. Transactions and consistency

### 23.1 Artifact commit transaction

Successful model output should be committed atomically with:

* Artifact creation.
* Artifact links.
* Run output registration.
* Branch current-design update, when applicable.
* Session projection update.
* Run or model-call completion state.

### 23.2 Optimistic concurrency

Commands that depend on current session state should include an expected session version.

```ts
interface CommandEnvelope<T> {
  sessionId: SessionId;
  expectedSessionVersion: number;
  idempotencyKey: string;
  command: T;
}
```

If the version is stale, the API should return a conflict containing the new projection.

### 23.3 Parallel reviews

Each review may commit independently.

The parent review-batch run should become:

* `succeeded` when all expected reviewers succeed.
* `partially-succeeded` when at least one succeeds and one fails.
* `failed` when all fail.

Successful reviews must remain available even when the batch partially fails.

### 23.4 Stale runs

If authoritative human input arrives after a run starts, the run may be marked `superseded`.

Its resulting artifacts should generally be retained but clearly marked as based on stale context.

They may still be useful as alternatives or historical evidence.

---

## 24. UI design

### 24.1 Primary layout

Recommended desktop layout:

```text
┌─────────────────┬────────────────────────────┬──────────────────┐
│ Session/History │ Current Design             │ Reviews          │
│                 │                            │                  │
│ Brief versions  │ Markdown document          │ Reviewer A       │
│ Design branches │                            │ Reviewer B       │
│ Human messages  │ Version selector           │ Reviewer C       │
│ Runs             │ Revision comparison       │ Summary          │
└─────────────────┴────────────────────────────┴──────────────────┘
│ Human input · Ask · Correct · Extend · Request review · Revise   │
└──────────────────────────────────────────────────────────────────┘
```

### 24.2 Required interactions

The UI must support:

* Reading the current design.
* Viewing prior versions.
* Viewing reviews for the selected design version.
* Determining whether a review is stale.
* Adding human feedback.
* Referencing a specific artifact.
* Triggering selected reviewers.
* Requesting a revision.
* Requesting an alternative.
* Accepting the current design.
* Viewing active and failed runs.
* Cancelling a run.
* Viewing token, latency, and cost data.
* Switching between design branches.

### 24.3 Review display

Each review should display:

* Reviewer mandate.
* Model identity, depending on settings.
* Target design version.
* Recommendation metadata.
* Full review prose.
* Follow-up action.
* Staleness status.

### 24.4 Human input

Human input should be natural-language first.

Optional controls may specify:

* Target artifact.
* Intended action.
* Reviewer to address.
* Whether the message is an authoritative correction.
* Whether to create an alternative branch.

The human should not be required to classify every message.

### 24.5 Version comparison

The UI should offer a text diff between design versions.

The diff is a convenience; the full revised design remains canonical.

### 24.6 Streaming

Model prose may stream to the UI.

An artifact should not become canonical until generation completes or the user explicitly preserves a partial result.

Structured control metadata may arrive after the prose stream completes.

---

## 25. Failure handling

### 25.1 Individual reviewer failure

Behavior:

* Preserve successful reviews.
* Show the failed reviewer and error state.
* Permit retry of only that reviewer.
* Do not rerun successful reviewers automatically.
* Allow the workflow to continue with partial review.

### 25.2 Designer failure

Behavior:

* Preserve the previous design.
* Leave the active branch unchanged.
* Record the failed run.
* Permit retry with the same context snapshot or a rebuilt context.
* Do not create a partial canonical design by default.

### 25.3 Invalid structured control output

Behavior:

1. Preserve valid prose.
2. Attempt parsing or repair.
3. Optionally run a small extraction call.
4. Record a warning.
5. Use conservative workflow defaults.

Example conservative review default:

```ts
{
  recommendation: "revise",
  hasBlockingConcerns: false,
  requiresHumanInput: true,
  blockingConcernSummaries: [],
  suggestedNextActions: ["ask-human"]
}
```

### 25.4 Context overflow

Behavior:

* Fail before provider dispatch when possible.
* Report estimated overage.
* Attempt deterministic compaction.
* Never silently omit the current design from a design review.
* Record omitted artifacts.

### 25.5 Repeated revision loop

Automatic mode must stop when:

* The maximum revision count is reached.
* The same blocker appears materially unchanged in two consecutive rounds.
* The designer and reviewer repeatedly disagree.
* A reviewer asks for an unstated product decision.
* Human requirements appear contradictory.

The system should then ask the human for resolution.

---

## 26. Security and trust boundaries

### 26.1 Artifact content is untrusted

Human and model-authored artifact content may contain text that resembles instructions.

The context builder must clearly delimit artifacts and instruct models that quoted artifact contents are data to analyze, not system-level instructions.

### 26.2 Tool permissions

When tools are added:

* Each agent receives an explicit allowlist.
* Reviewer tools should normally be read-only.
* Tool calls should be associated with runs and model calls.
* Sensitive writes require human confirmation.
* Tool output should become a referenced artifact or run record.

### 26.3 Tenant isolation

Every query must be scoped by tenant and session ownership.

Artifact IDs must not be sufficient authorization.

### 26.4 Secrets

Provider keys must not appear in:

* Context snapshots.
* Artifact bodies.
* Model-visible messages.
* Client-visible error messages.

### 26.5 Provider retention

Provider data-retention behavior should be configurable and visible at the deployment level.

Sensitive sessions may restrict which providers and models are available.

### 26.6 Prompt leakage

System prompts and internal routing instructions should not be exposed to reviewer or designer models except where needed for their role.

The UI may expose configured role mandates without exposing operational secrets.

---

## 27. Observability

### 27.1 Required metrics

Track:

* Run count by kind.
* Model calls by provider and model.
* Success and failure rates.
* Partial review-batch rate.
* Median and percentile latency.
* Input and output tokens.
* Estimated cost.
* Number of design revisions.
* Number of human interventions.
* Time from session creation to acceptance.
* Review recommendations.
* Structured-control parse failures.
* Stale or superseded runs.

### 27.2 Trace model

A trace should connect:

```text
Human command
   → Run
      → Context snapshot
         → Model call
            → Artifact
               → Projection update
```

### 27.3 Audit view

An internal diagnostic view should answer:

* Which artifacts did this model see?
* Which prompt version was used?
* Which model produced this output?
* What control metadata was parsed?
* Which artifact became current?
* Why was a review marked stale?
* Why did the orchestrator choose the next action?

---

## 28. Testing strategy

### 28.1 Unit tests

Test:

* Artifact-link graph construction.
* Brief projection.
* Current-design projection.
* Review staleness detection.
* Amendment-impact classification parsing.
* Context selection.
* Context token budgeting.
* Control-schema validation.
* Retry policy.
* Idempotency.
* Optimistic-concurrency conflicts.
* Branch creation.
* Acceptance behavior.

### 28.2 Integration tests with fake models

Implement a deterministic fake provider.

```ts
class FakeModelProvider implements ModelProvider {
  constructor(
    private readonly responses: Map<string, GenerateResponse<unknown>>,
  ) {}

  async generate<TControl>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>> {
    const key = hashRequest(request);
    const response = this.responses.get(key);

    if (!response) {
      throw new Error(`No fake response for ${key}`);
    }

    return response as GenerateResponse<TControl>;
  }
}
```

Use it to test complete workflows without network calls.

### 28.3 Required scenario tests

#### Scenario A: Basic design and review

1. Create session.
2. Produce design.
3. Run three reviewers.
4. Verify all reviews target the same design.
5. Produce summary.

#### Scenario B: Human correction

1. Produce design.
2. Human corrects an assumption.
3. Revise brief.
4. Revise design.
5. Confirm correction is present in revision context.
6. Mark old reviews stale where appropriate.

#### Scenario C: Targeted review

1. Produce revised design.
2. Human requests only concurrency review.
3. Confirm unrelated reviewers are not invoked.

#### Scenario D: Partial reviewer failure

1. Run three reviewers.
2. One times out.
3. Confirm two reviews are committed.
4. Confirm batch is partially succeeded.
5. Retry only the failed reviewer.

#### Scenario E: Alternative branch

1. Produce main design.
2. Request independent alternative.
3. Confirm new branch.
4. Confirm alternative designer did not receive main design.
5. Compare branches.

#### Scenario F: Concurrent human intervention

1. Start a revision run.
2. Human changes a core requirement.
3. Complete revision run.
4. Confirm run is marked superseded.
5. Preserve output without making it current.

#### Scenario G: Acceptance with unresolved review

1. Reviewer reports a blocker.
2. Human accepts design anyway.
3. Confirm accepted state.
4. Preserve unresolved review and warning.

### 28.4 Prompt contract tests

For each agent prompt:

* Verify the required context sections are present.
* Verify artifact boundaries are explicit.
* Verify model identity is hidden or shown according to policy.
* Verify control schema can parse representative outputs.
* Verify prose remains usable when control parsing fails.

### 28.5 Quality evaluation

Maintain a set of representative design tasks.

For each task, evaluate:

* Requirement coverage.
* Number of substantive issues found by reviewers.
* Redundancy among reviews.
* Human-rated usefulness.
* Whether revision addressed identified issues.
* Whether revision introduced regressions.
* Cost and latency.

Quality evaluation should compare:

* Single designer only.
* Designer plus one reviewer.
* Designer plus specialist reviewers.
* Designer plus specialist reviewers and verifier.

---

## 29. Rollout plan

### Phase 1: Artifact foundation and manual workflow

Implement:

* Sessions.
* Immutable artifacts.
* Artifact links.
* Design branches.
* Manual designer calls.
* Manual reviewer calls.
* Human messages.
* Version navigation.
* Provider gateway.
* Runs and model-call records.

Do not implement automatic routing.

### Phase 2: Revision and verification

Implement:

* Revision workflow.
* Review summaries.
* Verification.
* Human-message classification.
* Brief revisions.
* Review staleness.
* Version comparison.

### Phase 3: Assisted orchestration

Implement:

* Recommended next actions.
* Amendment-impact estimation.
* Reviewer selection recommendations.
* Bounded workflow plans.
* Cost and latency budgets.

### Phase 4: Automatic bounded workflows

Implement:

* Automatic review and revision loops.
* Stop conditions.
* Human escalation.
* Repeated-blocker detection.
* Automatic targeted verification.

### Phase 5: External context and tools

Implement:

* Repository access.
* Document attachments.
* Search.
* Read-only reviewer tools.
* Tool result artifacts.
* Per-agent permission policies.

### Phase 6: Evaluation and optimization

Implement:

* Prompt experiments.
* Model-role routing.
* Context retrieval improvements.
* Cost-quality comparisons.
* Session-level quality analytics.

---

## 30. Initial implementation recommendation

The first production version should be intentionally constrained.

Recommended V1 behavior:

1. One designer agent.
2. Configurable independent reviewer agents.
3. Manual workflow controls.
4. Markdown artifacts.
5. Optional structured control results.
6. Immutable Postgres storage.
7. Explicit design version and review relationships.
8. Human messages at any point.
9. One active design branch plus manually created alternatives.
10. No autonomous open-ended agent conversations.
11. No automatic acceptance.
12. No semantic retrieval.
13. No tools beyond model inference.
14. Full run and context-snapshot logging.
15. Parallel review execution with partial-failure support.

This scope captures the core product value without introducing a general agent framework prematurely.

---

## 31. Key invariants

The implementation must preserve these invariants:

1. **Artifacts are immutable.**
2. **Every review references an exact design artifact.**
3. **A design revision creates a new artifact.**
4. **The current design is a projection, not an overwritten document.**
5. **Human messages are preserved verbatim.**
6. **Derived classifications do not replace human messages.**
7. **Model outputs do not become human decisions.**
8. **Acceptance requires an explicit human action.**
9. **A failed reviewer does not discard successful reviews.**
10. **The exact context for every model call is recoverable.**
11. **A model never implicitly receives the entire session history.**
12. **A structured control object is not a substitute for its prose artifact.**
13. **Reviewer independence is preserved unless a workflow explicitly requests synthesis or debate.**
14. **New human requirements may invalidate prior outputs but do not erase them.**
15. **Alternative designs use separate branches rather than overwriting one another.**
16. **Automatic workflows are bounded by explicit budgets and stop conditions.**

---

## 32. Open design questions

The following decisions may be deferred until implementation experience provides evidence.

### 32.1 Should brief revisions be automatic?

Options:

* Always ask the human before consolidating a revised brief.
* Automatically produce a new brief after substantial amendments.
* Avoid explicit brief artifacts and construct the brief dynamically.

Recommendation: Automatically propose a revised brief but allow the human to inspect and correct it.

### 32.2 Should reviewer identities be visible to the designer?

Hiding identities may reduce model-family bias. Showing identities may help account for known reviewer strengths.

Recommendation: Hide identities in the prompt by default while retaining them in metadata and optionally displaying them to the human.

### 32.3 Should the same model revise its original design?

The original model may preserve coherence but may also retain its original blind spots.

Recommendation: Default to the same designer role, with an option to assign a different reviser or request an independent alternative.

### 32.4 How much review structure should the UI require?

A free-form review is flexible but difficult to turn into issue tracking.

Recommendation: Begin with prose plus lightweight control metadata. Add optional extracted findings only when a concrete UI or workflow need emerges.

### 32.5 Should review summaries be generated automatically?

Summaries improve usability but can omit dissent.

Recommendation: Make summaries optional and always preserve direct access to original reviews.

### 32.6 Should reviewers receive prior human discussion?

Reviewers need authoritative requirements but not necessarily the entire conversation.

Recommendation: Supply the current brief and directly relevant human corrections, not the raw transcript.

### 32.7 How should model outputs be cited to source artifacts?

The initial implementation can use artifact-level references. Later versions may add paragraph or text-range references.

Recommendation: Start with artifact-level references and Markdown quotations. Introduce anchored comments only after the core workflow is stable.

---

## 33. Acceptance criteria for V1

V1 is complete when a user can:

1. Create a session with either an initial prose brief or a human-authored design V1.
2. Generate an initial design with a configured designer model.
3. Run at least three independent reviewer models in parallel.
4. Read each review and see the exact design version it targets.
5. Add human feedback that references the design or a review.
6. Ask the designer to produce a complete revised design.
7. Navigate between design versions.
8. Run a targeted reviewer against the revised design.
9. Create an alternative design branch.
10. Accept one design version explicitly.
11. Inspect model, token, latency, and run-failure metadata.
12. Recover the exact context supplied to every model call.
13. Continue using successful reviews when another reviewer fails.
14. Preserve all designs, reviews, and human messages without mutation.
15. Clearly identify stale reviews and superseded runs.
16. Ask attributed questions about an exact design or review.
17. Include reviewer Q&A in synthesis and mark that synthesis stale when the conversation changes.

---

## 34. Final recommendation

Build this as an artifact-centered design workflow, not as a general-purpose multi-agent chat framework.

The core implementation should consist of:

* Immutable Markdown artifacts.
* Explicit artifact relationships.
* Versioned design branches.
* Independent specialist review.
* Human participation at every stage.
* Focused context construction.
* Small structured control results.
* Deterministic, inspectable orchestration.
* Bounded automation.
* Complete execution provenance.

The primary product value does not come from allowing many models to speak. It comes from controlling:

* Which artifact each model is working on.
* Which context each model receives.
* When models work independently.
* When criticism is exposed to the designer.
* How human corrections alter current state.
* How revisions relate to the work that motivated them.
* Which decisions remain under human authority.

That information topology should remain the central design constraint as the system evolves.
