// controllers/healthController.ts — public liveness probes.

import mongoose from "mongoose";

import { healthRoutes } from "../contract/health.ts";
import { HttpError, handle } from "../lib/http.ts";

const megabytes = (bytes: number): string => Math.round(bytes / 1024 / 1024) + " MB";

const databaseStatus = () => (mongoose.connection.readyState === 1 ? ("connected" as const) : ("disconnected" as const));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// GET /api/health — public.
export const healthCheck = handle(healthRoutes.check, async () => {
  try {
    const memory = process.memoryUsage();
    return {
      success: true as const,
      message: "Server is healthy",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || "development",
      database: {
        status: databaseStatus(),
        host: mongoose.connection.host || "N/A",
      },
      memory: {
        used: megabytes(memory.heapUsed),
        total: megabytes(memory.heapTotal),
      },
    };
  } catch (error) {
    throw new HttpError(500, "Health check failed", { error: messageOf(error) });
  }
});

// GET /api/health/detailed — public.
export const detailedHealthCheck = handle(healthRoutes.detailed, async () => {
  try {
    const memory = process.memoryUsage();
    return {
      success: true as const,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || "development",
      version: process.version,
      platform: process.platform,
      database: {
        status: databaseStatus(),
        host: mongoose.connection.host || "N/A",
        name: mongoose.connection.name || "N/A",
      },
      memory: {
        used: megabytes(memory.heapUsed),
        total: megabytes(memory.heapTotal),
        external: megabytes(memory.external),
      },
      cpu: {
        usage: process.cpuUsage(),
      },
    };
  } catch (error) {
    throw new HttpError(500, "Detailed health check failed", { error: messageOf(error) });
  }
});
