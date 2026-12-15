// contract/http.ts
//
// The building blocks every route in the contract uses: wire primitives, the response envelope,
// and the route definition itself.
//
// The contract is pure Zod — no server or client code — because it is shared. The backend imports
// it directly; the web and mobile apps keep a synced copy in src/contract (`npm run contract:sync`
// there). Schemas describe the JSON on the wire: ids and dates are strings.

import { z } from "zod";

/* ------------------------------------------------------------------ *
 * Wire primitives
 * ------------------------------------------------------------------ */

/** A Mongo ObjectId as JSON carries it. */
export const Id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");

/** A timestamp as JSON carries it (Date#toJSON). */
export const IsoDateTime = z.iso.datetime({ offset: true });

/**
 * A reference that the server may or may not have populated: the bare id, or the document.
 * Clients narrow with `typeof value === "string"`.
 */
export const ref = <T extends z.ZodType>(populated: T) => z.union([Id, populated]);

/* ------------------------------------------------------------------ *
 * Envelope
 * ------------------------------------------------------------------ */

/** `{ success: true, data }` — the shape almost every route answers with. */
export const ok = <T extends z.ZodType>(data: T) =>
  z.object({ success: z.literal(true), data });

/** `{ success: true, message }` — for routes that only confirm. */
export const Acknowledged = z.object({ success: z.literal(true), message: z.string() });

/**
 * Every error response. `message` is always present and safe to show. Some routes add fields
 * (e.g. 402 carries `needed`/`available`, 429 carries `retryAfterSeconds`), so it stays open.
 */
export const ApiErrorBody = z.looseObject({
  success: z.literal(false),
  message: z.string(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A response that isn't JSON (an image, a redirect). Clients load these by URL, not through the API client. */
export const Binary = z.custom<Blob>(() => true);

export interface RouteDef {
  method: Method;
  /** Path below `/api`, Express syntax: `/trips/:tripId`. Path params are typed from it. */
  path: `/${string}`;
  /** Only when path params need more than "a string" (e.g. an id check). */
  params?: z.ZodType<Record<string, string>>;
  query?: z.ZodType;
  /** JSON body. Omitted for routes that take none, or a multipart upload (see `multipart`). */
  body?: z.ZodType;
  /** multipart/form-data: one file, in the part named `file`, plus text `fields` if any. */
  multipart?: { file: string; fields?: z.ZodType };
  response: z.ZodType;
}

/** Declares a route, keeping its literal types for inference. */
export const route = <const R extends RouteDef>(def: R): R => def;

/** `:name` and `:name(pattern)` segments of an Express path. */
type ParamName<S extends string> = S extends `${infer Name}(${string}` ? Name : S;
export type PathParamNames<P extends string> = P extends `${string}:${infer Param}/${infer Rest}`
  ? ParamName<Param> | PathParamNames<`/${Rest}`>
  : P extends `${string}:${infer Param}`
    ? ParamName<Param>
    : never;

type PathParams<P extends string> = [PathParamNames<P>] extends [never]
  ? Record<string, never>
  : { [K in PathParamNames<P>]: string };

/** What a client passes as path params; what the server reads from `req.params`. */
export type ParamsOf<R extends RouteDef> = R["params"] extends z.ZodType
  ? z.output<R["params"]>
  : PathParams<R["path"]>;

/** Query as the client sends it / as the server receives it after validation. */
export type QueryInputOf<R extends RouteDef> = R["query"] extends z.ZodType ? z.input<R["query"]> : undefined;
export type QueryOf<R extends RouteDef> = R["query"] extends z.ZodType ? z.output<R["query"]> : undefined;

/** Body as the client sends it / as the server receives it after validation. */
export type BodyInputOf<R extends RouteDef> = R["body"] extends z.ZodType ? z.input<R["body"]> : undefined;
export type BodyOf<R extends RouteDef> = R["body"] extends z.ZodType ? z.output<R["body"]> : undefined;

/** The name of the form part a multipart route reads its file from, and its text fields. */
export type MultipartFileOf<R extends RouteDef> = R["multipart"] extends { file: infer F } ? F : never;
export type MultipartFieldsOf<R extends RouteDef> = R["multipart"] extends { fields: infer S extends z.ZodType }
  ? z.input<S>
  : undefined;

/** The JSON body a successful response carries. */
export type ResponseOf<R extends RouteDef> = z.output<R["response"]>;

/**
 * Fills an Express path with params: `/trips/:tripId` + `{ tripId }` → `/trips/abc`. Values are
 * percent-encoded, except a wildcard param (`:photoRef(*)`), which is itself a path: its slashes
 * stay, and each segment is encoded.
 */
export function buildPath<R extends RouteDef>(def: R, params: ParamsOf<R>): string {
  const values: Record<string, string> = params;
  return def.path.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_, name: string, pattern?: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Missing path param "${name}" for ${def.path}`);
    return pattern === "(*)" ? value.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(value);
  });
}
