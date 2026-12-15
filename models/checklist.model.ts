// models/checklist.model.ts
//
// One checklist per trip: categories → items. Completion is per user: an item is done for someone
// when their id is in `completedBy`.

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

const checklistItemSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    completedBy: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
  },
  { _id: true },
);

const categorySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
  },
  items: [checklistItemSchema],
});

const checklistSchema = new mongoose.Schema(
  {
    // Stored as a string, not an ObjectId; clients and queries rely on that.
    tripId: {
      type: String,
      required: true,
      index: true,
    },
    categories: [categorySchema],
  },
  { timestamps: true },
);

export type ChecklistFields = InferSchemaType<typeof checklistSchema>;
export type ChecklistDocument = HydratedDocument<ChecklistFields>;

const Checklist = mongoose.model("Checklist", checklistSchema);
export default Checklist;
