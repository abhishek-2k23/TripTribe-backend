import crypto from "node:crypto"
import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose"

export const TRIP_ROLES = ["owner", "editor", "viewer"] as const
export type TripRole = (typeof TRIP_ROLES)[number]

const memberSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    role: {
      type: String,
      enum: TRIP_ROLES,
      default: "viewer",
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false },
)

const budgetCategoriesSchema = new mongoose.Schema(
  {
    Food: { type: Number, default: 1000 },
    Transport: { type: Number, default: 1000 },
    Activities: { type: Number, default: 1000 },
    Hotel: { type: Number, default: 1000 },
    Shopping: { type: Number, default: 1000 },
    Other: { type: Number, default: 1000 },
  },
  { _id: false },
)

const budgetSchema = new mongoose.Schema(
  {
    total: { type: Number, default: 6000 },
    currency: { type: String, default: "INR" },
    categories: { type: budgetCategoriesSchema, default: () => ({}), required: true },
  },
  { _id: false },
)

const tripSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    location: {
      type: String,
      required: true,
    },
    description: String,
    image: {
      url: String,
      public_id: String,
    },

    // Generated before validation (below), so every saved trip has one.
    inviteCode: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    members: [memberSchema],

    startDate: {
      type: Date,
      required: true,
    },

    endDate: {
      type: Date,
      required: true,
    },
    
    // Always present: every field has a default, filled in on read for trips stored without one.
    budget: { type: budgetSchema, default: () => ({}), required: true },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // Structured destination beside the free-text `location` (ai-plan §3.1). `location` stays what
    // people see; `place` is resolved from it lazily (lib/tripPlace.js), or set directly when a trip
    // is created from a template.
    place: {
      type: new mongoose.Schema(
        {
          placeId: String,
          name: String,
          address: String,
          lat: Number,
          lng: Number,
          country: String,
          admin1: String,
          types: [String],
          // When this copy came from Google; lib/placeFreshness.js refreshes or strips it after 30 days.
          fetchedAt: Date,
        },
        { _id: false }
      ),
      default: undefined,
    },
    theme: {
      type: String,
      enum: ["monsoon", "mountain", "coast", "desert", "heritage", "wild", "city"],
      default: undefined,
    },
    // When the server last tried to resolve `place` from `location`. A location Google can't match
    // is retried weekly at most, not on every open (lib/tripPlace.js).
    placeLookupAt: { type: Date, default: undefined },
    source: { type: String, enum: ["manual", "ai", "template"], default: undefined },
    templateRef: { type: mongoose.Schema.Types.ObjectId, ref: "PlanTemplate", default: undefined },
    // Idempotency key for a create that can be retried (template clone); unique per creator.
    clientRef: { type: String, default: undefined },
  },
  { timestamps: true },
)

tripSchema.index(
  { createdBy: 1, clientRef: 1 },
  { unique: true, partialFilterExpression: { clientRef: { $type: "string" } } },
)

// Generate invite code automatically. Before validation rather than before save, so `required`
// above holds and insertMany (which validates but doesn't run save hooks) gets one too.
tripSchema.pre("validate", function () {
  if (!this.inviteCode) {
    this.inviteCode = crypto.randomBytes(4).toString("hex")
  }
})

tripSchema.pre("validate", function () {
  if (this.startDate && this.endDate && this.endDate < this.startDate) {
    throw new Error("End date cannot be before start date")
  }
})

export type TripFields = InferSchemaType<typeof tripSchema>
export type TripDocument = HydratedDocument<TripFields>

const Trip = mongoose.model("Trip", tripSchema)
export default Trip
