import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError, type ZodType } from 'zod';
import { InvalidConfigError, JunctionExistsError, JunctionNotFoundError } from '../app/errors.js';
import { ControllerSimError } from '../infra/controller/SimulatedController.js';
import { VersionConflictError } from '../infra/repo.js';

/** Every error response has this shape. */
export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Parses with zod; a failure becomes a 400 VALIDATION_ERROR through the error handler. */
export function parse<T>(schema: ZodType<T>, value: unknown): T {
  return schema.parse(value);
}

export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

/** Maps known error types to status + code. Anything unknown is a 500 without internals leaked. */
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  const [status, body] = toResponse(err);
  if (status >= 500) console.error('unhandled error:', err);
  res.status(status).json(body);
};

function toResponse(err: unknown): [number, ErrorBody] {
  if (err instanceof HttpError) return [err.status, errorBody(err.code, err.message, err.details)];
  if (err instanceof ZodError) {
    return [
      400,
      errorBody(
        'VALIDATION_ERROR',
        'request failed validation',
        err.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code, message: i.message })),
      ),
    ];
  }
  if (err instanceof JunctionNotFoundError) return [404, errorBody(err.code, err.message)];
  if (err instanceof JunctionExistsError) return [409, errorBody(err.code, err.message)];
  if (err instanceof InvalidConfigError) return [400, errorBody(err.code, err.message, err.errors)];
  if (err instanceof ControllerSimError) return [409, errorBody(err.code, err.message)];
  if (err instanceof VersionConflictError) {
    return [409, errorBody('CONCURRENT_MODIFICATION', 'junction state changed underneath this request; retry', { junction_id: err.junctionId })];
  }
  // body-parser errors (malformed JSON, body too large) carry a status and a type.
  if (isBodyParserError(err)) {
    if (err.type === 'entity.parse.failed') return [400, errorBody('INVALID_JSON', 'request body is not valid JSON')];
    return [err.status, errorBody('BAD_REQUEST', err.message)];
  }
  return [500, errorBody('INTERNAL_ERROR', 'unexpected server error')];
}

function isBodyParserError(err: unknown): err is { status: number; type: string; message: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number' &&
    (err as { status: number }).status < 500
  );
}

export const notFound: RequestHandler = (req, res) => {
  res.status(404).json(errorBody('NOT_FOUND', `no route for ${req.method} ${req.originalUrl}`));
};
