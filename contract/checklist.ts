// contract/checklist.ts — one shared checklist per trip: categories → items, ticked per person.

import { z } from "zod";

import { Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { UserSummary } from "./users.ts";

const OBJECT_ID = /^[a-f\d]{24}$/i;
const idParam = (name: string) => z.string().regex(OBJECT_ID, `Invalid ${name}.`);

/** Done for a person when their id is in `completedBy` (populated on reads and toggles). */
export const ChecklistItem = z.object({
  _id: Id,
  title: z.string(),
  completedBy: z.array(ref(UserSummary)),
});
export type ChecklistItem = z.infer<typeof ChecklistItem>;

export const ChecklistCategory = z.object({
  _id: Id,
  name: z.string(),
  items: z.array(ChecklistItem),
});
export type ChecklistCategory = z.infer<typeof ChecklistCategory>;

export const Checklist = z.object({
  /** Absent when the trip has no checklist yet (the response is then `{ tripId, categories: [] }`). */
  _id: Id.optional(),
  /** The trip's id, stored as a plain string. */
  tripId: z.string(),
  categories: z.array(ChecklistCategory),
  createdAt: IsoDateTime.optional(),
  updatedAt: IsoDateTime.optional(),
});
export type Checklist = z.infer<typeof Checklist>;

export const AddChecklistItemsBody = z.object({
  /** Matched case-insensitively against existing categories; a new one is created otherwise. */
  categoryName: z.string({ error: "Category name is required." }).trim().min(1, "Category name is required."),
  /** Titles already in the category (case-insensitive) are skipped; all duplicates is a 400. */
  itemNames: z
    .array(z.string({ error: "Item names must be text." }).trim().min(1, "Item names can't be empty."), {
      error: "Please provide an array of items.",
    })
    .min(1, "Please provide an array of items."),
});
export type AddChecklistItemsBody = z.input<typeof AddChecklistItemsBody>;

export const ToggleChecklistItemParams = z.object({
  tripId: idParam("trip id"),
  categoryId: idParam("category id"),
  itemId: idParam("item id"),
});

export const ToggleChecklistItemBody = z.object({
  /** The target state for the caller, not a flip: a replay lands on the same value. */
  isChecked: z.boolean({ error: "isChecked must be true or false" }),
});
export type ToggleChecklistItemBody = z.input<typeof ToggleChecklistItemBody>;

export const checklistRoutes = {
  /** Owner or editor. Emits `checklist_updated` with the categories. `completedBy` is ids here. */
  addItems: route({
    method: "POST",
    path: "/checklist/addItems/:tripId",
    body: AddChecklistItemsBody,
    response: ok(Checklist),
  }),
  forTrip: route({ method: "GET", path: "/checklist/fetchLists/:tripId", response: ok(Checklist) }),
  /**
   * Note the literal `checklist` segment. Answers with the single updated item, not the checklist.
   * Emits `task_toggled` with `{ categoryId, itemId, updatedItem }`.
   */
  toggleItem: route({
    method: "POST",
    path: "/checklist/:tripId/checklist/:categoryId/items/:itemId",
    params: ToggleChecklistItemParams,
    body: ToggleChecklistItemBody,
    response: ok(ChecklistItem),
  }),
};
