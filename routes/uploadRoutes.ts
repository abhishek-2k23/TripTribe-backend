// routes/uploadRoutes.ts — mounted at /api/files.

import { fileRoutes } from "../contract/files.ts";
import { finalizeFileRecord, getFileUrl, getTripFiles, uploadFileInitial } from "../controllers/upload.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";
import { uploadSingleFile } from "../middleware/uploadMiddleware.ts";

const router = contractRouter("/files");

// Step 1: Physical upload to Cloudinary.
// No membership check is possible here: this same route uploads trip cover images, which are
// chosen before the trip exists. The trip is checked at step 2, where the file record is written.
// uploadSingleFile turns a multer or Cloudinary failure into a real status (413/400/502) instead of
// the generic 500.
register(router, fileRoutes.uploadRaw, protect, uploadSingleFile, uploadFileInitial);

// Step 2: Save user-edited metadata (Name, Category, Notes)
register(router, fileRoutes.finalize, protect, requireTripMember(), finalizeFileRecord);

// A fresh short-lived URL for one file (design.md D-012). Stored delivery URLs are no longer
// permanent, so a client asks for one of these before previewing, downloading or sharing.
register(router, fileRoutes.url, protect, getFileUrl);

// Get files for the trip
register(router, fileRoutes.list, protect, requireTripMember(), getTripFiles);

export default router.router;
