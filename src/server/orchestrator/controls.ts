import type {
  DesignerControl,
  JsonObject,
  ReviewControl,
  VerificationControl,
} from "../../shared/types.js";

export interface RevisionControl extends DesignerControl {
  revisionNote: string;
}

export const designerControlSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "requiresHumanInput",
    "openQuestions",
    "suggestedReviewFocus",
    "continuationOfCurrentBranch",
  ],
  properties: {
    requiresHumanInput: { type: "boolean" },
    openQuestions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "blocking"],
        properties: {
          question: { type: "string" },
          blocking: { type: "boolean" },
        },
      },
    },
    suggestedReviewFocus: { type: "array", items: { type: "string" } },
    continuationOfCurrentBranch: { type: "boolean" },
  },
};

export const revisionControlSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "requiresHumanInput",
    "openQuestions",
    "suggestedReviewFocus",
    "continuationOfCurrentBranch",
    "revisionNote",
  ],
  properties: {
    ...((designerControlSchema.properties as JsonObject) ?? {}),
    revisionNote: {
      type: "string",
      description: "A concise Markdown account of incorporated and rejected feedback.",
    },
  },
};

export const reviewControlSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "recommendation",
    "hasBlockingConcerns",
    "requiresHumanInput",
    "blockingConcernSummaries",
    "suggestedNextActions",
  ],
  properties: {
    recommendation: {
      type: "string",
      enum: [
        "accept",
        "accept-with-minor-changes",
        "revise",
        "reconsider-fundamentally",
      ],
    },
    hasBlockingConcerns: { type: "boolean" },
    requiresHumanInput: { type: "boolean" },
    blockingConcernSummaries: {
      type: "array",
      items: { type: "string" },
    },
    suggestedNextActions: {
      type: "array",
      items: {
        type: "string",
        enum: [
          "ask-human",
          "revise-design",
          "request-alternative",
          "run-targeted-review",
          "verify",
        ],
      },
    },
  },
};

export const verificationControlSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "passed",
    "unresolvedBlockingConcerns",
    "likelyRegressions",
    "recommendsAnotherReviewRound",
  ],
  properties: {
    passed: { type: "boolean" },
    unresolvedBlockingConcerns: {
      type: "array",
      items: { type: "string" },
    },
    likelyRegressions: { type: "array", items: { type: "string" } },
    recommendsAnotherReviewRound: { type: "boolean" },
  },
};

export function normalizeDesignerControl(value: unknown): {
  control: DesignerControl;
  valid: boolean;
} {
  if (isDesignerControl(value)) return { control: value, valid: true };
  return {
    valid: false,
    control: {
      requiresHumanInput: true,
      openQuestions: [],
      suggestedReviewFocus: [],
      continuationOfCurrentBranch: true,
    },
  };
}

export function normalizeRevisionControl(value: unknown): {
  control: RevisionControl;
  valid: boolean;
} {
  if (
    isDesignerControl(value) &&
    typeof (value as { revisionNote?: unknown }).revisionNote === "string"
  ) {
    return { control: value as RevisionControl, valid: true };
  }
  const designer = normalizeDesignerControl(value).control;
  return {
    valid: false,
    control: {
      ...designer,
      revisionNote:
        "Revision note unavailable because the model did not return valid structured control metadata.",
    },
  };
}

export function normalizeReviewControl(value: unknown): {
  control: ReviewControl;
  valid: boolean;
} {
  if (isReviewControl(value)) return { control: value, valid: true };
  return {
    valid: false,
    control: {
      recommendation: "revise",
      hasBlockingConcerns: false,
      requiresHumanInput: true,
      blockingConcernSummaries: [],
      suggestedNextActions: ["ask-human"],
    },
  };
}

export function normalizeVerificationControl(value: unknown): {
  control: VerificationControl;
  valid: boolean;
} {
  if (isVerificationControl(value)) return { control: value, valid: true };
  return {
    valid: false,
    control: {
      passed: false,
      unresolvedBlockingConcerns: [],
      likelyRegressions: [],
      recommendsAnotherReviewRound: true,
    },
  };
}

function isDesignerControl(value: unknown): value is DesignerControl {
  if (!isRecord(value)) return false;
  return (
    typeof value.requiresHumanInput === "boolean" &&
    Array.isArray(value.openQuestions) &&
    value.openQuestions.every(
      (question) =>
        isRecord(question) &&
        typeof question.question === "string" &&
        typeof question.blocking === "boolean",
    ) &&
    isStringArray(value.suggestedReviewFocus) &&
    typeof value.continuationOfCurrentBranch === "boolean"
  );
}

function isReviewControl(value: unknown): value is ReviewControl {
  if (!isRecord(value)) return false;
  return (
    [
      "accept",
      "accept-with-minor-changes",
      "revise",
      "reconsider-fundamentally",
    ].includes(String(value.recommendation)) &&
    typeof value.hasBlockingConcerns === "boolean" &&
    typeof value.requiresHumanInput === "boolean" &&
    isStringArray(value.blockingConcernSummaries) &&
    Array.isArray(value.suggestedNextActions) &&
    value.suggestedNextActions.every((action) =>
      [
        "ask-human",
        "revise-design",
        "request-alternative",
        "run-targeted-review",
        "verify",
      ].includes(String(action)),
    )
  );
}

function isVerificationControl(value: unknown): value is VerificationControl {
  if (!isRecord(value)) return false;
  return (
    typeof value.passed === "boolean" &&
    isStringArray(value.unresolvedBlockingConcerns) &&
    isStringArray(value.likelyRegressions) &&
    typeof value.recommendsAnotherReviewRound === "boolean"
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
