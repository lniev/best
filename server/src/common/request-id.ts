import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

// Body parser failures reach the filter before route middleware can run.
export function getRequestId(response: Response): string {
  if (!response.locals.requestId) {
    response.locals.requestId = randomUUID();
    response.setHeader('X-Request-Id', response.locals.requestId);
  }
  return response.locals.requestId;
}

export function assignRequestId(
  _request: Request,
  response: Response,
  next: NextFunction,
) {
  getRequestId(response);
  next();
}
