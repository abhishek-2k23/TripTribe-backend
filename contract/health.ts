// contract/health.ts — public liveness probes.

import { z } from "zod";

import { IsoDateTime, route } from "./http.ts";

const DatabaseStatus = z.enum(["connected", "disconnected"]);

/** `GET /health`. Memory figures are strings such as `"42 MB"`. */
export const Health = z.object({
  success: z.literal(true),
  message: z.string(),
  timestamp: IsoDateTime,
  /** Seconds. */
  uptime: z.number(),
  environment: z.string(),
  database: z.object({ status: DatabaseStatus, host: z.string() }),
  memory: z.object({ used: z.string(), total: z.string() }),
});
export type Health = z.infer<typeof Health>;

/** `GET /health/detailed`: runtime details beside the general figures. */
export const DetailedHealth = z.object({
  success: z.literal(true),
  timestamp: IsoDateTime,
  uptime: z.number(),
  environment: z.string(),
  /** Node.js version. */
  version: z.string(),
  platform: z.string(),
  database: z.object({ status: DatabaseStatus, host: z.string(), name: z.string() }),
  memory: z.object({ used: z.string(), total: z.string(), external: z.string() }),
  /** Microseconds of CPU time since the process started. */
  cpu: z.object({ usage: z.object({ user: z.number(), system: z.number() }) }),
});
export type DetailedHealth = z.infer<typeof DetailedHealth>;

export const healthRoutes = {
  check: route({ method: "GET", path: "/health", response: Health }),
  detailed: route({ method: "GET", path: "/health/detailed", response: DetailedHealth }),
};
