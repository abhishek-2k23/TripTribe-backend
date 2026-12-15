// controllers/template.controller.ts
//
// Plan templates: browse, read, and clone into a real trip (ai-plan §4, Phase 11).

import mongoose, { type FilterQuery, type Types } from "mongoose";

import { templateRoutes, type TemplateSection } from "../contract/templates.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { type ActivityInput, normalizeDayKey } from "../lib/itinerary.ts";
import { refreshTemplatePlaces } from "../lib/placeFreshness.ts";
import { currentUser } from "../middleware/auth.ts";
import Itinerary from "../models/Itinerary.model.ts";
import PlanTemplate, { type PlanTemplateFields } from "../models/planTemplate.model.ts";
import Trip, { type TripFields } from "../models/trip.model.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const LIST_FIELDS =
  "slug title summary destination.name destination.region destination.country days nights theme heroImage budgetBand estCostPerPerson bestMonths tags featured usageCount";

// GET /api/templates?theme=&days=&maxDays=&budget=&month=&featured=&limit=
export const listTemplates = handle(templateRoutes.list, async ({ query }, req, res) => {
  const filter: FilterQuery<PlanTemplateFields> = { published: true };

  if (query.theme !== undefined) filter.theme = query.theme;
  if (query.budget !== undefined) filter.budgetBand = query.budget;
  if (query.days !== undefined) filter.days = query.days;
  else if (query.maxDays !== undefined) filter.days = { $lte: query.maxDays };
  if (query.month !== undefined) filter.bestMonths = query.month;
  if (query.featured !== undefined) filter.featured = query.featured;

  const limit = Math.min(50, Math.max(1, query.limit || 20));

  const templates = await PlanTemplate.find(filter)
    .sort({ featured: -1, usageCount: -1, title: 1 })
    .limit(limit)
    .select(LIST_FIELDS)
    .lean();

  res.set("Cache-Control", "private, max-age=300");
  return { success: true as const, count: templates.length, data: wire(templates) };
});

// GET /api/templates/:slug
export const getTemplate = handle(templateRoutes.get, async ({ params }, req, res) => {
  const template = await PlanTemplate.findOne({ slug: params.slug, published: true })
    .select("-__v -itinerary.activities.placeQuery")
    .lean();
  if (!template) throw new HttpError(404, "Template not found");

  // Places and the photo the 30-day sweep stripped come back for the next viewer. Runs in the
  // background and never throws.
  refreshTemplatePlaces(template, currentUser(req)._id);

  res.set("Cache-Control", "private, max-age=300");
  return success(wire(template));
});

/** The trip as the clone route answers with it: creator and members populated. */
const findTripForResponse = (filter: FilterQuery<TripFields>) =>
  Trip.findOne(filter).populate([
    { path: "createdBy", select: "name email imageUrl" },
    { path: "members.user", select: "name email imageUrl" },
  ]);

type LeanTemplate = Pick<PlanTemplateFields, "slug" | "itinerary">;

interface ClonedSection {
  section: TemplateSection;
  activities: (ActivityInput & { clientRef: string })[];
}

/** A template's days laid onto real dates, as Itinerary documents for one trip. */
function itineraryFor(template: LeanTemplate, tripId: Types.ObjectId, startMs: number) {
  return template.itinerary.map((day) => {
    const sections: ClonedSection[] = [];
    day.activities.forEach((activity, index) => {
      let section = sections.find((s) => s.section === activity.section);
      if (!section) {
        section = { section: activity.section, activities: [] };
        sections.push(section);
      }
      const place = activity.place?.placeId
        ? {
            placeId: activity.place.placeId,
            name: activity.place.name ?? undefined,
            address: activity.place.address ?? undefined,
            lat: activity.place.lat ?? undefined,
            lng: activity.place.lng ?? undefined,
            types: activity.place.types ?? undefined,
            photoRef: activity.place.photoRef ?? undefined,
            fetchedAt: activity.place.fetchedAt ?? undefined,
          }
        : undefined;
      section.activities.push({
        title: activity.title,
        time: activity.time,
        type: activity.type,
        location: activity.placeQuery ?? activity.place?.name,
        notes: activity.notes,
        place,
        estCost: activity.estCost ?? undefined,
        durationMin: activity.durationMin ?? undefined,
        source: "template",
        // Unique within the new trip, so a retried insert can't double a day.
        clientRef: `template:${template.slug}:${day.day}:${index}`,
      });
    });
    return {
      trip: tripId,
      date: normalizeDayKey(startMs + (day.day - 1) * DAY_MS),
      sections,
    };
  });
}

// POST /api/templates/:slug/clone   { startDate: "YYYY-MM-DD", name?, clientRef? }
export const cloneTemplate = handle(templateRoutes.clone, async ({ params, body }, req, res) => {
  const { startDate, name, clientRef } = body;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const userId = currentUser(req)._id;

  const template = await PlanTemplate.findOne({ slug: params.slug, published: true }).lean();
  if (!template) throw new HttpError(404, "Template not found");

  // A retried clone (double tap, a timeout that actually succeeded) returns the first trip.
  if (clientRef) {
    const existing = await findTripForResponse({ createdBy: userId, clientRef });
    if (existing) return success(wire(existing));
  }

  const { destination } = template;
  let tripId: Types.ObjectId;
  try {
    const trip = await Trip.create({
      name: name || `${destination.name} trip`,
      location:
        destination.region && destination.region !== destination.name
          ? `${destination.name}, ${destination.region}`
          : destination.name,
      description: template.summary,
      image: { url: "" },
      startDate: new Date(startMs),
      endDate: new Date(startMs + (template.days - 1) * DAY_MS),
      createdBy: userId,
      members: [{ user: userId, role: "owner" }],
      place: destination.place?.placeId ? destination.place : undefined,
      theme: template.theme,
      source: "template",
      templateRef: template._id,
      clientRef: clientRef || undefined,
    });
    tripId = trip._id;
  } catch (error) {
    // Two identical clones racing: the { createdBy, clientRef } unique index catches the second.
    if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000 && clientRef) {
      const existing = await findTripForResponse({ createdBy: userId, clientRef });
      if (existing) return success(wire(existing));
    }
    throw error;
  }

  try {
    await Itinerary.insertMany(itineraryFor(template, tripId, startMs));
  } catch (error) {
    // Half a clone is worse than none: the user would see a trip with missing days.
    await Trip.deleteOne({ _id: tripId });
    throw error;
  }

  await PlanTemplate.updateOne({ _id: template._id }, { $inc: { usageCount: 1 } });

  const trip = await findTripForResponse({ _id: tripId });
  if (!trip) throw new HttpError(404, "Trip not found");

  res.status(201);
  return success(wire(trip));
});
