import {
  type GenerateRequest,
  type GenerateResponse,
  type JsonSchema,
  type ModelProvider,
  ModelProviderError,
} from "./types.js";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MAX_ATTEMPTS = 3;
const TRANSIENT_STATUS_CODES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

interface OpenRouterProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  appUrl?: string;
  appName?: string;
  fetch?: typeof globalThis.fetch;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  structuredOutputs?: boolean;
}

interface OpenRouterChoice {
  finish_reason?: string | null;
  error?: { code?: string | number; message?: string };
  message?: {
    content?: string | Array<{ type?: string; text?: string }> | null;
  };
}

type OpenRouterContent =
  | string
  | Array<{ type?: string; text?: string }>
  | null
  | undefined;

interface OpenRouterResponse {
  id?: string;
  model?: string;
  choices?: OpenRouterChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    reasoning_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { code?: string | number; message?: string };
}

interface StructuredEnvelope<TControl> {
  body: string;
  control: TControl;
}

export class OpenRouterProvider implements ModelProvider {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly appUrl: string | undefined;
  private readonly appName: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly structuredOutputs: boolean;

  constructor(options: OpenRouterProviderOptions = {}) {
    const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.appUrl = options.appUrl;
    this.appName = options.appName;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseRetryDelayMs = Math.max(0, options.baseRetryDelayMs ?? 250);
    this.structuredOutputs = options.structuredOutputs ?? true;
  }

  async generate<TControl = undefined>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>> {
    if (!this.apiKey) {
      throw new ModelProviderError("OpenRouter is not configured", {
        code: "provider_not_configured",
        retryable: false,
      });
    }
    const useStructuredOutput = Boolean(request.controlSchema && this.structuredOutputs);

    try {
      return await this.dispatch<TControl>(request, useStructuredOutput);
    } catch (error) {
      if (!useStructuredOutput || !isUnsupportedStructuredOutput(error)) {
        throw error;
      }

      const fallback = await this.dispatch<TControl>(
        withStructuredFallbackInstruction(request),
        false,
      );
      const parsed = parseFallbackEnvelope<TControl>(fallback.body);
      if (!parsed) {
        return {
          ...fallback,
          warnings: [
            ...(fallback.warnings ?? []),
            "The selected model did not return parseable structured control metadata.",
          ],
        };
      }

      return {
        ...fallback,
        body: parsed.body,
        control: parsed.control,
        warnings: [
          ...(fallback.warnings ?? []),
          "The selected model does not support native structured output; control metadata used the prompt fallback.",
        ],
      };
    }
  }

  private async dispatch<TControl>(
    request: GenerateRequest<TControl>,
    structured: boolean,
  ): Promise<GenerateResponse<TControl>> {
    const payload = buildPayload(request, structured);
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(payload),
          ...(request.abortSignal ? { signal: request.abortSignal } : {}),
        });

        const providerRequestId = response.headers.get("x-request-id") ?? undefined;
        if (!response.ok) {
          const responseBody = await readJson(response);
          const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
          const error = responseError(response.status, responseBody, {
            ...(providerRequestId ? { providerRequestId } : {}),
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          });
          if (error.details.retryable && attempt < this.maxAttempts) {
            await waitBeforeRetry(
              retryAfterMs ?? this.baseRetryDelayMs * 2 ** (attempt - 1),
              request.abortSignal,
            );
            continue;
          }
          throw error;
        }

        const body = (await readJson(response)) as OpenRouterResponse;
        const resolvedProviderRequestId = body.id ?? providerRequestId;
        if (body.error) {
          const providerStatus = numericStatus(body.error.code);
          throw new ModelProviderError(safeProviderMessage(body.error.message), {
            code: String(body.error.code ?? "provider_error"),
            retryable: providerStatus ? TRANSIENT_STATUS_CODES.has(providerStatus) : false,
            ...(providerStatus ? { status: providerStatus } : {}),
            ...(resolvedProviderRequestId
              ? { providerRequestId: resolvedProviderRequestId }
              : {}),
          });
        }

        const choice = body.choices?.[0];
        if (!choice) {
          throw new ModelProviderError("OpenRouter returned no completion choice", {
            code: "empty_response",
            retryable: false,
            ...(resolvedProviderRequestId
              ? { providerRequestId: resolvedProviderRequestId }
              : {}),
          });
        }
        if (choice.error || choice.finish_reason === "error") {
          const providerStatus = numericStatus(choice.error?.code);
          throw new ModelProviderError(safeProviderMessage(choice.error?.message), {
            code: String(choice.error?.code ?? "completion_error"),
            retryable: providerStatus ? TRANSIENT_STATUS_CODES.has(providerStatus) : false,
            ...(providerStatus ? { status: providerStatus } : {}),
            ...(resolvedProviderRequestId
              ? { providerRequestId: resolvedProviderRequestId }
              : {}),
          });
        }

        const content = getTextContent(choice.message?.content);
        if (!content.trim()) {
          throw new ModelProviderError("OpenRouter returned an empty completion", {
            code: "empty_completion",
            retryable: false,
            ...(resolvedProviderRequestId
              ? { providerRequestId: resolvedProviderRequestId }
              : {}),
          });
        }

        const reasoningTokens =
          body.usage?.reasoning_tokens ??
          body.usage?.completion_tokens_details?.reasoning_tokens;
        const common = {
          usage: {
            ...(body.usage?.prompt_tokens === undefined
              ? {}
              : { inputTokens: body.usage.prompt_tokens }),
            ...(body.usage?.completion_tokens === undefined
              ? {}
              : { outputTokens: body.usage.completion_tokens }),
            ...(reasoningTokens === undefined
              ? {}
              : { reasoningTokens }),
          },
          ...(resolvedProviderRequestId
            ? { providerRequestId: resolvedProviderRequestId }
            : {}),
          ...(choice.finish_reason ? { finishReason: choice.finish_reason } : {}),
          rawMetadata: {
            model: body.model,
            latencyMs: Date.now() - startedAt,
          },
        } satisfies Omit<GenerateResponse<TControl>, "body" | "control">;

        if (!structured) {
          return { body: content, ...common };
        }

        try {
          const envelope = parseStructuredEnvelope<TControl>(content);
          return {
            body: envelope.body,
            control: envelope.control,
            ...common,
          };
        } catch {
          return {
            body: recoverStructuredBody(content),
            ...common,
            warnings: [
              "OpenRouter returned usable prose but invalid structured control metadata.",
            ],
          };
        }
      } catch (error) {
        lastError = normalizeFetchError(error, request.abortSignal);
        if (
          lastError instanceof ModelProviderError &&
          lastError.details.retryable &&
          attempt < this.maxAttempts
        ) {
          await waitBeforeRetry(
            lastError.details.retryAfterMs ??
              this.baseRetryDelayMs * 2 ** (attempt - 1),
            request.abortSignal,
          );
          continue;
        }
        throw lastError;
      }
    }

    throw lastError;
  }

  private headers(): Record<string, string> {
    if (!this.apiKey) {
      throw new ModelProviderError("OpenRouter is not configured", {
        code: "provider_not_configured",
        retryable: false,
      });
    }
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      ...(this.appUrl ? { "HTTP-Referer": this.appUrl } : {}),
      ...(this.appName ? { "X-OpenRouter-Title": this.appName } : {}),
    };
  }
}

function buildPayload<TControl>(request: GenerateRequest<TControl>, structured: boolean) {
  return {
    model: request.model,
    messages: [
      { role: "system", content: request.systemPrompt },
      ...request.messages,
    ],
    ...(request.temperature === undefined
      ? {}
      : { temperature: request.temperature }),
    ...(request.reasoningEffort === undefined
      ? {}
      : { reasoning: { effort: request.reasoningEffort } }),
    ...(request.maxOutputTokens === undefined
      ? {}
      : { max_tokens: request.maxOutputTokens }),
    ...(structured && request.controlSchema
      ? {
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "council_artifact",
              strict: true,
              schema: envelopeSchema(request.controlSchema),
            },
          },
        }
      : {}),
  };
}

function envelopeSchema(controlSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["body", "control"],
    properties: {
      body: {
        type: "string",
        description: "The complete canonical Markdown artifact.",
      },
      control: controlSchema,
    },
  };
}

function withStructuredFallbackInstruction<TControl>(
  request: GenerateRequest<TControl>,
): GenerateRequest<TControl> {
  const { controlSchema: _controlSchema, ...requestWithoutSchema } = request;
  return {
    ...requestWithoutSchema,
    messages: [
      ...request.messages,
      {
        role: "user",
        content: [
          "Return the result as one JSON object with exactly two keys:",
          '- "body": the complete Markdown artifact as a JSON string',
          '- "control": an object matching this JSON Schema',
          "",
          JSON.stringify(request.controlSchema),
          "",
          "Do not wrap the JSON object in a Markdown code fence.",
        ].join("\n"),
      },
    ],
  };
}

function parseStructuredEnvelope<TControl>(content: string): StructuredEnvelope<TControl> {
  const parsed = parseJson(content);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { body?: unknown }).body !== "string" ||
    !("control" in parsed)
  ) {
    throw new ModelProviderError("OpenRouter returned invalid structured output", {
      code: "invalid_structured_output",
      retryable: false,
    });
  }
  return parsed as StructuredEnvelope<TControl>;
}

function parseFallbackEnvelope<TControl>(content: string): StructuredEnvelope<TControl> | undefined {
  try {
    return parseStructuredEnvelope<TControl>(content);
  } catch {
    return undefined;
  }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    const fenced = value.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
    if (!fenced) return undefined;
    try {
      return JSON.parse(fenced[1] ?? "");
    } catch {
      return undefined;
    }
  }
}

function recoverStructuredBody(content: string): string {
  const parsed = parseJson(content);
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as { body?: unknown }).body === "string"
  ) {
    return (parsed as { body: string }).body;
  }
  return content;
}

function getTextContent(content: OpenRouterContent): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function responseError(
  status: number,
  responseBody: unknown,
  metadata: { providerRequestId?: string; retryAfterMs?: number },
): ModelProviderError {
  const providerError =
    responseBody && typeof responseBody === "object" && "error" in responseBody
      ? (responseBody as { error?: { code?: string | number; message?: string } }).error
      : undefined;
  return new ModelProviderError(safeProviderMessage(providerError?.message, status), {
    status,
    code: String(providerError?.code ?? `http_${status}`),
    retryable: TRANSIENT_STATUS_CODES.has(status),
    ...(metadata.retryAfterMs === undefined ? {} : { retryAfterMs: metadata.retryAfterMs }),
    ...(metadata.providerRequestId ? { providerRequestId: metadata.providerRequestId } : {}),
  });
}

function safeProviderMessage(message?: string, status?: number): string {
  if (status === 401 || status === 403) return "OpenRouter authentication failed";
  if (!message) return status ? `OpenRouter request failed (${status})` : "OpenRouter request failed";
  return message.replace(/(?:sk-or-v1-|Bearer\s+)[A-Za-z0-9._-]+/gi, "[redacted]");
}

function normalizeFetchError(error: unknown, signal?: AbortSignal): unknown {
  if (error instanceof ModelProviderError) return error;
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
    return new ModelProviderError("Model call was cancelled", {
      code: "cancelled",
      retryable: false,
    });
  }
  if (error instanceof TypeError) {
    return new ModelProviderError("Could not reach OpenRouter", {
      code: "network_error",
      retryable: true,
    }, { cause: error });
  }
  return error;
}

function isUnsupportedStructuredOutput(error: unknown): boolean {
  if (!(error instanceof ModelProviderError) || error.details.status !== 400) return false;
  return /(?:response.?format|json.?schema|structured)/i.test(error.message);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

function numericStatus(value: string | number | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: `OpenRouter returned an invalid response (${response.status})` } };
  }
}

async function waitBeforeRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const complete = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timeout = setTimeout(complete, delayMs);
    const abort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      reject(
        new ModelProviderError("Model call was cancelled", {
          code: "cancelled",
          retryable: false,
        }),
      );
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
  });
}
