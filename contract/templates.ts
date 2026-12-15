// contract/templates.ts — pre-made plans people browse and clone into a trip.

import { z } from "zod";

import { IsoDateTime, Id, ok, route } from "./http.ts";
import { ActivityType } from "./itinerary.ts";
import { TripTheme } from "./places.ts";
import { Trip } from "./trips.ts";

export const TEMPLATE_SECTIONS = ["Morning", "Afternoon", "Evening", "Night"] as const;
export const TemplateSection = z.enum(TEMPLATE_SECTIONS);
export type TemplateSection = z.infer<typeof TemplateSection>;

export const TEMPLATE_BUDGET_BANDS = ["budget", "mid", "premium"] as const;
export const TemplateBudgetBand = z.enum(TEMPLATE_BUDGET_BANDS);
export type TemplateBudgetBand = z.infer<typeof TemplateBudgetBand>;

/** A place a template points at, resolved from Google Places when the template was seeded. */
export const TemplatePlace = z.object({
  placeId: z.string().nullish(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  country: z.string().nullish(),
  admin1: z.string().nullish(),
  types: z.array(z.string()).nullish(),
  /** Places photo resource name, served by `GET /places/photo/{photoRef}`. */
  photoRef: z.string().nullish(),
});
export type TemplatePlace = z.infer<typeof TemplatePlace>;

/** A destination photo from Places; show `attributions` with it. */
export const TemplateHeroImage = z.object({
  photoRef: z.string().nullish(),
  attributions: z.array(z.object({ name: z.string().nullish(), uri: z.string().nullish() })).nullish(),
});
export type TemplateHeroImage = z.infer<typeof TemplateHeroImage>;

/** A template as listed: everything but the day-by-day plan. */
export const TemplateSummary = z.object({
  _id: Id,
  slug: z.string(),
  title: z.string(),
  summary: z.string().nullish(),
  destination: z.object({
    name: z.string(),
    region: z.string().nullish(),
    country: z.string().nullish(),
  }),
  days: z.number().int(),
  nights: z.number().int().nullish(),
  theme: TripTheme,
  heroImage: TemplateHeroImage.nullish(),
  budgetBand: TemplateBudgetBand,
  /** INR on the ground, excluding travel to the destination. */
  estCostPerPerson: z.number().nullish(),
  /** 1–12. */
  bestMonths: z.array(z.number().int()).nullish(),
  tags: z.array(z.string()).nullish(),
  featured: z.boolean().nullish(),
  /** How many trips were cloned from it. */
  usageCount: z.number().int().nullish(),
});
export type TemplateSummary = z.infer<typeof TemplateSummary>;

export const TemplateActivity = z.object({
  section: TemplateSection,
  /** `HH:mm`. */
  time: z.string().nullish(),
  title: z.string(),
  type: ActivityType,
  place: TemplatePlace.nullish(),
  durationMin: z.number().nullish(),
  /** Per person, INR. */
  estCost: z.number().nullish(),
  notes: z.string().nullish(),
});
export type TemplateActivity = z.infer<typeof TemplateActivity>;

export const TemplateDay = z.object({
  /** 1-based; a clone puts day N on `startDate + N - 1`. */
  day: z.number().int(),
  title: z.string().nullish(),
  activities: z.array(TemplateActivity),
});
export type TemplateDay = z.infer<typeof TemplateDay>;

/** The whole template, as `GET /templates/:slug` returns it. */
export const Template = TemplateSummary.extend({
  destination: TemplateSummary.shape.destination.extend({
    place: TemplatePlace.nullish(),
  }),
  itinerary: z.array(TemplateDay),
  createdAt: IsoDateTime.nullish(),
  updatedAt: IsoDateTime.nullish(),
});
export type Template = z.infer<typeof Template>;

/** `GET /templates` filters. Values arrive as query strings. */
export const ListTemplatesQuery = z.object({
  theme: TripTheme.optional(),
  budget: TemplateBudgetBand.optional(),
  /** Exactly this many days. Takes precedence over `maxDays`. */
  days: z.coerce
    .number({ error: "days must be a whole number of days" })
    .int("days must be a whole number of days")
    .min(1, "days must be a whole number of days")
    .optional(),
  maxDays: z.coerce
    .number({ error: "maxDays must be a whole number of days" })
    .int("maxDays must be a whole number of days")
    .min(1, "maxDays must be a whole number of days")
    .optional(),
  /** Keeps templates recommended for this month. */
  month: z.coerce
    .number({ error: "month must be 1-12" })
    .int("month must be 1-12")
    .min(1, "month must be 1-12")
    .max(12, "month must be 1-12")
    .optional(),
  /** "true" or "1" for featured only; any other value for non-featured only. */
  featured: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? undefined : value === "true" || value === "1")),
  /** Defaults to 20, at most 50; anything unusable means the default. */
  limit: z.coerce.number().optional().catch(undefined),
});
export type ListTemplatesQuery = z.input<typeof ListTemplatesQuery>;

export const CloneTemplateBody = z.object({
  /** The first day of the new trip. */
  startDate: z
    .string({ error: "startDate must be YYYY-MM-DD" })
    .regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD")
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "startDate is not a real date"),
  /** Defaults to "<destination> trip". */
  name: z
    .string({ error: "name must be text of at most 80 characters" })
    .trim()
    .max(80, "name must be text of at most 80 characters")
    .optional(),
  /** Idempotency key: a repeat with the same key returns the trip the first one made. */
  clientRef: z
    .string({ error: "clientRef must be a string of at most 200 characters" })
    .max(200, "clientRef must be a string of at most 200 characters")
    .optional(),
});
export type CloneTemplateBody = z.input<typeof CloneTemplateBody>;

export const templateRoutes = {
  /** Published templates, featured first, then most cloned. */
  list: route({
    method: "GET",
    path: "/templates",
    query: ListTemplatesQuery,
    response: z.object({ success: z.literal(true), count: z.number().int(), data: z.array(TemplateSummary) }),
  }),
  get: route({ method: "GET", path: "/templates/:slug", response: ok(Template) }),
  /** 201 with the new trip (members and creator populated); 200 with the existing one on a replay. */
  clone: route({ method: "POST", path: "/templates/:slug/clone", body: CloneTemplateBody, response: ok(Trip) }),
};
