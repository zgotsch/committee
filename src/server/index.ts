import "dotenv/config";

import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express, { type Express } from "express";
import { CouncilService, councilApiErrorHandler, createCouncilApiRouter } from "./api/index.js";
import { createAgentsFromConfig, loadCouncilConfig } from "./councilConfig.js";
import { ManualCouncilOrchestrator, ProviderRegistry } from "./orchestrator/index.js";
import { OpenRouterProvider } from "./provider/index.js";
import { JsonCouncilStore } from "./store/index.js";

export interface CouncilApplication {
  app: Express;
  store: JsonCouncilStore;
}

export async function createCouncilApplication(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CouncilApplication> {
  const councilConfig = await loadCouncilConfig(
    env.COUNCIL_CONFIG_FILE || join(process.cwd(), "config", "council.jsonc"),
  );
  const store = new JsonCouncilStore({
    filePath: env.COUNCIL_DATA_FILE || join(process.cwd(), "data", "council.json"),
  });
  await store.initialize();

  const provider = new OpenRouterProvider({
    ...(env.OPENROUTER_API_KEY ? { apiKey: env.OPENROUTER_API_KEY } : {}),
    ...(env.OPENROUTER_BASE_URL ? { baseUrl: env.OPENROUTER_BASE_URL } : {}),
    ...(env.OPENROUTER_APP_URL ? { appUrl: env.OPENROUTER_APP_URL } : {}),
    appName: env.OPENROUTER_APP_NAME || "Multi-Model Design Council",
  });
  const orchestrator = new ManualCouncilOrchestrator(
    store,
    new ProviderRegistry([["openrouter", provider]]),
  );
  const service = new CouncilService(store, orchestrator);
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: env.COUNCIL_JSON_LIMIT || "1mb" }));
  app.get("/api/health", (_request, response) => response.json({ status: "ok" }));
  app.use(
    "/api",
    createCouncilApiRouter({
      service,
      defaultAgents: createAgentsFromConfig(councilConfig),
      defaultUserId: env.COUNCIL_USER_ID || "local-user",
      defaultUserDisplayName: env.COUNCIL_USER_DISPLAY_NAME || "You",
    }),
  );
  app.use("/api", (_request, response) => {
    response.status(404).json({
      error: { code: "not_found", message: "API endpoint was not found" },
    });
  });

  if (env.NODE_ENV === "production") {
    const clientDirectory = join(process.cwd(), "dist", "client");
    app.use(express.static(clientDirectory));
    app.get(/.*/, (request, response, next) => {
      if (!request.accepts("html")) return next();
      const entrypoint = join(clientDirectory, "index.html");
      if (!existsSync(entrypoint)) return next();
      response.sendFile(entrypoint);
    });
  }

  app.use(councilApiErrorHandler);
  return { app, store };
}

export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<Server> {
  const { app } = await createCouncilApplication(env);
  const port = parsePort(env.PORT);
  const host = env.HOST || "127.0.0.1";
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // No configuration values are logged; in particular, provider credentials stay server-only.
  console.log(`Design Council listening on http://${host}:${port}`);
  installGracefulShutdown(server);
  return server;
}

function installGracefulShutdown(server: Server): void {
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    server.close((error) => {
      if (error) {
        console.error("Failed to stop the Design Council server cleanly");
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

function parsePort(value: string | undefined): number {
  const port = Number(value ?? 3000);
  return Number.isSafeInteger(port) && port >= 0 && port <= 65_535 ? port : 3000;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startServer().catch((error: unknown) => {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    console.error(`Design Council failed to start${detail}`);
    process.exitCode = 1;
  });
}
