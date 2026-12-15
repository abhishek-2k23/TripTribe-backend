// models/aiJob.model.ts

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

import { AI_JOB_KINDS, AI_JOB_STATUSES, AI_STEP_STATUSES } from "../contract/ai.ts";

/**
 * One AI action — a chat reply, a packing list, a receipt scan or a trip plan — run as a background
 * job. `steps` drives the progress UI; `usage` and `apiCalls` are the cost record (ai-plan §11).
 */
const stepSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    label: { type: String },
    status: { type: String, enum: AI_STEP_STATUSES, default: "pending" },
    startedAt: Date,
    finishedAt: Date,
  },
  { _id: false }
);

const usageSchema = new mongoose.Schema(
  {
    step: String,
    model: String,
    input_tokens: Number,
    output_tokens: Number,
    cache_creation_input_tokens: Number,
    cache_read_input_tokens: Number,
    stop_reason: String,
    at: Date,
  },
  { _id: false }
);

const aiJobSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: AI_JOB_KINDS, required: true },
    status: {
      type: String,
      enum: AI_JOB_STATUSES,
      default: "queued",
    },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: "Trip", default: null },
    thread: { type: mongoose.Schema.Types.ObjectId, ref: "AiThread", default: null },
    input: { type: mongoose.Schema.Types.Mixed, default: {} },
    cost: { type: Number, required: true },
    // Whose credits paid: the requester's own, or the trip's shared pool (ai-plan §8.3).
    fundedBy: { type: String, enum: ["user", "pool"], default: "user" },
    steps: [stepSchema],
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    proposal: { type: mongoose.Schema.Types.ObjectId, ref: "ItineraryProposal", default: null },
    usage: [usageSchema],
    apiCalls: {
      places: { type: Number, default: 0 },
      routes: { type: Number, default: 0 },
      weather: { type: Number, default: 0 },
    },
    error: {
      code: String,
      message: String,
    },
    cancelRequested: { type: Boolean, default: false },
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);

aiJobSchema.index({ user: 1, createdAt: -1 });
aiJobSchema.index({ status: 1, updatedAt: 1 });
aiJobSchema.index({ trip: 1, kind: 1, status: 1 });

/**
 * `input` and `result` are Mixed: what a job was asked and what it produced, per kind. They're
 * `unknown` here so every reader parses them (lib/ai/handlers, controllers/ai.controller.ts).
 */
export type AiJobFields = Omit<InferSchemaType<typeof aiJobSchema>, "input" | "result"> & {
  input: unknown;
  result: unknown;
};
export type AiJobDocument = HydratedDocument<AiJobFields>;

const AiJob = mongoose.model<AiJobFields>("AiJob", aiJobSchema);
export default AiJob;
