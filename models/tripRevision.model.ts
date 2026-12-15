// models/tripRevision.model.ts
//
// One counter per trip section (design.md D-010).
//
// Socket events delivered while a client is disconnected are simply gone, and six writes emitted
// nothing at all. Rather than poll — which is dead weight in the background, where iOS suspends the
// timer anyway, and multiplies rate-limit pressure — each write bumps a counter, and a client
// compares counters once on reconnect and once on foreground. Only the sections whose number moved
// are refetched.

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

import { TRIP_SECTIONS, type TripSection } from "../contract/sync.ts";

/** The units a client refetches independently. */
export { TRIP_SECTIONS, type TripSection };

const sectionCounters = {
  trip: { type: Number, default: 0 },
  members: { type: Number, default: 0 },
  itinerary: { type: Number, default: 0 },
  expenses: { type: Number, default: 0 },
  budget: { type: Number, default: 0 },
  checklist: { type: Number, default: 0 },
  discussion: { type: Number, default: 0 },
  files: { type: Number, default: 0 },
} satisfies Record<TripSection, unknown>;

const tripRevisionSchema = new mongoose.Schema(
  {
    trip: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Trip",
      required: true,
      unique: true,
      index: true,
    },
    sections: new mongoose.Schema(sectionCounters, { _id: false }),
  },
  { timestamps: true }
);

export type TripRevisionFields = InferSchemaType<typeof tripRevisionSchema>;
export type TripRevisionDocument = HydratedDocument<TripRevisionFields>;

const TripRevision = mongoose.model("TripRevision", tripRevisionSchema);
export default TripRevision;
