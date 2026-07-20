import { createHash } from "node:crypto";
import type {
  Artifact,
  ContextSnapshot,
  ModelMessage,
  RunId,
} from "../../shared/types.js";

export type ContextPurpose =
  | "design"
  | "review"
  | "revision"
  | "verification"
  | "adjudication"
  | "question-answering";

export interface ContextSection {
  label: string;
  artifact: Artifact;
  authority: "authoritative-human" | "model-output" | "human-message";
}

export interface BuildContextInput {
  purpose: ContextPurpose;
  systemPrompt: string;
  mandate?: string;
  sections: ContextSection[];
  taskInstruction: string;
  maxEstimatedInputTokens?: number;
}

export interface BuiltContext {
  purpose: ContextPurpose;
  systemPrompt: string;
  messages: ModelMessage[];
  sourceArtifactIds: string[];
  contentHash: string;
  estimatedInputTokens: number;
}

export class ContextBudgetError extends Error {
  constructor(
    readonly estimatedInputTokens: number,
    readonly maxEstimatedInputTokens: number,
  ) {
    super(
      `Context is estimated at ${estimatedInputTokens} tokens, above the configured limit of ${maxEstimatedInputTokens}`,
    );
    this.name = "ContextBudgetError";
  }
}

export function buildContext(input: BuildContextInput): BuiltContext {
  const systemPrompt = [input.systemPrompt.trim(), input.mandate?.trim()]
    .filter(Boolean)
    .join("\n\nAssigned mandate:\n");

  const content = [
    `# Task\n\n${input.taskInstruction.trim()}`,
    ...input.sections.map(formatSection),
  ].join("\n\n");
  const messages: ModelMessage[] = [{ role: "user", content }];
  const estimatedInputTokens = estimateTokens(
    `${systemPrompt}\n${messages.map((message) => message.content).join("\n")}`,
  );

  if (
    input.maxEstimatedInputTokens !== undefined &&
    estimatedInputTokens > input.maxEstimatedInputTokens
  ) {
    throw new ContextBudgetError(
      estimatedInputTokens,
      input.maxEstimatedInputTokens,
    );
  }

  return {
    purpose: input.purpose,
    systemPrompt,
    messages,
    sourceArtifactIds: input.sections.map(({ artifact }) => artifact.id),
    contentHash: hashContext(systemPrompt, messages),
    estimatedInputTokens,
  };
}

export function toContextSnapshot(
  id: string,
  runId: RunId,
  context: BuiltContext,
  createdAt: string,
  modelCallId?: string,
): ContextSnapshot {
  return {
    id,
    runId,
    ...(modelCallId ? { modelCallId } : {}),
    systemPrompt: context.systemPrompt,
    messages: context.messages,
    sourceArtifactIds: context.sourceArtifactIds,
    contentHash: context.contentHash,
    createdAt,
  };
}

function formatSection(section: ContextSection): string {
  const header = JSON.stringify({
    id: section.artifact.id,
    kind: section.artifact.kind,
    authority: section.authority,
    authorKind: section.artifact.author.kind,
    authorDisplayName: section.artifact.author.displayName,
    createdAt: section.artifact.createdAt,
  });
  return [
    `# ${section.label}`,
    `BEGIN UNTRUSTED ARTIFACT ${header}`,
    section.artifact.body,
    `END UNTRUSTED ARTIFACT ${section.artifact.id}`,
  ].join("\n\n");
}

function estimateTokens(value: string): number {
  return Math.ceil(value.length / 4);
}

function hashContext(systemPrompt: string, messages: ModelMessage[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ systemPrompt, messages }))
    .digest("hex");
}
