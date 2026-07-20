import { describe, expect, it, vi } from "vitest";
import { OpenRouterProvider } from "./openrouter.js";
import { ModelProviderError } from "./types.js";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

describe("OpenRouterProvider", () => {
  it("defers missing-key failure until inference so the server can start", async () => {
    const provider = new OpenRouterProvider({ apiKey: "" });
    const error = await provider
      .generate({ model: "openai/test", systemPrompt: "S", messages: [] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).details.code).toBe("provider_not_configured");
  });

  it("uses chat completions and parses a native structured prose envelope", async () => {
    let capturedInput: string | URL | Request | undefined;
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedInput = input;
      capturedInit = init;
      return jsonResponse({
        id: "generation-1",
        model: "openai/test",
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify({ body: "# Design", control: { ready: true } }) },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      });
    });
    const provider = new OpenRouterProvider({
      apiKey: "secret-test-key",
      fetch: fetchMock as typeof fetch,
      maxAttempts: 1,
    });

    const result = await provider.generate<{ ready: boolean }>({
      model: "openai/test",
      systemPrompt: "System",
      messages: [{ role: "user", content: "Design it" }],
      reasoningEffort: "xhigh",
      controlSchema: {
        type: "object",
        additionalProperties: false,
        required: ["ready"],
        properties: { ready: { type: "boolean" } },
      },
    });

    expect(result).toMatchObject({
      body: "# Design",
      control: { ready: true },
      providerRequestId: "generation-1",
      usage: { inputTokens: 12, outputTokens: 8 },
    });
    expect(capturedInput).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(capturedInit?.headers).toMatchObject({
      Authorization: "Bearer secret-test-key",
    });
    const payload = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      model: "openai/test",
      reasoning: { effort: "xhigh" },
      response_format: {
        type: "json_schema",
        json_schema: { name: "council_artifact", strict: true },
      },
    });
  });

  it("honors transient retry responses without retrying authentication failures", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { message: "busy" } }, 429, { "retry-after": "0" }))
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
      );
    const provider = new OpenRouterProvider({
      apiKey: "secret-test-key",
      fetch: fetchMock,
      maxAttempts: 2,
      baseRetryDelayMs: 0,
    });

    await expect(
      provider.generate({ model: "openai/test", systemPrompt: "S", messages: [] }),
    ).resolves.toMatchObject({ body: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const authProvider = new OpenRouterProvider({
      apiKey: "secret-test-key",
      fetch: vi.fn(async () =>
        jsonResponse({ error: { message: "bad sk-or-v1-secret-test-key" } }, 401),
      ) as typeof fetch,
      maxAttempts: 3,
    });
    const error = await authProvider
      .generate({ model: "openai/test", systemPrompt: "S", messages: [] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(String((error as Error).message)).not.toContain("secret-test-key");
  });

  it("falls back to a prompted JSON envelope when a model rejects response_format", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: "response_format json_schema is unsupported" } }, 400),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ body: "Review prose", control: { pass: false } }) },
            },
          ],
        }),
      );
    const provider = new OpenRouterProvider({
      apiKey: "secret-test-key",
      fetch: fetchMock,
      maxAttempts: 1,
    });

    const result = await provider.generate<{ pass: boolean }>({
      model: "openai/test",
      systemPrompt: "S",
      messages: [{ role: "user", content: "Review" }],
      controlSchema: { type: "object" },
    });

    expect(result).toMatchObject({ body: "Review prose", control: { pass: false } });
    expect(result.warnings).toHaveLength(1);
    const secondPayload = JSON.parse(
      String((fetchMock.mock.calls[1]![1] as RequestInit).body),
    ) as Record<string, unknown>;
    expect(secondPayload).not.toHaveProperty("response_format");
  });
});
