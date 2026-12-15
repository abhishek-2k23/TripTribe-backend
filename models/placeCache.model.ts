// models/placeCache.model.ts

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

/**
 * Places fetched from Google, so repeat lookups don't bill again. Google's terms allow storing
 * place IDs indefinitely but limit how long other place content may be cached — entries expire
 * after 30 days via the TTL index. Re-check the current Maps Platform terms before changing that.
 */
const placeCacheSchema = new mongoose.Schema(
  {
    placeId: { type: String, required: true, unique: true },
    name: String,
    address: String,
    lat: Number,
    lng: Number,
    types: [String],
    country: String,
    admin1: String,
    priceLevel: Number,
    rating: Number,
    openingHours: { type: mongoose.Schema.Types.Mixed, default: null },
    // `[{ ref, width, height, attributions: [{ name, uri }] }]`, from a Pro-tier lookup. Absent when
    // only an AI search has seen the place, so the first picker or details lookup fills it in.
    photos: { type: mongoose.Schema.Types.Mixed, default: undefined },
    fetchedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
  },
  { timestamps: false }
);

placeCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });


export type PlaceCacheFields = InferSchemaType<typeof placeCacheSchema>;
export type PlaceCacheDocument = HydratedDocument<PlaceCacheFields>;

const PlaceCache = mongoose.model("PlaceCache", placeCacheSchema);
export default PlaceCache;
