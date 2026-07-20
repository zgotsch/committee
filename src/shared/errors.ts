import type { SessionProjection } from "./types.js";

export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends DomainError {
  constructor(entity: string, id: string) {
    super(`${entity} ${id} was not found`, "not_found", 404, { entity, id });
  }
}

export class ConflictError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "conflict", 409, details);
  }
}

export class VersionConflictError extends ConflictError {
  constructor(
    readonly expectedVersion: number,
    readonly actualVersion: number,
    readonly projection: SessionProjection,
  ) {
    super(`Expected session version ${expectedVersion}, but current version is ${actualVersion}`, {
      expectedVersion,
      actualVersion,
      projection,
    });
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "validation_error", 400, details);
  }
}
