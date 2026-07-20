import { randomUUID } from "node:crypto";
import { Router, type ErrorRequestHandler } from "express";
import { z } from "zod";
import type {
  AgentConfig,
  CreateSessionInput,
  HumanMessageControl,
  HumanMessageIntent,
  PlannedAction,
  SessionSettings,
} from "../../shared/types.js";
import { DomainError, ValidationError } from "../../shared/errors.js";
import { CouncilService } from "./service.js";

const nonBlank = z.string().trim().min(1);

const createSessionSchema = z.object({
  title: nonBlank,
  startingPoint: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("brief"), body: nonBlank }),
    z.object({ kind: z.literal("design"), body: nonBlank }),
  ]),
  orchestrationMode: z.enum(["manual", "assisted", "automatic"]).default("manual"),
});

const humanMessageSchema = z.object({
  body: nonBlank,
  referencedArtifactIds: z.array(nonBlank).default([]),
  authoritative: z.boolean().default(false),
  intent: z.string().optional(),
  expectedSessionVersion: z.number().int().nonnegative().optional(),
});

const acceptSchema = z.object({
  designArtifactId: nonBlank,
  note: z.string().optional(),
  expectedSessionVersion: z.number().int().nonnegative().optional(),
  idempotencyKey: nonBlank.optional(),
});

const startRunSchema = z.object({
  sessionId: nonBlank,
  expectedSessionVersion: z.number().int().nonnegative().optional(),
  idempotencyKey: nonBlank.optional(),
  requestedByParticipantId: nonBlank.optional(),
  action: z.discriminatedUnion("type", [
    z.object({ type: z.literal("produce-design"), instruction: nonBlank, branchId: nonBlank.optional() }),
    z.object({ type: z.literal("review-design"), designArtifactId: nonBlank, reviewerAgentIds: z.array(nonBlank).min(1) }),
    z.object({
      type: z.literal("revise-design"),
      designArtifactId: nonBlank,
      instruction: nonBlank,
      includeReviewArtifactIds: z.array(nonBlank).optional(),
      includeHumanArtifactIds: z.array(nonBlank).optional(),
      includeReviewSummaryArtifactId: nonBlank.optional(),
    }),
    z.object({ type: z.literal("ask-designer"), designArtifactId: nonBlank, question: nonBlank }),
    z.object({ type: z.literal("ask-reviewer"), reviewArtifactId: nonBlank, question: nonBlank }),
    z.object({
      type: z.literal("summarize-reviews"),
      designArtifactId: nonBlank,
      reviewArtifactIds: z.array(nonBlank).min(1),
    }),
    z.object({ type: z.literal("verify-design"), designArtifactId: nonBlank }),
    z.object({ type: z.literal("produce-alternative"), fromBriefArtifactId: nonBlank, name: nonBlank, instruction: nonBlank }),
  ]),
});

export interface CouncilApiOptions {
  service: CouncilService;
  defaultAgents: AgentConfig[];
  defaultUserId?: string;
  defaultUserDisplayName?: string;
}

export function createCouncilApiRouter(options: CouncilApiOptions): Router {
  const router = Router();
  const defaultUserId = options.defaultUserId ?? "local-user";

  router.get("/sessions", async (_request, response, next) => {
    try {
      response.json(await options.service.sessions.list());
    } catch (error) {
      next(error);
    }
  });

  router.post("/sessions", async (request, response, next) => {
    try {
      const body = createSessionSchema.parse(request.body);
      const agents = options.defaultAgents;
      const input: CreateSessionInput = {
        title: body.title,
        startingPoint: body.startingPoint,
        createdByUserId: defaultUserId,
        ...(options.defaultUserDisplayName ? { createdByDisplayName: options.defaultUserDisplayName } : {}),
        agents,
        settings: sessionSettings(agents, body.orchestrationMode),
      };
      response.status(201).json(await options.service.sessions.create(input));
    } catch (error) {
      next(error);
    }
  });

  router.get("/sessions/:sessionId", async (request, response, next) => {
    try {
      response.json(await options.service.sessions.get(requiredParam(request.params.sessionId, "sessionId")));
    } catch (error) {
      next(error);
    }
  });

  router.post("/sessions/:sessionId/messages", async (request, response, next) => {
    try {
      const body = humanMessageSchema.parse(request.body);
      const intent = normalizeIntent(body.intent);
      const control: HumanMessageControl = {
        intents: [intent],
        referencedArtifactIds: body.referencedArtifactIds,
        changesAuthoritativeRequirements: body.authoritative || intent === "extend-brief" || intent === "correct-assumption",
        likelyInvalidatesCurrentReviews: body.authoritative || intent === "correct-assumption",
      };
      const artifact = await options.service.sessions.addHumanMessage(
        requiredParam(request.params.sessionId, "sessionId"),
        {
          body: body.body,
          referencedArtifactIds: body.referencedArtifactIds,
          control,
          ...(body.expectedSessionVersion === undefined ? {} : { expectedSessionVersion: body.expectedSessionVersion }),
        },
      );
      response.status(201).json(artifact);
    } catch (error) {
      next(error);
    }
  });

  router.post("/sessions/:sessionId/accept", async (request, response, next) => {
    try {
      const body = acceptSchema.parse(request.body);
      const artifact = await options.service.sessions.acceptDesign(
        requiredParam(request.params.sessionId, "sessionId"),
        {
          designArtifactId: body.designArtifactId,
          ...(body.note === undefined ? {} : { note: body.note }),
          ...(body.expectedSessionVersion === undefined ? {} : { expectedSessionVersion: body.expectedSessionVersion }),
          idempotencyKey: body.idempotencyKey ?? randomUUID(),
        },
      );
      response.json({ artifact });
    } catch (error) {
      next(error);
    }
  });

  router.post("/runs", async (request, response, next) => {
    try {
      const body = startRunSchema.parse(request.body);
      const session = await options.service.sessions.get(body.sessionId);
      const run = await options.service.runs.enqueue({
        sessionId: body.sessionId,
        action: withoutUndefined(body.action) as PlannedAction,
        requestedByParticipantId: body.requestedByParticipantId ?? `user:${session.session.createdByUserId}`,
        idempotencyKey: body.idempotencyKey ?? randomUUID(),
        ...(body.expectedSessionVersion === undefined ? {} : { expectedSessionVersion: body.expectedSessionVersion }),
      });
      response.status(202).json(run);
    } catch (error) {
      next(error);
    }
  });

  router.get("/runs/:runId", async (request, response, next) => {
    try {
      response.json(await options.service.runs.get(requiredParam(request.params.runId, "runId")));
    } catch (error) {
      next(error);
    }
  });

  router.post("/runs/:runId/cancel", async (request, response, next) => {
    try {
      response.json(await options.service.runs.cancel(requiredParam(request.params.runId, "runId")));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/runs/:runId/model-calls/:modelCallId/retry",
    async (request, response, next) => {
      try {
        const result = await options.service.runs.retryModelCall(
          requiredParam(request.params.runId, "runId"),
          requiredParam(request.params.modelCallId, "modelCallId"),
        );
        response.status(202).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/runs/:runId/model-calls/:modelCallId/abort",
    async (request, response, next) => {
      try {
        response.json(
          await options.service.runs.abortModelCall(
            requiredParam(request.params.runId, "runId"),
            requiredParam(request.params.modelCallId, "modelCallId"),
          ),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.get("/artifacts/:artifactId", async (request, response, next) => {
    try {
      response.json(await options.service.artifacts.get(requiredParam(request.params.artifactId, "artifactId")));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export const councilApiErrorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  if (error instanceof z.ZodError) {
    response.status(400).json({
      error: { code: "validation_error", message: "Invalid request", details: error.flatten() },
    });
    return;
  }
  if (error instanceof DomainError) {
    response.status(error.status).json({
      error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
    });
    return;
  }
  const message = error instanceof Error ? error.message : "Unexpected server error";
  response.status(500).json({ error: { code: "internal_error", message: redactSecrets(message) } });
};

function sessionSettings(agents: AgentConfig[], orchestrationMode: SessionSettings["orchestrationMode"]): Partial<SessionSettings> {
  const designer = agents.find((agent) => agent.role === "designer");
  if (!designer) throw new ValidationError("No designer agent is configured");
  const adjudicator = agents.find((agent) => agent.role === "adjudicator" || agent.role === "summarizer");
  const verifier = agents.find((agent) => agent.role === "verifier");
  return {
    orchestrationMode,
    defaultDesignerAgentId: designer.id,
    defaultReviewerAgentIds: agents.filter((agent) => agent.role === "reviewer").map((agent) => agent.id),
    ...(adjudicator ? { defaultAdjudicatorAgentId: adjudicator.id } : {}),
    ...(verifier ? { defaultVerifierAgentId: verifier.id } : {}),
  };
}

function normalizeIntent(value?: string): HumanMessageIntent {
  const allowed: HumanMessageIntent[] = [
    "extend-brief",
    "correct-assumption",
    "answer-question",
    "request-explanation",
    "request-revision",
    "request-review",
    "request-alternative",
    "accept-design",
    "reject-design",
    "general-discussion",
  ];
  return allowed.includes(value as HumanMessageIntent)
    ? (value as HumanMessageIntent)
    : "general-discussion";
}

function requiredParam(value: string | undefined, name: string): string {
  if (!value) throw new ValidationError(`Missing ${name}`);
  return value;
}

function redactSecrets(message: string): string {
  return message.replace(/(?:sk-or-v1-|Bearer\s+)[A-Za-z0-9._-]+/gi, "[redacted]");
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as Partial<T>;
}
