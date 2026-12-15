// controllers/upload.controller.ts

import mongoose from "mongoose";

import { fileRoutes } from "../contract/files.ts";
import { SIGNED_URL_TTL_SECONDS, parseDeliveryUrl, signedFileUrl, withDeliveryUrl } from "../lib/files.ts";
import { HttpError, handle, success } from "../lib/http.ts";
import { createIdempotent, readClientRef } from "../lib/idempotency.ts";
import { bumpRevisionFor } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip, findMember } from "../middleware/membership.ts";
import File from "../models/file.model.ts";
import Trip from "../models/trip.model.ts";
import type { UserDocument } from "../models/user.model.ts";

/** What a file's `uploadedBy` is populated with for the UI cards. */
const UPLOADER_FIELDS = "name imageUrl";
type Uploader = Pick<UserDocument, "_id" | "name" | "imageUrl">;

/**
 * Step 1 of a two-step upload: the bytes are already in Cloudinary by the time this runs (multer
 * streams them before the handler). No membership check is possible — this same route uploads trip
 * cover images, chosen before the trip exists — so the trip is checked at finalize, where the
 * record is written.
 *
 * Add `?scope=public` for a cover image; anything else is treated as a trip document and uploaded
 * as an authenticated asset (design.md D-012).
 */
export const uploadFileInitial = handle(fileRoutes.uploadRaw, async (input, req) => {
  if (!req.file) throw new HttpError(400, "No file uploaded");

  // The storage adapter surfaces only the delivery URL, which is where the rest of it lives.
  const delivery = parseDeliveryUrl(req.file.path);

  return success({
    // For an authenticated asset this URL will not load on its own; finalize drops it and
    // clients ask for a signed one. It is returned so a cover upload can keep using it.
    url: req.file.path,
    public_id: req.file.filename,
    originalName: req.file.originalname,
    mimetype: req.file.mimetype,
    size: req.file.size,
    ...delivery,
  });
});

// requireTripMember has verified the trip, so `currentTrip(req)` is authoritative.
export const finalizeFileRecord = handle(fileRoutes.finalize, async ({ body }, req, res) => {
  const { name, category, notes, url, public_id, fileType, size, resourceType, deliveryType, format } = body;

  const tripId = currentTrip(req).trip._id;
  // Trust the upload response when it came back, and fall back to reading the URL again.
  const delivery = {
    resourceType: resourceType ?? undefined,
    deliveryType: deliveryType ?? undefined,
    format: format ?? undefined,
    ...(!deliveryType ? parseDeliveryUrl(url) : {}),
  };
  const authenticated = delivery.deliveryType === "authenticated";

  const fileExtension = name.split(".").pop();

  const { document: newFile, created } = await createIdempotent(File, {
    scope: { tripId },
    clientRef: readClientRef(body),
    data: {
      tripId,
      uploadedBy: currentUser(req)._id,
      name,
      category,
      notes,
      // An authenticated asset has no durable URL worth keeping.
      url: authenticated ? undefined : url,
      public_id,
      resourceType: delivery.resourceType,
      deliveryType: delivery.deliveryType,
      format: delivery.format,
      fileType,
      fileExtension,
      size,
    },
  });

  // Uploading a file emits no socket event, so the revision bump is what tells other members
  // there is something new to fetch (design.md D-010).
  if (created) await bumpRevisionFor(req, tripId, "files");

  // Populate user info (name/image) for the UI cards
  const populatedFile = await newFile.populate<{ uploadedBy: Uploader }>("uploadedBy", UPLOADER_FIELDS);

  res.status(created ? 201 : 200);
  return success(withDeliveryUrl(populatedFile));
});

export const getTripFiles = handle(fileRoutes.list, async (input, req) => {
  const tripId = currentTrip(req).trip._id;

  // Every file for the trip, newest first.
  const files = await File.find({ tripId })
    .populate<{ uploadedBy: Uploader }>("uploadedBy", UPLOADER_FIELDS)
    .sort({ createdAt: -1 });

  // Each authenticated file carries a freshly signed URL in the same `url` field the stored
  // public URL used to occupy, so listing a trip's files is still one request.
  return { success: true as const, count: files.length, data: files.map((file) => withDeliveryUrl(file)) };
});

/**
 * A fresh signed URL for one file. Clients call this before previewing, downloading or sharing,
 * because the one they were given expires (design.md D-012, D-025).
 *
 * Membership is resolved from the file's own trip rather than a supplied trip id.
 */
export const getFileUrl = handle(fileRoutes.url, async ({ params }, req) => {
  const { fileId } = params;
  if (!mongoose.isValidObjectId(fileId)) throw new HttpError(400, "Invalid file id");

  const file = await File.findById(fileId);
  if (!file) throw new HttpError(404, "File not found");

  const trip = await Trip.findById(file.tripId).select("members");
  if (!trip || !findMember(trip, currentUser(req)._id)) {
    throw new HttpError(403, "You are not part of this trip");
  }

  const signed = signedFileUrl(file);
  const url = signed ?? file.url;
  if (!url) throw new HttpError(404, "This file has no stored copy");

  return success({
    url,
    // A public legacy asset never expires; only signed URLs do.
    expiresAt: signed ? new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString() : null,
  });
});
