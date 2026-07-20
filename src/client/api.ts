import type {
  Artifact,
  CreateSessionInput,
  DesignSession,
  ModelCall,
  Run,
  RunDetails,
  SessionListItem,
  SessionView,
  StartRunInput,
} from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();

  if (!response.ok) {
    const message = (() => {
      if (typeof payload !== "object" || !payload) return `Request failed (${response.status})`;
      if ("message" in payload) return String(payload.message);
      if ("error" in payload && typeof payload.error === "object" && payload.error && "message" in payload.error) {
        return String(payload.error.message);
      }
      return `Request failed (${response.status})`;
    })();
    throw new ApiError(message, response.status, payload);
  }

  return payload as T;
}

function unwrapList<T>(payload: T[] | { items?: T[]; sessions?: T[] }): T[] {
  if (Array.isArray(payload)) return payload;
  return payload.items ?? payload.sessions ?? [];
}

export const councilApi = {
  async listSessions(): Promise<SessionListItem[]> {
    return unwrapList(await request<SessionListItem[] | { items?: SessionListItem[]; sessions?: SessionListItem[] }>("/api/sessions"));
  },

  createSession(input: CreateSessionInput): Promise<DesignSession> {
    return request("/api/sessions", { method: "POST", body: JSON.stringify(input) });
  },

  getSession(sessionId: string): Promise<SessionView> {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}`);
  },

  addHumanMessage(
    sessionId: string,
    input: {
      body: string;
      referencedArtifactIds: string[];
      authoritative?: boolean;
      intent?: string;
      expectedSessionVersion?: number;
    },
  ): Promise<Artifact> {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  acceptDesign(sessionId: string, designArtifactId: string, note?: string, expectedSessionVersion?: number): Promise<void> {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/accept`, {
      method: "POST",
      body: JSON.stringify({ designArtifactId, note, expectedSessionVersion }),
    });
  },

  startRun(input: StartRunInput): Promise<Run> {
    return request("/api/runs", { method: "POST", body: JSON.stringify(input) });
  },

  cancelRun(runId: string): Promise<void> {
    return request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
  },

  retryModelCall(runId: string, modelCallId: string): Promise<{ run: Run; modelCall: ModelCall }> {
    return request(
      `/api/runs/${encodeURIComponent(runId)}/model-calls/${encodeURIComponent(modelCallId)}/retry`,
      { method: "POST" },
    );
  },

  abortModelCall(runId: string, modelCallId: string): Promise<{ run: Run; modelCall: ModelCall }> {
    return request(
      `/api/runs/${encodeURIComponent(runId)}/model-calls/${encodeURIComponent(modelCallId)}/abort`,
      { method: "POST" },
    );
  },

  getRun(runId: string): Promise<RunDetails> {
    return request(`/api/runs/${encodeURIComponent(runId)}`);
  },
};
