// middleware/errorHandler.ts
//
// Every error leaves as the contract's ApiErrorBody: `{ success: false, message, ...extra }`.

import type { ErrorRequestHandler } from "express";
import mongoose from "mongoose";

import type { ApiErrorBody } from "../contract/http.ts";
import { HttpError } from "../lib/http.ts";

interface Resolved {
  status: number;
  message: string;
  extra?: Record<string, unknown>;
}

function resolve(err: unknown): Resolved {
  if (err instanceof HttpError) return { status: err.status, message: err.message, extra: err.extra };

  // A malformed id in a query.
  if (err instanceof mongoose.Error.CastError) return { status: 404, message: "Resource not found" };

  if (err instanceof mongoose.Error.ValidationError) {
    return { status: 400, message: Object.values(err.errors).map((e) => e.message).join(", ") };
  }

  if (err instanceof mongoose.mongo.MongoServerError && err.code === 11000) {
    return { status: 400, message: "Duplicate field value entered" };
  }

  // express.json() rejecting a body that isn't JSON.
  if (err instanceof SyntaxError && "status" in err && err.status === 400) {
    return { status: 400, message: "Request body is not valid JSON" };
  }

  // Errors from libraries (multer, http-errors) that carry their own client status.
  if (err instanceof Error) {
    const status = "statusCode" in err ? err.statusCode : "status" in err ? err.status : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) return { status, message: err.message };
  }

  return { status: 500, message: "Server Error" };
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const { status, message, extra } = resolve(err);

  // Only unexpected failures are worth a stack trace; a deliberate 4xx/5xx (a wrong password,
  // maps not configured) is an HttpError carrying its own message.
  const unexpected = status >= 500 && !(err instanceof HttpError);
  if (unexpected) console.error(err);

  if (res.headersSent) {
    next(err);
    return;
  }

  const body: ApiErrorBody = { ...extra, success: false, message };
  if (unexpected && process.env.NODE_ENV === "development" && err instanceof Error) {
    body.stack = err.stack;
  }
  res.status(status).json(body);
};
