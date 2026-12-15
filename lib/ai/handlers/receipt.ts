// lib/ai/handlers/receipt.ts
//
// Receipt photo → a draft expense for the Add Expense sheet (design.md D-036). Never saved as an
// expense here, and the image is deleted as soon as it has been read.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import type { ReceiptDraft, ReceiptResult } from "../../../contract/ai.ts";
import AiUpload from "../../../models/aiUpload.model.ts";
import Trip from "../../../models/trip.model.ts";
import { callStructured } from "../client.ts";
import { JobFailure } from "../errors.ts";
import { memo } from "../runner.ts";
import { RECEIPT_PROMPT_V1 } from "../prompts.ts";
import { RECEIPT_OUTPUT, ReceiptOutput } from "../schemas.ts";
import { type JobHandler, loadJob } from "./shared.ts";

/** The image types Claude reads; the upload route accepts only these. */
const ImageMediaType = z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const positiveOrNull = (value: number | null): number | null =>
  value !== null && Number.isFinite(value) && value > 0 ? value : null;

function toExpenseDraft(receipt: ReceiptOutput, tripCurrency: string | null): ReceiptDraft {
  const currency = receipt.currency?.toUpperCase().slice(0, 3) || null;
  const items = receipt.lineItems
    .filter((item) => item.description.trim())
    .map((item) =>
      item.amount !== null && Number.isFinite(item.amount)
        ? `${item.description.trim()} ${item.amount}`
        : item.description.trim(),
    );

  return {
    title: receipt.suggestedTitle.trim() || receipt.merchant?.trim() || "Receipt",
    amount: positiveOrNull(receipt.total),
    currency,
    tripCurrency,
    currencyMismatch: Boolean(currency && tripCurrency && currency !== tripCurrency),
    category: receipt.suggestedCategory,
    description: items.length ? `Items: ${items.join(", ")}`.slice(0, 500) : "",
    merchant: receipt.merchant,
    date: receipt.date !== null && /^\d{4}-\d{2}-\d{2}$/.test(receipt.date) ? receipt.date : null,
    subtotal: positiveOrNull(receipt.subtotal),
    tax: positiveOrNull(receipt.tax),
    unreadable: receipt.unreadable,
  };
}

export const receiptHandler: JobHandler<ReceiptResult> = async ({ jobId, step, runStep }) => {
  const job = await loadJob(step, jobId);

  const receipt = await runStep("read", ReceiptOutput, async () => {
    const upload = await AiUpload.findOne({ job: jobId });
    if (!upload) {
      throw new JobFailure("RECEIPT_EXPIRED", "The receipt photo is no longer available. Upload it again.");
    }
    const mediaType = ImageMediaType.safeParse(upload.mimeType);
    if (!mediaType.success) {
      throw new JobFailure("RECEIPT_UNSUPPORTED", "That photo format can't be read. Try a JPEG or PNG.");
    }
    const content: Anthropic.ContentBlockParam[] = [
      {
        type: "image",
        source: { type: "base64", media_type: mediaType.data, data: upload.data.toString("base64") },
      },
      { type: "text", text: "Read this receipt." },
    ];
    const { data, usage } = await callStructured({
      step: "receipt",
      system: RECEIPT_PROMPT_V1,
      messages: [{ role: "user", content }],
      output: RECEIPT_OUTPUT,
    });
    return { value: data, usage: [usage] };
  });

  await step.run("discard-image", async () => {
    await AiUpload.deleteMany({ job: jobId });
    return true;
  });

  const tripId = job.trip ?? null;
  const tripCurrency = tripId
    ? await memo(step, "trip-currency", z.string().nullable(), async () => {
        const trip = await Trip.findById(tripId).select("budget.currency").lean();
        return trip?.budget?.currency ?? null;
      })
    : null;

  return { tripId, draft: toExpenseDraft(receipt, tripCurrency) };
};
