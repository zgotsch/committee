import type { AgentConfig, ModelProvider } from "../../shared/types.js";

export class AgentRegistry {
  private readonly agents: Map<string, AgentConfig>;

  constructor(agents: Iterable<AgentConfig>) {
    this.agents = new Map(Array.from(agents, (agent) => [agent.id, agent]));
  }

  get(agentId: string): AgentConfig {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Agent configuration ${agentId} was not found`);
    return agent;
  }

  list(): AgentConfig[] {
    return [...this.agents.values()];
  }
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ModelProvider>();

  constructor(providers: Iterable<readonly [string, ModelProvider]>) {
    for (const [name, provider] of providers) this.providers.set(name, provider);
  }

  get(providerName: string): ModelProvider {
    const provider = this.providers.get(providerName);
    if (!provider) throw new Error(`Model provider ${providerName} was not configured`);
    return provider;
  }
}
