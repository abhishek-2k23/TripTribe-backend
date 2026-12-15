// lib/ai/handlers/index.ts — the handler for each job kind.

import type { AiJobKind, AiJobResult } from "../../../contract/ai.ts";
import { chatHandler } from "./chat.ts";
import { packingHandler } from "./packing.ts";
import { planHandler } from "./plan.ts";
import { receiptHandler } from "./receipt.ts";
import type { JobHandler } from "./shared.ts";

export const handlers: Record<AiJobKind, JobHandler<AiJobResult>> = {
  chat: chatHandler,
  packing: packingHandler,
  receipt: receiptHandler,
  plan: planHandler,
};
