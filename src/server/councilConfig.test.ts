import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CouncilConfigError,
  createAgentsFromConfig,
  loadCouncilConfig,
  parseCouncilConfig,
} from "./councilConfig.js";

const VALID_CONFIG = `{
  // Role configuration is intentionally declarative.
  "version": 1,
  "designer": {
    "model": "openai/designer",
    "reasoningEffort": "xhigh"
  },
  "reviewers": [
    {
      "id": "correctness",
      "name": "Correctness",
      "model": "anthropic/reviewer",
      "focus": "Check https://example.test/spec/* literally */ and invariants.",
      "temperature": 0.2
    },
    /* Adding an entry adds an independent reviewer. */
    {
      "id": "operations",
      "name": "Operations",
      "model": "google/reviewer",
      "focus": "Check recovery and // literal delimiters in strings.",
      "temperature": 0.1,
      "maxOutputTokens": 4096
    }
  ],
  "adjudicator": {
    "model": "openai/adjudicator",
    "temperature": 0
  },
  "verifier": {
    "model": "openai/verifier",
    "temperature": 0
  }
}`;

describe("council JSONC configuration", () => {
  it("removes comments without changing comment-like text inside strings", () => {
    const parsed = parseCouncilConfig(
      VALID_CONFIG.replace(
        '"model": "openai/designer"',
        '"model": "https://example.test/a/*b*/" /* model-like test value */',
      ),
    );

    expect(parsed.designer.model).toBe("https://example.test/a/*b*/");
  });

  it("uses the reviewer array as the council topology and maps focus to mandates", () => {
    const config = parseCouncilConfig(VALID_CONFIG, "test-council.jsonc");
    const agents = createAgentsFromConfig(config);
    const reviewers = agents.filter((agent) => agent.role === "reviewer");

    expect(reviewers).toHaveLength(2);
    expect(reviewers).toMatchObject([
      {
        name: "Correctness",
        model: { provider: "openrouter", model: "anthropic/reviewer" },
        mandate: "Check https://example.test/spec/* literally */ and invariants.",
      },
      {
        name: "Operations",
        model: { provider: "openrouter", model: "google/reviewer" },
        mandate: "Check recovery and // literal delimiters in strings.",
        maxOutputTokens: 4096,
      },
    ]);
    expect(agents.map((agent) => agent.role)).toEqual([
      "designer",
      "reviewer",
      "reviewer",
      "adjudicator",
      "verifier",
    ]);
    expect(agents[0]).toMatchObject({ reasoningEffort: "xhigh" });
  });

  it("rejects duplicate reviewer identities with a configuration path", () => {
    const duplicate = VALID_CONFIG.replace('"id": "operations"', '"id": "correctness"');

    expect(() => parseCouncilConfig(duplicate, "duplicate.jsonc")).toThrowError(
      /reviewers\.1\.id: duplicate reviewer id "correctness"/,
    );
  });

  it("rejects trailing commas and unterminated block comments", () => {
    expect(() => parseCouncilConfig('{"version": 1,}', "trailing.jsonc")).toThrowError(
      CouncilConfigError,
    );
    expect(() => parseCouncilConfig('{"version": 1} /*', "comment.jsonc")).toThrowError(
      /UnexpectedEndOfComment/,
    );
  });

  it("ships the configured eight-reviewer model and effort assignments", async () => {
    const config = await loadCouncilConfig(
      join(process.cwd(), "config", "council.jsonc"),
    );

    expect(config.designer).toMatchObject({
      model: "anthropic/claude-fable-5",
      reasoningEffort: "xhigh",
    });
    expect(
      config.reviewers.map(({ id, model, reasoningEffort }) => ({
        id,
        model,
        reasoningEffort,
      })),
    ).toEqual([
      {
        id: "correctness-fable",
        model: "anthropic/claude-fable-5",
        reasoningEffort: "high",
      },
      {
        id: "correctness-gpt",
        model: "openai/gpt-5.6-sol",
        reasoningEffort: "xhigh",
      },
      {
        id: "failure-security-gpt",
        model: "openai/gpt-5.6-sol",
        reasoningEffort: "xhigh",
      },
      {
        id: "simplicity-operations-gemini",
        model: "google/gemini-3.5-flash",
        reasoningEffort: "high",
      },
      {
        id: "simplicity-operations-fable",
        model: "anthropic/claude-fable-5",
        reasoningEffort: "high",
      },
      {
        id: "cleanup-altitude-fable",
        model: "anthropic/claude-fable-5",
        reasoningEffort: "high",
      },
      {
        id: "cleanup-altitude-kimi",
        model: "moonshotai/kimi-k3",
        reasoningEffort: "max",
      },
      {
        id: "cleanup-altitude-gpt",
        model: "openai/gpt-5.6-sol",
        reasoningEffort: "xhigh",
      },
    ]);
    expect(config.adjudicator).toMatchObject({
      model: "openai/gpt-5.6-sol",
      reasoningEffort: "high",
    });
    expect(config.verifier).toMatchObject({
      model: "anthropic/claude-fable-5",
      reasoningEffort: "xhigh",
    });
    expect(config.reviewers.find(({ id }) => id === "cleanup-altitude-kimi")?.focus)
      .toContain("altitude");
  });
});
