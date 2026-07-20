import "dotenv/config";

import { pathToFileURL } from "node:url";
import { concurrently } from "concurrently";
import { resolveDevOptions } from "./devOptions.js";

export async function runDev(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const { webPort, apiPort } = resolveDevOptions(args, env);
  const childEnv = {
    ...env,
    PORT: String(apiPort),
    COUNCIL_WEB_PORT: String(webPort),
    COUNCIL_API_PORT: String(apiPort),
  };

  console.log(`Starting Design Council at http://127.0.0.1:${webPort}`);
  console.log(`Proxying API requests to http://127.0.0.1:${apiPort}`);

  const { result } = concurrently(
    [
      {
        command: "tsx watch src/server/index.ts",
        name: "api",
        env: childEnv,
      },
      {
        command: "vite",
        name: "web",
        env: childEnv,
      },
    ],
    {
      killOthersOn: ["failure", "success"],
      prefix: "name",
    },
  );

  await result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runDev().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : "unknown error";
    console.error(`Unable to start development servers: ${detail}`);
    process.exitCode = 1;
  });
}
