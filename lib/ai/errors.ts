// lib/ai/errors.ts

import type { AiUsage } from "./client.ts";

/** A job failure with a message safe to show the user. Never retried. */
export class JobFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "JobFailure";
    this.code = code;
  }
}

/** The model declined the request and the server-side fallback didn't rescue it. */
export class AiRefusalError extends Error {
  readonly usage: AiUsage[];
  readonly category: string | null;

  constructor({ usage, category }: { usage?: AiUsage; category?: string | null }) {
    super("The model declined this request.");
    this.name = "AiRefusalError";
    this.usage = usage ? [usage] : [];
    this.category = category ?? null;
  }
}

/** The model's response was cut off or didn't parse against the step's schema. */
export class AiOutputError extends Error {
  readonly usage: AiUsage[];

  constructor(message: string, usage?: AiUsage) {
    super(message);
    this.name = "AiOutputError";
    this.usage = usage ? [usage] : [];
  }
}
