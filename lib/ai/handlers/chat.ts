// lib/ai/handlers/chat.ts
//
// A chat reply. The user's message was saved when the request came in; this writes the answer.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import type { ChatResult } from "../../../contract/ai.ts";
import { Id } from "../../../contract/http.ts";
import AiMessage from "../../../models/aiMessage.model.ts";
import AiThread from "../../../models/aiThread.model.ts";
import { callStructured } from "../client.ts";
import { chatTripContext, loadTripSnapshot, type TripSnapshot } from "../context.ts";
import { JobFailure } from "../errors.ts";
import { memo } from "../runner.ts";
import { CHAT_PROMPT_V1 } from "../prompts.ts";
import { CHAT_OUTPUT, ChatOutput } from "../schemas.ts";
import { type JobHandler, loadJob } from "./shared.ts";

const HISTORY_LIMIT = 20;

/** Claude messages as they're memoized between steps: plain text, or text blocks. */
const ClaudeMessages = z.array(
  z.object({
    role: z.enum(["user", "assistant"]),
    content: z.union([z.string(), z.array(z.object({ type: z.literal("text"), text: z.string() }))]),
  }),
);
type ClaudeMessages = z.infer<typeof ClaudeMessages>;

function toClaudeMessages(
  history: readonly { role: "user" | "assistant"; content: string }[],
  trip: TripSnapshot | null,
): ClaudeMessages {
  const turns: ClaudeMessages = history
    .filter((message) => message.content?.trim())
    .map((message) => ({ role: message.role, content: message.content }));
  while (turns.length && turns[0]?.role !== "user") turns.shift();

  const last = turns[turns.length - 1];
  if (!last || last.role !== "user" || typeof last.content !== "string") {
    throw new JobFailure("NOTHING_TO_ANSWER", "There's no new question to answer.");
  }

  // Trip context rides with the newest question, so the system prompt stays frozen and cacheable.
  const context = trip
    ? `<trip_context>\n${JSON.stringify(chatTripContext(trip))}\n</trip_context>`
    : "<trip_context>No trip is linked to this conversation.</trip_context>";
  turns[turns.length - 1] = {
    role: "user",
    content: [
      { type: "text", text: context },
      { type: "text", text: last.content },
    ],
  };
  return turns;
}

export const chatHandler: JobHandler<ChatResult> = async ({ jobId, step, runStep }) => {
  const job = await loadJob(step, jobId);
  const threadId = job.thread;
  if (!threadId) throw new JobFailure("THREAD_NOT_FOUND", "This conversation no longer exists.");

  const messages = await runStep("context", ClaudeMessages, async () => {
    const [history, trip] = await Promise.all([
      AiMessage.find({ thread: threadId }).sort({ createdAt: -1 }).limit(HISTORY_LIMIT).lean(),
      job.trip ? loadTripSnapshot(job.trip) : null,
    ]);
    return { value: toClaudeMessages(history.reverse(), trip) };
  });

  const reply = await runStep("reply", ChatOutput, async () => {
    const { data, usage } = await callStructured({
      step: "chat",
      system: CHAT_PROMPT_V1,
      messages: messages satisfies Anthropic.MessageParam[],
      output: CHAT_OUTPUT,
    });
    return { value: data, usage: [usage] };
  });

  const suggestions = reply.suggestions.map((s) => s.trim()).filter(Boolean).slice(0, 3);

  const messageId = await memo(step, "save-reply", Id, async () => {
    const message = await AiMessage.create({
      thread: threadId,
      user: job.user,
      role: "assistant",
      content: reply.reply,
      suggestions,
      job: jobId,
    });
    await AiThread.updateOne({ _id: threadId }, { $set: { lastMessageAt: message.createdAt } });
    return String(message._id);
  });

  return { threadId, messageId, reply: reply.reply, suggestions };
};
