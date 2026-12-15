// controllers/checklist.controller.ts
//
// Every route runs behind requireTripMember for the path's `tripId`. The checklist stores that id
// as a plain string (models/checklist.model.ts).


import { checklistRoutes } from "../contract/checklist.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { bumpRevisionFor, socketServer } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip } from "../middleware/membership.ts";
import Checklist from "../models/checklist.model.ts";

const COMPLETED_BY_FIELDS = "name imageUrl";

// POST /api/checklist/addItems/:tripId   (owner or editor)
export const bulkAddChecklistItems = handle(checklistRoutes.addItems, async ({ params, body }, req) => {
  const { tripId } = params;
  const { categoryName, itemNames } = body;

  let checklist = await Checklist.findOne({ tripId });

  if (!checklist) {
    // A trip's first items: the checklist is created with them.
    checklist = new Checklist({
      tripId,
      categories: [{ name: categoryName, items: itemNames.map((title) => ({ title })) }],
    });
  } else {
    // Category names match case-insensitively.
    const category = checklist.categories.find((cat) => cat.name.toLowerCase() === categoryName.toLowerCase());

    if (category) {
      const existingTitles = category.items.map((item) => item.title.toLowerCase());
      const uniqueNewItems = itemNames
        .filter((title) => !existingTitles.includes(title.toLowerCase()))
        .map((title) => ({ title }));

      if (uniqueNewItems.length === 0) throw new HttpError(400, "Items already exist.");
      category.items.push(...uniqueNewItems);
    } else {
      checklist.categories.push({ name: categoryName, items: itemNames.map((title) => ({ title })) });
    }
  }

  await checklist.save();

  // Everyone in the trip gets the updated categories.
  socketServer(req)?.to(tripId).emit("checklist_updated", checklist.categories);
  await bumpRevisionFor(req, currentTrip(req).trip._id, "checklist");

  return success(wire(checklist));
});

// POST /api/checklist/:tripId/checklist/:categoryId/items/:itemId   { isChecked }
export const toggleItem = handle(checklistRoutes.toggleItem, async ({ params, body }, req) => {
  const { tripId, categoryId, itemId } = params;
  const userId = currentUser(req)._id;

  // An explicit target state, not a flip (design.md D-022): a replayed toggle must be harmless.
  const updateAction = body.isChecked
    ? { $addToSet: { "categories.$[cat].items.$[itm].completedBy": userId } }
    : { $pull: { "categories.$[cat].items.$[itm].completedBy": userId } };

  const checklist = await Checklist.findOneAndUpdate({ tripId }, updateAction, {
    arrayFilters: [{ "cat._id": categoryId }, { "itm._id": itemId }],
    new: true,
  }).populate("categories.items.completedBy", COMPLETED_BY_FIELDS);

  const updatedItem = checklist?.categories.id(categoryId)?.items.id(itemId);
  if (!updatedItem) throw new HttpError(404, "Checklist item not found");

  socketServer(req)?.to(tripId).emit("task_toggled", { categoryId, itemId, updatedItem });
  await bumpRevisionFor(req, currentTrip(req).trip._id, "checklist");

  return success(wire(updatedItem));
});

// GET /api/checklist/fetchLists/:tripId
export const getTripChecklist = handle(checklistRoutes.forTrip, async ({ params }) => {
  const { tripId } = params;

  const checklist = await Checklist.findOne({ tripId })
    .populate({ path: "categories.items.completedBy", select: COMPLETED_BY_FIELDS })
    .lean();

  // No checklist yet: an empty one, without `_id` or timestamps.
  if (!checklist) return success({ tripId, categories: [] });

  // Items stored before `completedBy` had a default may lack it.
  const categories = checklist.categories.map((category) => ({
    ...category,
    items: category.items.map((item) => ({ ...item, completedBy: item.completedBy ?? [] })),
  }));

  return success(wire({ ...checklist, categories }));
});
