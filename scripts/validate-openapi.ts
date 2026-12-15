// scripts/validate-openapi.ts — `npm run docs:validate`
//
// Three descriptions of the API must agree: the contract (contract/index.ts, what clients are
// typed against), the routers Express actually mounts, and the OpenAPI document served at
// /api-docs. This fails when any route is in one and not another, and checks the document's own
// integrity (unique operation ids, declared path params, resolvable $refs).

import type { Router } from "express";

import { apiRoutes } from "../contract/index.ts";
import type { RouteDef } from "../contract/http.ts";
import openApiDocument, { type HttpMethod } from "../docs/openapi.ts";
import aiRoutes from "../routes/ai.routes.ts";
import authRoutes from "../routes/auth.routes.ts";
import checklistRoutes from "../routes/checklist.router.ts";
import creditsRoutes from "../routes/credits.routes.ts";
import deviceRoutes from "../routes/device.routes.ts";
import expenseRoutes from "../routes/expense.routes.ts";
import healthRoutes from "../routes/health.ts";
import homeRoutes from "../routes/home.routes.ts";
import itineraryRoutes from "../routes/itinerary.routes.ts";
import discussionRoutes from "../routes/message.router.ts";
import placesRoutes from "../routes/places.routes.ts";
import syncRoutes from "../routes/sync.routes.ts";
import templateRoutes from "../routes/template.routes.ts";
import tripRoutes from "../routes/trip.routes.ts";
import fileRoutes from "../routes/uploadRoutes.ts";
import userRoutes from "../routes/user.routes.ts";
import weatherRoutes from "../routes/weather.routes.ts";

/** Each router and the prefix index.ts mounts it at, below /api. */
const mounted: [string, Router][] = [
  ["/ai", aiRoutes],
  ["/credits", creditsRoutes],
  ["/health", healthRoutes],
  ["/auth", authRoutes],
  ["/users", userRoutes],
  ["/trips", tripRoutes],
  ["/itinerary", itineraryRoutes],
  ["/expenses", expenseRoutes],
  ["/checklist", checklistRoutes],
  ["/files", fileRoutes],
  ["/discussion", discussionRoutes],
  ["/sync", syncRoutes],
  ["/devices", deviceRoutes],
  ["/places", placesRoutes],
  ["/weather", weatherRoutes],
  ["/templates", templateRoutes],
  ["", homeRoutes],
];

const HTTP_METHODS: readonly HttpMethod[] = ["get", "post", "put", "patch", "delete"];

/** Express `:param` and `:param(pattern)` → OpenAPI `{param}`. */
const toOpenApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, "{$1}").replace(/(.)\/$/, "$1");

const operation = (method: string, path: string) => `${method.toUpperCase()} ${toOpenApiPath(path)}`;

/* ------------------------------------------------------------------ *
 * The contract
 * ------------------------------------------------------------------ */

const contractOperations = new Set<string>();
for (const group of Object.values(apiRoutes)) {
  for (const def of Object.values(group) as RouteDef[]) {
    const key = operation(def.method, def.path);
    if (contractOperations.has(key)) throw new Error(`Contract declares ${key} twice`);
    contractOperations.add(key);
  }
}

/* ------------------------------------------------------------------ *
 * Express. Router internals are untyped, so each layer is read defensively.
 * ------------------------------------------------------------------ */

interface MountedRoute {
  path: string | string[];
  methods: Record<string, boolean>;
}

function routeOf(layer: unknown): MountedRoute | undefined {
  if (typeof layer !== "object" || layer === null || !("route" in layer)) return undefined;
  const route: unknown = layer.route;
  if (typeof route !== "object" || route === null || !("path" in route) || !("methods" in route)) return undefined;
  const { path, methods } = route;
  const pathOk = typeof path === "string" || (Array.isArray(path) && path.every((p) => typeof p === "string"));
  if (!pathOk || typeof methods !== "object" || methods === null) return undefined;
  return { path: path as string | string[], methods: methods as Record<string, boolean> };
}

const expressOperations = new Set<string>();
for (const [prefix, router] of mounted) {
  const stack: unknown = router.stack;
  if (!Array.isArray(stack)) throw new Error(`Router mounted at "${prefix}" has no stack`);
  for (const layer of stack) {
    const route = routeOf(layer);
    if (!route) continue;
    for (const path of Array.isArray(route.path) ? route.path : [route.path]) {
      for (const method of Object.keys(route.methods)) expressOperations.add(operation(method, `${prefix}${path}`));
    }
  }
}

/* ------------------------------------------------------------------ *
 * The OpenAPI document
 * ------------------------------------------------------------------ */

const documentedOperations = new Set<string>();
const operationIds = new Set<string>();

for (const [path, pathItem] of Object.entries(openApiDocument.paths)) {
  for (const method of HTTP_METHODS) {
    const op = pathItem[method];
    if (!op) continue;

    documentedOperations.add(`${method.toUpperCase()} ${path}`);

    if (!op.operationId) throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
    if (operationIds.has(op.operationId)) throw new Error(`Duplicate operationId: ${op.operationId}`);
    operationIds.add(op.operationId);

    const declared = new Set(
      [...(pathItem.parameters ?? []), ...(op.parameters ?? [])].filter((p) => p.in === "path").map((p) => p.name),
    );
    for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
      if (name && !declared.has(name)) {
        throw new Error(`${method.toUpperCase()} ${path} does not declare path parameter ${name}`);
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Agreement
 * ------------------------------------------------------------------ */

const missing = (from: Set<string>, inSet: Set<string>) => [...from].filter((op) => !inSet.has(op)).sort();

const problems = [
  ["In the contract but not mounted in Express", missing(contractOperations, expressOperations)],
  ["Mounted in Express but not in the contract", missing(expressOperations, contractOperations)],
  ["In the contract but not documented", missing(contractOperations, documentedOperations)],
  ["Documented but not in the contract", missing(documentedOperations, contractOperations)],
] as const;

const report = problems
  .filter(([, ops]) => ops.length)
  .map(([title, ops]) => `${title}:\n- ${ops.join("\n- ")}`)
  .join("\n");
if (report) throw new Error(report);

/* ------------------------------------------------------------------ *
 * $refs
 * ------------------------------------------------------------------ */

function resolvePointer(document: unknown, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  let value: unknown = document;
  for (const raw of pointer.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof value !== "object" || value === null || !(key in value)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function inspectReferences(value: unknown, location = "#"): void {
  if (typeof value !== "object" || value === null) return;
  if ("$ref" in value && typeof value.$ref === "string" && value.$ref.startsWith("#/")) {
    if (resolvePointer(openApiDocument, value.$ref) === undefined) {
      throw new Error(`Unresolved reference ${value.$ref} at ${location}`);
    }
  }
  for (const [key, child] of Object.entries(value)) inspectReferences(child, `${location}/${key}`);
}

inspectReferences(openApiDocument);

console.log(
  `OpenAPI validation passed: ${contractOperations.size} contract routes, all mounted and documented; ` +
    `${operationIds.size} unique operation IDs; all local references resolved.`,
);
