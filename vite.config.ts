import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { DEFAULT_API_PORT, DEFAULT_WEB_PORT, parsePort } from "./src/server/devOptions.js";

export default defineConfig(() => {
  const webPort = parsePort(
    process.env.COUNCIL_WEB_PORT ?? String(DEFAULT_WEB_PORT),
    "COUNCIL_WEB_PORT",
  );
  const apiPort = parsePort(
    process.env.COUNCIL_API_PORT ?? process.env.PORT ?? String(DEFAULT_API_PORT),
    "COUNCIL_API_PORT",
  );

  return {
    plugins: [react()],
    server: {
      host: process.env.HOST ?? "127.0.0.1",
      port: webPort,
      strictPort: true,
      proxy: {
        "/api": `http://127.0.0.1:${apiPort}`,
      },
    },
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
    },
  };
});
