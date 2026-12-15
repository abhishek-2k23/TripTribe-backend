// models/Itinerary.model.ts
//
// One document per trip per calendar day → sections → activities → comments.

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

import { ACTIVITY_TYPES } from "../contract/itinerary.ts";

const ACTIVITY_SOURCES = ["manual", "ai", "template"] as const;

const commentSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  text: String,
  createdAt: { type: Date, default: Date.now },
});

const activitySchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    time: String,
    location: String,
    type: {
      type: String,
      enum: ACTIVITY_TYPES,
      default: "Activity",
    },
    notes: String,
    attachment: { type: String, default: null },
    isDone: { type: Boolean, default: false },
    // Structured place, when the activity came from a place search or an AI plan (ai-plan §3.2).
    place: {
      type: new mongoose.Schema(
        {
          placeId: String,
          name: String,
          address: String,
          lat: Number,
          lng: Number,
          types: { type: [String], default: undefined },
          // A Places photo resource name, served through GET /api/places/photo/*.
          photoRef: String,
          // When this copy came from Google; lib/placeFreshness.ts refreshes or strips it after 30 days.
          fetchedAt: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
    estCost: Number, // per person, trip currency
    durationMin: Number,
    source: { type: String, enum: ACTIVITY_SOURCES, default: "manual" },
    // Idempotency key from the creating client or AI accept; a repeat create returns the original.
    clientRef: { type: String, default: undefined },
    // Internal discussion/comments array
    comments: [commentSchema],
  },
  { timestamps: true },
);

const sectionSchema = new mongoose.Schema({
  section: { type: String, required: true },
  activities: [activitySchema],
});

const itinerarySchema = new mongoose.Schema(
  {
    trip: { type: mongoose.Schema.Types.ObjectId, ref: "Trip", required: true },
    date: { type: Date, required: true },
    // Each day has multiple "sections" (e.g., "Golden Pavilion Visit")
    sections: [sectionSchema],
  },
  { timestamps: true },
);

// Day lookups match a date window (see lib/itinerary.ts), so this index serves them, and it is
// unique so a trip can only ever hold one document per stored day key (design.md D-013).
//
// It only bites once the stored keys are normalized: days written by the web sit at local midnight,
// so two shapes of the same calendar day are still two different values. scripts/dedupe-itinerary-days.ts
// merges any forks and moves every day onto UTC midnight; run it before trusting this index.
itinerarySchema.index({ trip: 1, date: 1 }, { unique: true });
itinerarySchema.index({ "sections.activities.clientRef": 1 }, { sparse: true });

export type ActivityFields = InferSchemaType<typeof activitySchema>;
export type ItineraryFields = InferSchemaType<typeof itinerarySchema>;
export type ItineraryDocument = HydratedDocument<ItineraryFields>;

const Itinerary = mongoose.model("Itinerary", itinerarySchema);
export default Itinerary;
