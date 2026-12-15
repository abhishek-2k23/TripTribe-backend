// lib/ai/functions.ts — Inngest functions served at /api/inngest.

import { NonRetriableError } from "inngest";
import { z } from "zod";

import { Id } from "../../contract/http.ts";
import { AI_JOB_EVENT, inngest } from "../inngest.ts";
import { runJob } from "./runner.ts";

/** What lib/ai/jobs.ts sends with AI_JOB_EVENT. */
const AiJobEventData = z.object({ jobId: Id });

export const aiJobFunction = inngest.createFunction(
  {
    id: "ai-job",
    name: "AI job",
    retries: 3,
    concurrency: { limit: 5 },
    triggers: [{ event: AI_JOB_EVENT }],
  },
  async ({ event, step }) => {
    const data = AiJobEventData.safeParse(event.data);
    if (!data.success) throw new NonRetriableError(`Malformed ${AI_JOB_EVENT} event: ${data.error.message}`);
    return runJob(data.data.jobId, { run: (id, fn) => step.run(id, fn) });
  },
);

export const inngestFunctions = [aiJobFunction];
