// lib/http.ts
//
// Binds contract routes (contract/*.ts) to Express handlers so both ends of every request are
// typed and checked:
//
//   const router = contractRouter("/trips");   // mounted at /api/trips in index.ts
//   register(router, tripRoutes.update, protect, requireTripMember(["owner"]),
//     handle(tripRoutes.update, async ({ params, body }, req) => {
//       ...
//       return success(wire(trip));
//     }));
//
// - params / query / body are parsed with the route's Zod schemas before the handler runs; a bad
//   request is a 400 with the first problem as the message, and the handler sees typed values.
// - The handler's return value must be the route's response shape *as JSON*. Mongoose documents
//   hold ObjectIds and Dates, so they go through `wire()`, whose type is what JSON.stringify makes
//   of them (`Jsonify`); a field the contract doesn't promise, or promises differently, is a
//   compile error.
// - The response is also validated at runtime against the schema. Outside production a mismatch is
//   a 500 naming the problem, so drift surfaces in development; in production it is logged and the
//   response is sent anyway. Fields the contract doesn't list are stripped either way.

import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from "express";
import type { Document } from "mongoose";
import { z } from "zod";

import type { BodyOf, ParamsOf, QueryOf, RouteDef } from "../contract/http.ts";

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/**
 * Thrown from handlers and middleware to answer with a status and a message the client can show.
 * `extra` fields are added to the error body (e.g. `{ needed, available }` on a 402).
 */
export class HttpError extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown> | undefined;

  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.extra = extra;
  }
}

/* ------------------------------------------------------------------ *
 * Wire types
 * ------------------------------------------------------------------ */

type JsonPrimitive = string | number | boolean | null;
type IsAny<T> = 0 extends 1 & T ? true : false;
type NonJson = undefined | symbol | ((...args: never[]) => unknown);

type OptionalKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
type JsonKeys<T> = {
  [K in keyof T]-?: K extends symbol ? never : Exclude<T[K], undefined> extends NonJson ? never : K;
}[keyof T];

type JsonifyObject<T> = {
  [K in Exclude<JsonKeys<T>, OptionalKeys<T>>]: Jsonify<T[K]>;
} & {
  [K in Extract<JsonKeys<T>, OptionalKeys<T>>]?: Jsonify<Exclude<T[K], undefined>>;
};

/**
 * A hydrated Mongoose document serializes to its schema fields plus `_id` and `__v`. Mongoose's own
 * `toJSON()` type is generic and loses them, so the fields are picked from the document type itself
 * — which also keeps the types of paths overridden by a typed `populate<...>()`.
 */
type DocumentJson<T, Raw> = JsonifyObject<Pick<T, Extract<keyof Raw | "_id" | "__v", keyof T>>>;

/**
 * The type of `JSON.parse(JSON.stringify(value))`: anything with `toJSON` becomes what that returns
 * (Date and ObjectId → string, a Mongoose document → its fields), functions and undefined fields
 * disappear. `any` becomes `unknown`, so an untyped value can't pass as a contract shape.
 */
export type Jsonify<T> =
  IsAny<T> extends true
    ? unknown
    : T extends JsonPrimitive
      ? T
      : T extends Document<unknown, infer _QueryHelpers, infer Raw>
        ? { [K in keyof DocumentJson<T, Raw>]: DocumentJson<T, Raw>[K] }
      : T extends { toJSON(...args: never[]): infer J }
        ? IsAny<J> extends true
          ? unknown
          : J extends T
            ? JsonifyObject<J>
            : Jsonify<J>
        : T extends readonly (infer U)[]
          ? Jsonify<U>[]
          : T extends object
            ? { [K in keyof JsonifyObject<T>]: JsonifyObject<T>[K] }
            : never;

/**
 * Marks a value as about to be sent as JSON, typing it as the JSON it becomes. Identity at runtime:
 * the conversion itself happens in `res.json`.
 */
export const wire = <T>(value: T): Jsonify<T> => value as unknown as Jsonify<T>;

/** `{ success: true, data }` */
export const success = <T>(data: T) => ({ success: true as const, data });

/* ------------------------------------------------------------------ *
 * Handlers
 * ------------------------------------------------------------------ */

export interface HandlerInput<R extends RouteDef> {
  params: ParamsOf<R>;
  query: QueryOf<R>;
  body: BodyOf<R>;
}

/** A successful response: the route's response body as it will appear in JSON. */
export type ReplyOf<R extends RouteDef> = z.input<R["response"]>;

const strictResponses = process.env.NODE_ENV !== "production";

/**
 * Zod's built-in messages don't say which field they're about, and the first one is what a client
 * shows. Messages written in the contract (`.min(8, "Password must be…")`) take precedence over this.
 */
z.config({
  customError: (issue) => {
    const field = issue.path?.length ? issue.path.join(".") : "value";
    switch (issue.code) {
      case "invalid_type":
        return issue.input === undefined ? `${field} is required` : `${field} must be ${issue.expected}`;
      case "too_small":
        return issue.origin === "string"
          ? `${field} must be at least ${issue.minimum} characters`
          : issue.origin === "array"
            ? `${field} must have at least ${issue.minimum} items`
            : `${field} must be at least ${issue.minimum}`;
      case "too_big":
        return issue.origin === "string"
          ? `${field} must be at most ${issue.maximum} characters`
          : issue.origin === "array"
            ? `${field} must have at most ${issue.maximum} items`
            : `${field} must be at most ${issue.maximum}`;
      case "invalid_format":
        return `${field} is not a valid ${issue.format}`;
      case "invalid_value":
        return `${field} must be one of: ${issue.values.map(String).join(", ")}`;
      case "unrecognized_keys":
        return `Unknown field: ${issue.keys.join(", ")}`;
      default:
        return undefined;
    }
  },
});

function parseInput(schema: z.ZodType, value: unknown): unknown {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new HttpError(400, result.error.issues[0]?.message ?? "Invalid request");
}

function readInput<R extends RouteDef>(def: R, req: Request): HandlerInput<R> {
  // The one place input is cast: each value has just been parsed by the schema its type comes from.
  return {
    params: def.params ? parseInput(def.params, req.params) : req.params,
    query: def.query ? parseInput(def.query, req.query) : undefined,
    body: def.body ? parseInput(def.body, req.body ?? {}) : undefined,
  } as HandlerInput<R>;
}

/**
 * A JSON route. The handler may set a status (`res.status(201)`) before returning; anything else
 * about the response is the return value.
 */
export function handle<const R extends RouteDef>(
  def: R,
  fn: (input: HandlerInput<R>, req: Request, res: Response) => Promise<ReplyOf<R>>,
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const reply = await fn(readInput(def, req), req, res);
      if (res.headersSent) return;

      const json: unknown = JSON.parse(JSON.stringify(reply));
      const checked = def.response.safeParse(json);
      if (checked.success) {
        res.json(checked.data);
        return;
      }

      const detail = `${def.method} ${def.path} answered outside its contract: ${checked.error.message}`;
      if (strictResponses) throw new Error(detail);
      console.error(detail);
      res.json(json);
    } catch (error) {
      next(error);
    }
  };
}

/**
 * A route whose handler writes the response itself (an image, a redirect, a stream). Input is
 * still validated and typed.
 */
export function handleRaw<const R extends RouteDef>(
  def: R,
  fn: (input: HandlerInput<R>, req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(readInput(def, req), req, res);
    } catch (error) {
      next(error);
    }
  };
}

/**
 * An Express router for contract routes under one path prefix. It is mounted at `/api${prefix}`
 * (index.ts), and `register` mounts each route at its contract path minus the prefix.
 */
export interface ContractRouter {
  router: Router;
  prefix: string;
}

export const contractRouter = (prefix: string): ContractRouter => ({ router: express.Router(), prefix });

/** Mounts a contract route. Throws at startup if the route doesn't belong under the router's prefix. */
export function register(target: ContractRouter, def: RouteDef, ...handlers: RequestHandler[]): void {
  if (!def.path.startsWith(target.prefix)) {
    throw new Error(`${def.method} ${def.path} registered on the router for "${target.prefix}"`);
  }
  const path = def.path.slice(target.prefix.length) || "/";
  const method = def.method.toLowerCase() as Lowercase<RouteDef["method"]>;
  target.router[method](path, ...handlers);
}
