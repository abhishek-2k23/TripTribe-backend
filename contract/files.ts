// contract/files.ts — trip documents and images, uploaded to Cloudinary in two steps.
//
// 1. `POST /files/upload-raw` (multipart, one `file` part) puts the bytes in Cloudinary and answers
//    with the provider's values (`RawUpload`). Covers and other images rendered straight from a URL
//    add `?scope=public`; everything else is stored as an authenticated asset with no lasting URL.
// 2. `POST /files/finalize` writes the trip's file record from those values plus what the user typed.

import { z } from "zod";

import { Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { UserSummary } from "./users.ts";

export const FILE_CATEGORIES = ["Bookings", "Tickets", "Photos", "Guides", "General"] as const;
export const FileCategory = z.enum(FILE_CATEGORIES);
export type FileCategory = z.infer<typeof FileCategory>;

/** Cloudinary's classification. PDFs are filed under `image`, not `raw`. */
export const FileResourceType = z.enum(["image", "video", "raw"]);
export type FileResourceType = z.infer<typeof FileResourceType>;

/** `authenticated` for documents: never served without a signature. */
export const FileDeliveryType = z.enum(["upload", "authenticated", "private"]);
export type FileDeliveryType = z.infer<typeof FileDeliveryType>;

/** `public` keeps a durable URL; anything else (the default, `document`) is stored authenticated. */
export const UploadQuery = z.object({
  scope: z.string().optional(),
});
export type UploadQuery = z.input<typeof UploadQuery>;

/** `POST /files/upload-raw`. Pass `resourceType`, `deliveryType` and `format` to finalize unchanged. */
export const RawUpload = z.object({
  /** Only durable for a `scope=public` upload; a document's URL won't load on its own. */
  url: z.string(),
  public_id: z.string(),
  originalName: z.string(),
  mimetype: z.string(),
  /** Bytes. */
  size: z.number(),
  resourceType: FileResourceType.optional(),
  deliveryType: FileDeliveryType.optional(),
  format: z.string().optional(),
});
export type RawUpload = z.infer<typeof RawUpload>;

const requiredName = "name and public_id are required";

export const FinalizeFileBody = z.object({
  tripId: z.string({ error: "tripId is required" }),
  /** Include the extension: `fileExtension` is the text after the last `.`. */
  name: z.string({ error: requiredName }).min(1, requiredName),
  category: FileCategory.optional(),
  notes: z.string().optional(),
  /** From the upload. Not stored for an authenticated document. */
  url: z.string().optional(),
  public_id: z.string({ error: requiredName }).min(1, requiredName),
  resourceType: FileResourceType.nullish(),
  deliveryType: FileDeliveryType.nullish(),
  format: z.string().nullish(),
  /** Usually the upload's `mimetype`. */
  fileType: z.string().optional(),
  /** Bytes. */
  size: z.number().nonnegative("size can't be negative.").optional(),
  /** Idempotency key; a replay answers 200 with the record that exists. Anything but a string is ignored. */
  clientRef: z.string().optional().catch(undefined),
});
export type FinalizeFileBody = z.input<typeof FinalizeFileBody>;

export const TripFile = z.object({
  _id: Id,
  tripId: Id,
  uploadedBy: ref(UserSummary),
  name: z.string(),
  category: FileCategory,
  notes: z.string().nullish(),
  /**
   * For an authenticated file, a signed URL minted for this response that expires at
   * `urlExpiresAt`: don't cache it, ask `GET /files/:fileId/url` for another.
   */
  url: z.string().nullish(),
  /** When `url` stops working. Absent on public files, which don't expire. */
  urlExpiresAt: IsoDateTime.optional(),
  public_id: z.string(),
  resourceType: FileResourceType.nullish(),
  deliveryType: FileDeliveryType.nullish(),
  format: z.string().nullish(),
  fileType: z.string().nullish(),
  fileExtension: z.string().nullish(),
  size: z.number().nullish(),
  clientRef: z.string().nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type TripFile = z.infer<typeof TripFile>;

export const FileUrl = z.object({
  url: z.string(),
  /** null for a public file, whose URL doesn't expire. */
  expiresAt: IsoDateTime.nullable(),
});
export type FileUrl = z.infer<typeof FileUrl>;

export const fileRoutes = {
  /** Multipart, one `file` part, 25 MB at most (413 above that). Any signed-in user: covers are uploaded before their trip exists. */
  uploadRaw: route({
    method: "POST",
    path: "/files/upload-raw",
    multipart: { file: "file" },
    query: UploadQuery,
    response: ok(RawUpload),
  }),
  /** Trip member. 201, or 200 when `clientRef` was already finalized. */
  finalize: route({ method: "POST", path: "/files/finalize", body: FinalizeFileBody, response: ok(TripFile) }),
  /** A fresh URL for one file; call it right before previewing, downloading or sharing. */
  url: route({ method: "GET", path: "/files/:fileId/url", response: ok(FileUrl) }),
  /** Trip member. Newest first. */
  list: route({
    method: "GET",
    path: "/files/:tripId",
    response: z.object({ success: z.literal(true), count: z.number().int(), data: z.array(TripFile) }),
  }),
};
