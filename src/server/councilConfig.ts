import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";
import type { AgentConfig } from "../shared/types.js";

const nonBlank = z.string().trim().min(1);
const reasoningEffortSchema = z.enum([
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none",
]);
const modelSettingsSchema = z
  .object({
    model: nonBlank,
    temperature: z.number().min(0).max(2).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    maxOutputTokens: z.number().int().positive().optional(),
  })
  .strict();

const reviewerSchema = modelSettingsSchema
  .extend({
    id: z
      .string()
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        "must contain lowercase letters, numbers, and single hyphens only",
      ),
    name: nonBlank,
    focus: nonBlank,
  })
  .strict();

const councilConfigSchema = z
  .object({
    version: z.literal(1),
    designer: modelSettingsSchema,
    reviewers: z.array(reviewerSchema).min(1, "configure at least one reviewer"),
    adjudicator: modelSettingsSchema,
    verifier: modelSettingsSchema,
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    config.reviewers.forEach((reviewer, index) => {
      if (seen.has(reviewer.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reviewers", index, "id"],
          message: `duplicate reviewer id ${JSON.stringify(reviewer.id)}`,
        });
      }
      seen.add(reviewer.id);
    });
  });

export type CouncilConfig = z.infer<typeof councilConfigSchema>;

export class CouncilConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CouncilConfigError";
  }
}

export async function loadCouncilConfig(filePath: string): Promise<CouncilConfig> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (cause) {
    throw new CouncilConfigError(`Could not read council configuration at ${filePath}`, {
      cause,
    });
  }
  return parseCouncilConfig(source, filePath);
}

export function parseCouncilConfig(
  source: string,
  sourceName = "council configuration",
): CouncilConfig {
  const normalizedSource = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const errors: ParseError[] = [];
  const input = parse(normalizedSource, errors, {
    allowTrailingComma: false,
    disallowComments: false,
    allowEmptyContent: false,
  }) as unknown;
  if (errors.length > 0) {
    const details = errors.map((error) => formatParseError(normalizedSource, error)).join("; ");
    throw new CouncilConfigError(`Invalid JSONC in ${sourceName}: ${details}`);
  }

  const result = councilConfigSchema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${formatPath(issue.path)}: ${issue.message}`)
      .join("; ");
    throw new CouncilConfigError(`Invalid council configuration in ${sourceName}: ${details}`);
  }
  return result.data;
}

export function createAgentsFromConfig(config: CouncilConfig): AgentConfig[] {
  return [
    createAgent(
      "designer-primary",
      "Primary designer",
      "designer",
      config.designer,
      "Reason concretely and produce a complete implementation-useful design.",
    ),
    ...config.reviewers.map((reviewer) => ({
      ...createAgent(
        `reviewer-${reviewer.id}`,
        reviewer.name,
        "reviewer",
        reviewer,
        "Review independently and report concrete, actionable findings.",
      ),
      mandate: reviewer.focus,
    })),
    createAgent(
      "adjudicator-primary",
      "Review synthesizer",
      "adjudicator",
      config.adjudicator,
      "Preserve disagreements and do not erase dissent while synthesizing reviews.",
    ),
    createAgent(
      "verifier-primary",
      "Revision verifier",
      "verifier",
      config.verifier,
      "Compare revisions rigorously and do not approve based on polish alone.",
    ),
  ];
}

function createAgent(
  idPrefix: string,
  name: string,
  role: AgentConfig["role"],
  settings: CouncilConfig["designer"],
  systemPrompt: string,
): AgentConfig {
  return {
    id: `${idPrefix}-${configurationDigest({ name, role, ...settings })}`,
    name,
    role,
    model: { provider: "openrouter", model: settings.model },
    systemPrompt,
    ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
    ...(settings.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: settings.reasoningEffort }),
    ...(settings.maxOutputTokens
      ? { maxOutputTokens: settings.maxOutputTokens }
      : {}),
    metadata: {},
  };
}

function configurationDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 10);
}

function formatPath(path: Array<string | number>): string {
  return path.length === 0 ? "configuration" : path.join(".");
}

function formatParseError(source: string, error: ParseError): string {
  const precedingLines = source.slice(0, error.offset).split(/\r\n|\r|\n/);
  const line = precedingLines.length;
  const column = (precedingLines.at(-1)?.length ?? 0) + 1;
  return `${printParseErrorCode(error.error)} at line ${line}, column ${column}`;
}
