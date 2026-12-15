// lib/ai/schemas.ts
//
// JSON schemas for structured outputs, each paired with a Zod schema that mirrors it. The JSON
// schema is what Claude is asked to follow; the Zod schema is what its answer is parsed with before
// any code reads it (lib/ai/client.ts), so model output is never trusted as-is.
//
// Structured outputs require every object to set `additionalProperties: false` and list all
// properties as required, and don't support string length limits or recursion — so ranges, lengths
// and cross-field rules are enforced in code (lib/ai/validate.ts and the handlers), not here.
// Versioned together with prompts.ts: a change to a JSON schema here changes every request.

import { z } from "zod";

import { ACTIVITY_TYPES } from "../../contract/itinerary.ts";

export { ACTIVITY_TYPES };

/** A JSON schema for one step's output, and the Zod schema its answer is parsed with. */
export interface StructuredOutput<T> {
  jsonSchema: Record<string, unknown>;
  schema: z.ZodType<T>;
}

type JsonSchema = Record<string, unknown>;

const string = { type: "string" };
const stringArray = { type: "array", items: string };
const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

// Order matters: the enum is part of every receipt request (and its prompt cache).
export const EXPENSE_CATEGORIES = ["Food", "Transport", "Activities", "Shopping", "Hotel", "Other"] as const;
export const SECTIONS = ["Morning", "Afternoon", "Evening", "Night"] as const;
export const PACES = ["relaxed", "balanced", "packed"] as const;
export const BUDGET_BANDS = ["budget", "moderate", "premium"] as const;

export const Pace = z.enum(PACES);
export type Pace = z.infer<typeof Pace>;

/* ------------------------------------------------------------------ *
 * Intent
 * ------------------------------------------------------------------ */

export const IntentOutput = z.object({
  pace: Pace,
  interests: z.array(z.string()),
  mustSee: z.array(z.string()),
  budgetBand: z.enum(BUDGET_BANDS).nullable(),
  avoid: z.array(z.string()),
  notes: z.string().nullable(),
});
export type IntentOutput = z.infer<typeof IntentOutput>;

export const INTENT_SCHEMA = object({
  pace: { type: "string", enum: PACES },
  interests: stringArray,
  mustSee: stringArray,
  budgetBand: nullable({ type: "string", enum: BUDGET_BANDS }),
  avoid: stringArray,
  notes: nullable(string),
});

/* ------------------------------------------------------------------ *
 * Draft and repair
 * ------------------------------------------------------------------ */

export const DraftActivity = z.object({
  placeId: z.string(),
  title: z.string(),
  section: z.enum(SECTIONS),
  /** Start time, 24-hour HH:MM — checked in validate.ts. */
  time: z.string(),
  type: z.enum(ACTIVITY_TYPES),
  /** Per person, in the trip currency. */
  estCostPerPerson: z.number(),
  /** An integer per the JSON schema; ranges are checked in validate.ts. */
  durationMin: z.number(),
  notes: z.string(),
});
export type DraftActivity = z.infer<typeof DraftActivity>;

export const DraftDay = z.object({
  /** YYYY-MM-DD; whether it's a trip day is checked in validate.ts. */
  date: z.string(),
  title: z.string(),
  activities: z.array(DraftActivity),
});
export type DraftDay = z.infer<typeof DraftDay>;

export const DraftOutput = z.object({
  summary: z.string(),
  days: z.array(DraftDay),
  gaps: z.array(z.string()),
});
export type DraftOutput = z.infer<typeof DraftOutput>;

const ACTIVITY_SCHEMA = object({
  placeId: string,
  title: string,
  section: { type: "string", enum: SECTIONS },
  time: { type: "string", description: "Start time, 24-hour HH:MM" },
  type: { type: "string", enum: ACTIVITY_TYPES },
  estCostPerPerson: { type: "number", description: "Per person, in the trip currency" },
  durationMin: { type: "integer" },
  notes: string,
});

export const DAY_SCHEMA = object({
  date: { type: "string", description: "YYYY-MM-DD" },
  title: string,
  activities: { type: "array", items: ACTIVITY_SCHEMA },
});

export const DRAFT_SCHEMA = object({
  summary: string,
  days: { type: "array", items: DAY_SCHEMA },
  gaps: stringArray,
});

export const REPAIR_SCHEMA = DAY_SCHEMA;

/* ------------------------------------------------------------------ *
 * Chat, packing, receipt
 * ------------------------------------------------------------------ */

export const ChatOutput = z.object({
  reply: z.string(),
  suggestions: z.array(z.string()),
});
export type ChatOutput = z.infer<typeof ChatOutput>;

export const CHAT_SCHEMA = object({
  reply: string,
  suggestions: stringArray,
});

export const PackingOutput = z.object({
  categories: z.array(
    z.object({
      name: z.string(),
      items: z.array(z.object({ title: z.string(), reason: z.string() })),
    }),
  ),
});
export type PackingOutput = z.infer<typeof PackingOutput>;

export const PACKING_SCHEMA = object({
  categories: {
    type: "array",
    items: object({
      name: string,
      items: {
        type: "array",
        items: object({ title: string, reason: string }),
      },
    }),
  },
});

export const ReceiptOutput = z.object({
  merchant: z.string().nullable(),
  date: z.string().nullable(),
  currency: z.string().nullable(),
  total: z.number().nullable(),
  subtotal: z.number().nullable(),
  tax: z.number().nullable(),
  lineItems: z.array(z.object({ description: z.string(), amount: z.number().nullable() })),
  suggestedTitle: z.string(),
  suggestedCategory: z.enum(EXPENSE_CATEGORIES),
  unreadable: z.array(z.string()),
});
export type ReceiptOutput = z.infer<typeof ReceiptOutput>;

export const RECEIPT_SCHEMA = object({
  merchant: nullable(string),
  date: nullable(string),
  currency: nullable(string),
  total: nullable({ type: "number" }),
  subtotal: nullable({ type: "number" }),
  tax: nullable({ type: "number" }),
  lineItems: {
    type: "array",
    items: object({ description: string, amount: nullable({ type: "number" }) }),
  },
  suggestedTitle: string,
  suggestedCategory: { type: "string", enum: EXPENSE_CATEGORIES },
  unreadable: stringArray,
});

/* ------------------------------------------------------------------ *
 * Per step
 * ------------------------------------------------------------------ */

export const INTENT_OUTPUT: StructuredOutput<IntentOutput> = { jsonSchema: INTENT_SCHEMA, schema: IntentOutput };
export const DRAFT_OUTPUT: StructuredOutput<DraftOutput> = { jsonSchema: DRAFT_SCHEMA, schema: DraftOutput };
export const REPAIR_OUTPUT: StructuredOutput<DraftDay> = { jsonSchema: REPAIR_SCHEMA, schema: DraftDay };
export const CHAT_OUTPUT: StructuredOutput<ChatOutput> = { jsonSchema: CHAT_SCHEMA, schema: ChatOutput };
export const PACKING_OUTPUT: StructuredOutput<PackingOutput> = { jsonSchema: PACKING_SCHEMA, schema: PackingOutput };
export const RECEIPT_OUTPUT: StructuredOutput<ReceiptOutput> = { jsonSchema: RECEIPT_SCHEMA, schema: ReceiptOutput };
