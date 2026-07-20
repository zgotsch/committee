export const DEFAULT_WEB_PORT = 5_173;
export const DEFAULT_API_PORT = 3_000;

export interface DevOptions {
  webPort: number;
  apiPort: number;
}

export class DevOptionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevOptionsError";
  }
}

export function parsePort(value: string, source: string): number {
  if (!/^\d+$/.test(value)) {
    throw new DevOptionsError(`${source} must be an integer between 1 and 65535`);
  }

  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new DevOptionsError(`${source} must be an integer between 1 and 65535`);
  }
  return port;
}

export function resolveDevOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DevOptions {
  let webPort: number | undefined;
  let apiPort: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--port" || argument === "--api-port") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new DevOptionsError(`${argument} requires a port number`);
      }
      if (argument === "--port") {
        if (webPort !== undefined) throw new DevOptionsError("--port may only be specified once");
        webPort = parsePort(value, "--port");
      } else {
        if (apiPort !== undefined) {
          throw new DevOptionsError("--api-port may only be specified once");
        }
        apiPort = parsePort(value, "--api-port");
      }
      index += 1;
      continue;
    }

    if (argument?.startsWith("--port=")) {
      if (webPort !== undefined) throw new DevOptionsError("--port may only be specified once");
      webPort = parsePort(argument.slice("--port=".length), "--port");
      continue;
    }

    if (argument?.startsWith("--api-port=")) {
      if (apiPort !== undefined) {
        throw new DevOptionsError("--api-port may only be specified once");
      }
      apiPort = parsePort(argument.slice("--api-port=".length), "--api-port");
      continue;
    }

    throw new DevOptionsError(`unknown argument: ${argument ?? ""}`);
  }

  const resolvedWebPort = webPort ?? DEFAULT_WEB_PORT;
  const resolvedApiPort =
    apiPort ??
    (webPort === undefined
      ? parsePort(env.PORT ?? String(DEFAULT_API_PORT), "PORT")
      : deriveApiPort(webPort));

  if (resolvedWebPort === resolvedApiPort) {
    throw new DevOptionsError("the app and API ports must be different");
  }

  return { webPort: resolvedWebPort, apiPort: resolvedApiPort };
}

function deriveApiPort(webPort: number): number {
  if (webPort === 65_535) {
    throw new DevOptionsError(
      "--port 65535 has no next port for the API; specify --api-port explicitly",
    );
  }
  return webPort + 1;
}
