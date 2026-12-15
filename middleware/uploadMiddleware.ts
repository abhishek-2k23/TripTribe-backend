// middleware/uploadMiddleware.ts

import type { RequestHandler } from "express";
import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";

import cloudinary from "../config/cloudinary.ts";
import { fileRoutes } from "../contract/files.ts";
import { isPublicScope } from "../lib/files.ts";
import { HttpError } from "../lib/http.ts";

/** A field from a parsed query string or multipart body, or undefined. */
function readField(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null && key in source
    ? (source as Record<string, unknown>)[key] // `key in source` was just checked
    : undefined;
}

const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => {
    // Trip documents are uploaded as `authenticated`, so they are never served from a permanent
    // public URL (design.md D-012). Images rendered straight from a URL stay public — see
    // lib/files.ts for why — and say so with `?scope=public`.
    //
    // The scope is read from the query string, not the body: with multipart, a body field is only
    // parsed if it appears before the file part, and clients can't be relied on to order it.
    const cover = isPublicScope(readField(req.query, "scope") ?? readField(req.body, "scope"));

    return {
      folder: "TripTribe",
      resource_type: "auto", // IMPORTANT → allows image, pdf, docs
      type: cover ? "upload" : "authenticated",
      public_id: Date.now() + "-" + file.originalname,
    };
  },
});

/**
 * Cloudinary's own ceiling is the real limit here — 10MB for images and raw files on the free
 * plan, more for video — and it is enforced remotely, after the whole body has been streamed
 * up. Declaring a limit locally lets an oversized file be rejected before that round trip,
 * with an error the client can actually act on.
 *
 * multer's default is Infinity, so before this there was no local limit at all; a too-large
 * file failed inside Cloudinary and surfaced as an opaque 500.
 */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_BYTES } });

/**
 * Turns upload failures into statuses a client can branch on: 413 for a file over the limit
 * (ours or Cloudinary's), 400 for a malformed multipart request, 502 for anything Cloudinary threw
 * while the file streamed. Without this every one of these became a generic 500.
 */
function uploadError(err: unknown): HttpError {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return new HttpError(413, `File is too large. The limit is ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB.`);
    }
    return new HttpError(400, err.message);
  }

  // Cloudinary reports its own cap as an http_code 400 with this message shape.
  const raw = readField(err, "message");
  const message = typeof raw === "string" && raw ? raw : "Upload failed";
  if (/file size too large|maximum is/i.test(message)) return new HttpError(413, message);

  return new HttpError(502, `Upload failed: ${message}`);
}

/**
 * Streams the request's single `file` part to Cloudinary and sets `req.file`. Only upload
 * failures are translated; it runs after `protect`, whose errors pass through untouched.
 */
export const uploadSingleFile: RequestHandler = (req, res, next) => {
  upload.single(fileRoutes.uploadRaw.multipart.file)(req, res, (err?: unknown) => {
    if (err) next(uploadError(err));
    else next();
  });
};

export default upload;
