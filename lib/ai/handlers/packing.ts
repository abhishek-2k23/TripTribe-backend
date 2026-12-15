// lib/ai/handlers/packing.ts
//
// Packing and preparation suggestions for a trip. Returned for review — nothing is added to the
// checklist until a member adds items through the normal checklist route.

import { z } from "zod";

import { AiWeatherDay, type PackingResult } from "../../../contract/ai.ts";
import { callStructured } from "../client.ts";
import { loadTripSnapshot, TripSnapshot, weatherForTrip } from "../context.ts";
import { JobFailure } from "../errors.ts";
import { PACKING_OUTPUT, PackingOutput } from "../schemas.ts";
import { PACKING_PROMPT_V1 } from "../prompts.ts";
import { type JobHandler, loadJob } from "./shared.ts";

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

export const packingHandler: JobHandler<PackingResult> = async ({ jobId, step, runStep }) => {
  const job = await loadJob(step, jobId);
  const tripId = job.trip;
  if (!tripId) throw new JobFailure("TRIP_NOT_FOUND", "This trip no longer exists.");

  const trip = await runStep("context", TripSnapshot, async () => ({ value: await loadTripSnapshot(tripId) }));

  const weather = await runStep("weather", z.array(AiWeatherDay), async () => {
    try {
      const result = await weatherForTrip(trip);
      return { value: result.days, apiCalls: { weather: result.calls, places: result.placesCalls } };
    } catch (error) {
      // Suggestions are still useful without weather.
      console.warn(`[ai] weather unavailable for job ${jobId}:`, error instanceof Error ? error.message : error);
      return { value: [] };
    }
  });

  const suggestion = await runStep("suggest", PackingOutput, async () => {
    const input = {
      destination: trip.place?.name ?? trip.location,
      startDate: trip.startDate,
      endDate: trip.endDate,
      travellers: trip.memberCount,
      weather,
      activities: trip.itinerary.flatMap((day) =>
        day.activities.map((activity) => ({ date: day.date, title: activity.title, type: activity.type })),
      ),
      alreadyOnChecklist: trip.checklist.flatMap((category) => category.items),
    };
    const { data, usage } = await callStructured({
      step: "packing",
      system: PACKING_PROMPT_V1,
      messages: [{ role: "user", content: JSON.stringify(input) }],
      output: PACKING_OUTPUT,
    });
    return { value: data, usage: [usage] };
  });

  const seen = new Set(trip.checklist.flatMap((category) => category.items.map(normalize)));
  const categories = suggestion.categories
    .map((category) => ({
      name: category.name.trim(),
      items: category.items.filter((item) => {
        const key = normalize(item.title);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    }))
    .filter((category) => category.name && category.items.length);

  return { tripId: trip.id, categories, weather };
};
