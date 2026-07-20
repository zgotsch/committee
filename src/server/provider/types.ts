import type { ReasoningEffort } from "../../shared/types.js";

export type JsonSchema = Record<string, unknown>;

export interface ModelMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GenerateRequest<TControl = undefined> {
  model: string;
  systemPrompt: string;
  messages: ModelMessage[];
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  controlSchema?: JsonSchema;
  abortSignal?: AbortSignal;
}

export interface GenerateResponse<TControl = undefined> {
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
  warnings?: string[];
}

export interface ModelProvider {
  generate<TControl = undefined>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>>;
}

export interface ProviderErrorDetails {
  status?: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  providerRequestId?: string;
}

export class ModelProviderError extends Error {
  readonly details: ProviderErrorDetails;

  constructor(message: string, details: ProviderErrorDetails, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelProviderError";
    this.details = details;
  }
}
