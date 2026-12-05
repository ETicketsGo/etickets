import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { CORRELATION_HEADER } from './correlation-id.middleware';
import { ErrorCodes } from './errors';

/*
  ── REQUEST SIZE AND SHAPE LIMITS AT THE API BOUNDARY ───────────────────────────────────────

  Why this exists. zod 3 (no patched 3.x release; the fix is the zod 4 major) keeps one issue
  object for every failing element of an array, so a large array of wrong values makes
  validation allocate in proportion to the array. A hostile client controls that array. The
  defence is to bound what can reach a schema at all:

  1. Body size. JSON and form bodies are capped at 100 KB. This was already Express's default;
     it is now explicit, so a dependency change cannot quietly raise it. Multipart uploads are
     capped per route by multer.
  2. Shape. Every parsed body and query is walked once, without recursion, BEFORE any schema
     runs: nesting deeper than MAX_DEPTH, any array longer than MAX_ARRAY_LENGTH, any object
     with more than MAX_OBJECT_KEYS keys, or more than MAX_TOTAL_VALUES values in all is refused
     with one short error. The caps sit well above the largest legitimate request (the biggest
     array a schema accepts is 8,000 items) so no real client is refused.
  3. Error size. A schema that does fail reports at most MAX_ERROR_FIELDS fields with
     MAX_MESSAGES_PER_FIELD messages each (see ZodValidationPipe), so a failing request can
     never produce a response larger than the request.
*/
export const BODY_LIMIT = '100kb';
export const MAX_DEPTH = 32;
export const MAX_ARRAY_LENGTH = 10_000;
export const MAX_OBJECT_KEYS = 10_000;
export const MAX_TOTAL_VALUES = 100_000;
export const MAX_ERROR_FIELDS = 50;
export const MAX_MESSAGES_PER_FIELD = 5;

/** Why a payload was refused, in words a client developer can act on. Null when it is fine. */
export function payloadShapeViolation(value: unknown): string | null {
  const stack: Array<{ v: unknown; depth: number }> = [{ v: value, depth: 0 }];
  let total = 0;
  while (stack.length) {
    const { v, depth } = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    if (depth >= MAX_DEPTH) return `nested more than ${MAX_DEPTH} levels deep`;
    if (Array.isArray(v)) {
      if (v.length > MAX_ARRAY_LENGTH) return `a list has more than ${MAX_ARRAY_LENGTH} items`;
      total += v.length;
      if (total > MAX_TOTAL_VALUES) return `more than ${MAX_TOTAL_VALUES} values in all`;
      for (const item of v) stack.push({ v: item, depth: depth + 1 });
    } else {
      const keys = Object.keys(v);
      if (keys.length > MAX_OBJECT_KEYS) return `an object has more than ${MAX_OBJECT_KEYS} fields`;
      total += keys.length;
      if (total > MAX_TOTAL_VALUES) return `more than ${MAX_TOTAL_VALUES} values in all`;
      for (const k of keys) stack.push({ v: (v as Record<string, unknown>)[k], depth: depth + 1 });
    }
  }
  return null;
}

function envelope(req: Request, res: Response, status: number, code: string, message: string) {
  const incoming = req.header(CORRELATION_HEADER);
  const correlationId = incoming && incoming.trim() ? incoming : randomUUID();
  res.setHeader(CORRELATION_HEADER, correlationId);
  res.status(status).json({ code, message, details: {}, correlationId });
}

/** Body-parser failures arrive here before Nest; answer them in the API's own error envelope. */
export function bodyParserErrors(err: unknown, req: Request, res: Response, next: NextFunction) {
  const e = (err ?? {}) as { type?: string; status?: number; expose?: boolean };
  if (e.type === 'parameters.too.many') {
    return envelope(
      req,
      res,
      413,
      ErrorCodes.PAYLOAD_TOO_LARGE,
      'The request has too many form fields.',
    );
  }
  if (e.type === 'entity.too.large' || e.status === 413) {
    return envelope(
      req,
      res,
      413,
      ErrorCodes.PAYLOAD_TOO_LARGE,
      `The request body is larger than ${BODY_LIMIT}.`,
    );
  }
  if (e.type === 'entity.parse.failed') {
    return envelope(
      req,
      res,
      400,
      ErrorCodes.VALIDATION_FAILED,
      'The request body is not valid JSON.',
    );
  }
  // Any other refusal body-parser marks as the client's fault (too many parameters, nesting
  // deeper than allowed, unsupported charset or encoding): a 4xx in our envelope, never a 500.
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500 && e.expose !== false) {
    return envelope(
      req,
      res,
      e.status,
      ErrorCodes.VALIDATION_FAILED,
      'The request body could not be read.',
    );
  }
  return next(err);
}

/** Refuses an over-deep or over-wide body or query before any route or schema sees it. */
export function payloadShapeGuard(req: Request, res: Response, next: NextFunction) {
  const why = payloadShapeViolation(req.body) ?? payloadShapeViolation(req.query);
  if (why)
    return envelope(
      req,
      res,
      413,
      ErrorCodes.PAYLOAD_TOO_LARGE,
      `The request is too large: ${why}.`,
    );
  return next();
}

/**
 * Registers the body parsers with explicit limits plus the shape guard. Call once, before
 * `listen`, from bootstrap (and from any test that wants the production behaviour). Nest skips
 * its own default parsers when parsers of the same name are already in place, so the raw-body
 * capture the payment webhooks need (`rawBody: true`) is kept.
 */
export function configureRequestLimits(app: INestApplication): void {
  const express = app as NestExpressApplication;
  express.useBodyParser('json', { limit: BODY_LIMIT });
  express.useBodyParser('urlencoded', {
    extended: true,
    limit: BODY_LIMIT,
    parameterLimit: 1000,
    depth: 10,
  });
  express.use(bodyParserErrors);
  express.use(payloadShapeGuard);
}
