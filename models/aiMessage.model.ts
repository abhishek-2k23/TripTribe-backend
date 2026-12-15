// models/aiMessage.model.ts

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

const aiMessageSchema = new mongoose.Schema(
  {
    thread: { type: mongoose.Schema.Types.ObjectId, ref: "AiThread", required: true },
    // The thread owner, on both sides of the conversation — so export and deletion find everything.
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true },
    suggestions: [{ type: String }],
    job: { type: mongoose.Schema.Types.ObjectId, ref: "AiJob", default: null },
  },
  { timestamps: true }
);

aiMessageSchema.index({ thread: 1, createdAt: 1 });

export type AiMessageFields = InferSchemaType<typeof aiMessageSchema>;
export type AiMessageDocument = HydratedDocument<AiMessageFields>;

const AiMessage = mongoose.model("AiMessage", aiMessageSchema);
export default AiMessage;
