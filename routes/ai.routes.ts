// routes/ai.routes.ts — mounted at /api/ai (index.ts).

import type { RequestHandler } from "express";
import multer from "multer";

import { aiRoutes } from "../contract/ai.ts";
import {
  acceptProposal,
  cancelJob,
  createThread,
  deleteThread,
  getAiStatus,
  getJob,
  getProposal,
  getThreadMessages,
  listThreads,
  listTripPlans,
  rejectProposal,
  requestPackingList,
  requestPlan,
  requestReceiptScan,
  requireAi,
  requirePlanner,
  sendChatMessage,
} from "../controllers/ai.controller.ts";
import { contractRouter, HttpError, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

const router = contractRouter("/ai");

// Receipt images are held in memory and stored only until the job reads them (models/aiUpload.model.ts).
const RECEIPT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, RECEIPT_TYPES.includes(file.mimetype)),
}).single(aiRoutes.receipt.multipart.file);

/** Reads the `image` part; multer's own errors become a 413 (too large) or a 400. */
const receiptImage: RequestHandler = (req, res, next) => {
  receiptUpload(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      next(new HttpError(tooLarge ? 413 : 400, tooLarge ? "Receipt photos can be up to 5 MB." : error.message));
      return;
    }
    next(error);
  });
};

register(router, aiRoutes.status, protect, getAiStatus);

register(router, aiRoutes.createThread, protect, requireAi, createThread);
register(router, aiRoutes.listThreads, protect, listThreads);
register(router, aiRoutes.threadMessages, protect, getThreadMessages);
register(router, aiRoutes.deleteThread, protect, deleteThread);

register(router, aiRoutes.chat, protect, requireAi, sendChatMessage);
register(router, aiRoutes.packingList, protect, requireAi, requestPackingList);
register(router, aiRoutes.receipt, protect, requireAi, receiptImage, requestReceiptScan);
register(router, aiRoutes.plan, protect, requireAi, requirePlanner, requestPlan);
register(router, aiRoutes.plans, protect, listTripPlans);

register(router, aiRoutes.job, protect, getJob);
register(router, aiRoutes.cancelJob, protect, cancelJob);

register(router, aiRoutes.proposal, protect, getProposal);
register(router, aiRoutes.acceptProposal, protect, acceptProposal);
register(router, aiRoutes.rejectProposal, protect, rejectProposal);

export default router.router;
