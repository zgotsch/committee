import type {
  GenerateRequest,
  GenerateResponse,
  ModelProvider,
} from "./types.js";

export type FakeResponseResolver = (
  request: GenerateRequest<unknown>,
) => GenerateResponse<unknown> | Promise<GenerateResponse<unknown>>;

export class FakeModelProvider implements ModelProvider {
  readonly requests: GenerateRequest<unknown>[] = [];

  constructor(private readonly resolver: FakeResponseResolver) {}

  async generate<TControl = undefined>(
    request: GenerateRequest<TControl>,
  ): Promise<GenerateResponse<TControl>> {
    this.requests.push(request as GenerateRequest<unknown>);
    return (await this.resolver(
      request as GenerateRequest<unknown>,
    )) as GenerateResponse<TControl>;
  }
}
