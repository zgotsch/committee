# Multi-Model Design Council

An artifact-centered workspace for producing, independently reviewing, revising, and explicitly accepting technical designs. The implementation follows the constrained manual V1 in [`design.md`](./design.md): Markdown is canonical, artifacts are immutable, reviews target exact design versions, and every model call retains its exact context and execution metadata.

## Run locally

Requirements: Node.js 20+ and an [OpenRouter](https://openrouter.ai/) API key.

```bash
npm install
cp .env.example .env
# Set OPENROUTER_API_KEY in .env
npm run dev
```

Open `http://127.0.0.1:5173`. The API listens on `http://127.0.0.1:3000`.

To choose the browser-facing port from the run command:

```bash
npm run dev -- --port 4100
```

That serves the app at `http://127.0.0.1:4100` and derives `4101` as the API port. Use `--api-port` when both ports need to be explicit:

```bash
npm run dev -- --port 4100 --api-port 5100
```

Without `--port`, the app keeps the default port `5173` and the API uses `PORT` from `.env` (default `3000`). The command fails instead of silently switching ports when either requested port is occupied.

The app can start and sessions can be created without a key. Inference runs then fail safely with `provider_not_configured`, leaving the previous design intact.

## What is implemented

- Immutable sessions, artifacts, typed links, branches, projections, runs, model calls, and context snapshots
- Manual initial-design, parallel-review, revision, targeted follow-up, review-summary, verification, alternative-branch, cancellation, and acceptance workflows
- Session creation from either an initial brief or a human-authored design V1
- Attributed design and reviewer Q&A threads; reviewer clarifications are frozen into synthesis and invalidate older summaries
- A review-desk synthesis panel that aggregates recommendation/blocker signals, freezes the exact current review set for adjudication, and presents explicit revise, follow-up, or accept decisions
- A JSONC-configured council whose reviewer array determines reviewer count, model, name, and focus
- Parallel review commits with partial-success handling, same-run retry of only the failed reviewer, and per-attempt abort/recovery for live or orphaned retries
- Human amendments at any point, stale review detection, and superseded-output retention
- OpenRouter structured control output with prose preservation, schema fallback, bounded transient retries, usage metadata, and secret-safe errors
- Editorial React workspace for design versions, branches, reviews, human feedback, run diagnostics, token/cost/latency data, and exact context inspection

Council composition lives in [`config/council.jsonc`](./config/council.jsonc). Add or remove reviewer entries to change the reviewer count; each entry declares its model and independent review focus. The designer, adjudicator, verifier, reasoning effort, optional temperatures, and optional per-agent output limits are configured there as well. Comments are supported, but the file otherwise uses strict JSON syntax (including no trailing commas). Set `COUNCIL_CONFIG_FILE` only when a deployment should load a different file.

Environment variables are reserved for secrets and deployment wiring. See [`.env.example`](./.env.example) for those settings.

## Persistence boundary

`CouncilStore` is the stable persistence interface. This repository ships an atomic, serialized JSON-file adapter at `data/council.json` so the V1 is self-contained and easy to run. It preserves the domain invariants and uses temp-file-plus-rename commits, but it is intentionally single-process. A multi-instance production deployment should implement the same interface over Postgres and move artifact/output commits into database transactions, as described in `design.md`.

## Commands

```bash
npm run dev -- --port 4100  # API and Vite client with live reload
npm run typecheck  # strict server and client TypeScript checks
npm test           # store, orchestration, and OpenRouter gateway scenarios
npm run build      # typecheck and create dist/client
```

For production, build first and run the server with `NODE_ENV=production npm start`; Express serves the generated client and API from one process.

## Architecture

```text
React client
    -> Express API
        -> ManualCouncilOrchestrator
            -> deterministic context builder
            -> OpenRouter provider gateway
            -> CouncilStore
                -> atomic JSON adapter
```

The control plane is structured; artifact content remains Markdown. Automatic routing, open-ended agent conversation, semantic retrieval, and external tools are intentionally outside this V1.
