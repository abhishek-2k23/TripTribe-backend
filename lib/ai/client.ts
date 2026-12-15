// lib/ai/client.ts
//
// The only place the backend calls Claude. Every call:
//  - asks for JSON matching the step's schema (structured outputs, design.md D-032), and parses what
//    comes back with the schema's Zod mirror rather than trusting it (lib/ai/schemas.ts);
//  - puts the frozen system prompt first with a cache breakpoint (design.md D-033);
//  - checks stop_reason before reading content, and opts into server-side fallbacks (D-034);
//  - returns token usage for the job's cost record.

import Anthropic from "@anthropic-ai/sdk";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";

import { type AiStep, STEP_CONFIG } from "./config.ts";
import { AiOutputError, AiRefusalError } from "./errors.ts";
import type { StructuredOutput } from "./schemas.ts";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

let client: Anthropic | undefined;
const getClient = (): Anthropic => (client ??= new Anthropic());

// Flipped off for the life of the process if the API rejects the fallback parameter for this account.
let fallbacksAvailable = process.env.ANTHROPIC_DISABLE_FALLBACKS !== "true";

/** One Claude call's cost record, stored on the job (models/aiJob.model.ts `usage`). */
export interface AiUsage {
  step: AiStep;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  stop_reason: string | null;
  /** ISO timestamp. */
  at: string;
}

/** The parts of a response this module reads; the standard and beta APIs both return them. */
interface ClaudeReply {
  model: string;
  stop_reason: string | null;
  stop_details?: { category?: string | null } | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
  content: readonly { type: string; text?: string }[];
}

function usageOf(step: AiStep, response: ClaudeReply): AiUsage {
  const usage = response.usage;
  return {
    step,
    model: response.model,
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    stop_reason: response.stop_reason ?? null,
    at: new Date().toISOString(),
  };
}

async function create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<ClaudeReply> {
  const anthropic = getClient();

  if (fallbacksAvailable) {
    try {
      return await anthropic.beta.messages.create({
        ...params,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
      });
    } catch (error) {
      const fallbackRejected = error instanceof Anthropic.BadRequestError && /fallback|beta/i.test(error.message);
      if (!fallbackRejected) throw error;
      fallbacksAvailable = false;
      console.warn("[ai] Server-side fallbacks were rejected; continuing without them:", error.message);
    }
  }

  return anthropic.messages.create(params);
}

/** The structured output: the first text block, as JSON. */
function readJson(response: ClaudeReply): unknown {
  const text = response.content.find((block) => block.type === "text")?.text;
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Calls Claude for one pipeline step and returns `{ data, usage }`, `data` parsed with the output's
 * Zod schema. Throws AiRefusalError or AiOutputError (both carry usage), or the SDK's typed API errors.
 */
export async function callStructured<T>({
  step,
  system,
  messages,
  output,
}: {
  step: AiStep;
  system: string;
  messages: Anthropic.MessageParam[];
  output: StructuredOutput<T>;
}): Promise<{ data: T; usage: AiUsage }> {
  const config = STEP_CONFIG[step];

  const response = await create({
    model: config.model,
    max_tokens: config.maxTokens,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages,
    output_config: {
      effort: config.effort,
      // The SDK's own schema transform, as its structured-output helpers apply it.
      format: { type: "json_schema", schema: transformJSONSchema(output.jsonSchema) },
    },
  });

  const usage = usageOf(step, response);

  if (response.stop_reason === "refusal") {
    throw new AiRefusalError({ usage, category: response.stop_details?.category ?? null });
  }
  if (response.stop_reason === "max_tokens") {
    throw new AiOutputError(`The ${step} response was cut off at ${config.maxTokens} tokens.`, usage);
  }

  const parsed = output.schema.safeParse(readJson(response));
  if (!parsed.success) {
    throw new AiOutputError(`The ${step} response didn't match its schema: ${parsed.error.message}`, usage);
  }

  return { data: parsed.data, usage };
}
