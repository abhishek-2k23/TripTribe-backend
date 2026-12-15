// lib/ai/handlers/plan.ts
//
// A day-by-day plan for an existing trip (ai-plan §7.2). The output is an ItineraryProposal that
// members review and accept per activity — never a direct write to the itinerary (design.md D-037).

import { z } from "zod";

import { AiWeatherDay, BudgetEstimate, type PlanResult } from "../../../contract/ai.ts";
import { Id } from "../../../contract/http.ts";
import AiJob from "../../../models/aiJob.model.ts";
import ItineraryProposal from "../../../models/itineraryProposal.model.ts";
import Trip from "../../../models/trip.model.ts";
import { computeLegMinutes, resolveDestination } from "../../places.ts";
import { deriveTheme } from "../../theme.ts";
import { estimateBudget } from "../budget.ts";
import { Candidate, compactCandidates, gatherCandidates } from "../candidates.ts";
import { callStructured } from "../client.ts";
import { loadTripSnapshot, PlaceSnapshot, TripSnapshot, weatherForTrip } from "../context.ts";
import { JobFailure } from "../errors.ts";
import { memo } from "../runner.ts";
import { DRAFT_PROMPT_V1, INTENT_PROMPT_V1, REPAIR_PROMPT_V1 } from "../prompts.ts";
import {
  DRAFT_OUTPUT,
  type DraftDay,
  DraftOutput,
  INTENT_OUTPUT,
  IntentOutput,
  REPAIR_OUTPUT,
} from "../schemas.ts";
import type { AiUsage } from "../client.ts";
import { type DayProblems, type LegMinutesByDay, sanitizeDraft, sortByTime, validateItinerary } from "../validate.ts";
import { type JobHandler, loadJob } from "./shared.ts";

/** What `POST /ai/plan` stored on the job. */
const PlanJobInput = z.object({ request: z.string().nullish() });

const DayProblemsSchema = z.record(z.string(), z.array(z.string()));
const LegsSchema = z.record(z.string(), z.array(z.number()));

const Checked = z.object({ valid: z.boolean(), dayProblems: DayProblemsSchema, legs: LegsSchema });
const Repaired = z.object({ draft: DraftOutput, legs: LegsSchema, dayProblems: DayProblemsSchema });

const weekday = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Driving minutes between consecutive known stops, for the given dates. */
async function legsFor(
  draft: { days: readonly DraftDay[] },
  candidatesById: ReadonlyMap<string, Candidate>,
  dates: readonly string[],
): Promise<{ byDay: LegMinutesByDay; calls: number }> {
  const byDay: LegMinutesByDay = {};
  let calls = 0;
  for (const day of draft.days) {
    if (!dates.includes(day.date)) continue;
    const stops = sortByTime(day.activities).flatMap((activity) => {
      const stop = candidatesById.get(activity.placeId);
      return stop ? [stop] : [];
    });
    if (stops.length < 2) continue;
    calls += 1;
    try {
      const legs: unknown = await computeLegMinutes(stops);
      byDay[day.date] = z.array(z.number()).parse(legs);
    } catch (error) {
      if (typeof error === "object" && error !== null && "retryable" in error && error.retryable) throw error;
      // A route that can't be computed leaves that day's timing unchecked rather than failing the plan.
      console.warn(`[ai] routes unavailable for ${day.date}:`, messageOf(error));
    }
  }
  return { byDay, calls };
}

export const planHandler: JobHandler<PlanResult> = async ({ jobId, step, runStep }) => {
  const job = await loadJob(step, jobId);
  const tripId = job.trip;
  if (!tripId) throw new JobFailure("TRIP_NOT_FOUND", "This trip no longer exists.");
  const parsedInput = PlanJobInput.safeParse(job.input);
  const request = parsedInput.success ? (parsedInput.data.request ?? "") : "";

  const trip = await memo(step, "load-trip", TripSnapshot, () => loadTripSnapshot(tripId));

  const intent = await runStep("intent", IntentOutput, async () => {
    const input = {
      trip: {
        destination: trip.location,
        startDate: trip.startDate,
        endDate: trip.endDate,
        days: trip.dayIds.length,
        travellers: trip.memberCount,
        budget: trip.budget,
      },
      request: request || "Plan the whole trip.",
    };
    const { data, usage } = await callStructured({
      step: "intent",
      system: INTENT_PROMPT_V1,
      messages: [{ role: "user", content: JSON.stringify(input) }],
      output: INTENT_OUTPUT,
    });
    return { value: data, usage: [usage] };
  });

  const destination = await runStep("destination", PlaceSnapshot, async () => {
    if (trip.place?.placeId && Number.isFinite(trip.place.lat)) return { value: trip.place };
    const resolved: unknown = await resolveDestination(trip.location);
    const place = PlaceSnapshot.safeParse(resolved);
    if (!resolved || !place.success) {
      throw new JobFailure(
        "DESTINATION_NOT_FOUND",
        `Couldn't find "${trip.location}" on the map. Check the trip's location and try again.`,
      );
    }
    await Trip.updateOne({ _id: trip.id }, { $set: { place: resolved } });
    return { value: place.data, apiCalls: { places: 1 } };
  });

  const weather = await runStep("weather", z.array(AiWeatherDay), async () => {
    try {
      const result = await weatherForTrip({ ...trip, place: destination });
      return { value: result.days, apiCalls: { weather: result.calls } };
    } catch (error) {
      console.warn(`[ai] weather unavailable for job ${jobId}:`, messageOf(error));
      return { value: [] };
    }
  });

  const candidates = await runStep("places", z.array(Candidate), async () => {
    const { candidates: found, calls } = await gatherCandidates({
      destination,
      intent,
      dayCount: trip.dayIds.length,
    });
    const minimum = Math.max(6, trip.dayIds.length * 3);
    if (found.length < minimum) {
      throw new JobFailure(
        "NOT_ENOUGH_PLACES",
        `Found only ${found.length} places around ${destination.name} — not enough for a ${trip.dayIds.length}-day plan.`,
      );
    }
    const theme: unknown = deriveTheme({ destination, candidates: found, startDate: trip.startDate });
    await Trip.updateOne({ _id: trip.id }, { $set: { theme } });
    return { value: found, apiCalls: { places: calls } };
  });

  const candidatesById = new Map(candidates.map((candidate) => [candidate.placeId, candidate]));
  const candidateList = compactCandidates(candidates);

  let draft = await runStep("draft", DraftOutput, async () => {
    const input = {
      destination: { name: destination.name, address: destination.address },
      dates: trip.dayIds.map((date, index) => ({
        date,
        weekday: weekday(date),
        dayNumber: index + 1,
        weather: weather.find((w) => w.date === date) ?? null,
      })),
      travellers: trip.memberCount,
      currency: trip.budget.currency,
      pace: intent.pace,
      interests: intent.interests,
      mustSee: intent.mustSee,
      avoid: intent.avoid,
      budgetBand: intent.budgetBand,
      notes: intent.notes,
      alreadyOnItinerary: trip.itinerary,
      candidates: candidateList,
    };
    const { data, usage } = await callStructured({
      step: "draft",
      system: DRAFT_PROMPT_V1,
      messages: [{ role: "user", content: JSON.stringify(input) }],
      output: DRAFT_OUTPUT,
    });
    return { value: data, usage: [usage] };
  });

  const checked = await runStep("validate", Checked, async () => {
    const legs = await legsFor(draft, candidatesById, trip.dayIds);
    const result = validateItinerary({
      draft,
      candidatesById,
      dayIds: trip.dayIds,
      pace: intent.pace,
      legMinutesByDay: legs.byDay,
    });
    if (result.valid) {
      await AiJob.updateOne({ _id: jobId, "steps.key": "repair" }, { $set: { "steps.$.status": "skipped" } });
    }
    return { value: { ...result, legs: legs.byDay }, apiCalls: { routes: legs.calls } };
  });

  let legMinutesByDay: LegMinutesByDay = checked.legs;
  let dayProblems: DayProblems = checked.dayProblems;

  if (!checked.valid) {
    const current = draft;
    const repaired = await runStep("repair", Repaired, async () => {
      const usage: AiUsage[] = [];
      const days = new Map(current.days.map((day) => [day.date, day]));
      const failingDates = Object.keys(checked.dayProblems)
        .filter((date) => trip.dayIds.includes(date))
        .sort();

      // One day at a time, so each call can read the previous call's prompt-cache write.
      for (const date of failingDates) {
        const input = {
          date,
          weekday: weekday(date),
          currentPlan: days.get(date) ?? null,
          problems: checked.dayProblems[date],
          drivingMinutesBetweenStops: checked.legs[date] ?? [],
          placeIdsUsedOnOtherDays: [...days.values()]
            .filter((day) => day.date !== date)
            .flatMap((day) => day.activities.map((activity) => activity.placeId)),
          pace: intent.pace,
          currency: trip.budget.currency,
          candidates: candidateList,
        };
        const { data, usage: callUsage } = await callStructured({
          step: "repair",
          system: REPAIR_PROMPT_V1,
          messages: [{ role: "user", content: JSON.stringify(input) }],
          output: REPAIR_OUTPUT,
        });
        usage.push(callUsage);
        days.set(date, { ...data, date });
      }

      const next = {
        ...current,
        days: trip.dayIds.flatMap((id) => {
          const day = days.get(id);
          return day ? [day] : [];
        }),
      };
      const legs = await legsFor(next, candidatesById, failingDates);
      const mergedLegs = { ...checked.legs, ...legs.byDay };
      const recheck = validateItinerary({
        draft: next,
        candidatesById,
        dayIds: trip.dayIds,
        pace: intent.pace,
        legMinutesByDay: mergedLegs,
      });
      return {
        value: { draft: next, legs: mergedLegs, dayProblems: recheck.dayProblems },
        usage,
        apiCalls: { routes: legs.calls },
      };
    });
    draft = repaired.draft;
    legMinutesByDay = repaired.legs;
    dayProblems = repaired.dayProblems;
  }

  const plan = sanitizeDraft({ draft, candidatesById, dayIds: trip.dayIds, legMinutesByDay, dayProblems });
  if (!plan.days.some((day) => day.activities.length)) {
    throw new JobFailure("PLAN_INVALID", "Couldn't build a plan that passes our checks. Your credits were refunded.");
  }

  const budgetEstimate = await runStep("budget", BudgetEstimate, async () => ({
    value: estimateBudget({
      days: plan.days,
      partySize: trip.memberCount,
      currency: trip.budget.currency,
      tripBudget: trip.budget,
    }),
  }));

  const summary = draft.summary;
  const gaps = draft.gaps;
  const proposalId = await runStep("proposal", Id, async () => {
    const proposal = await ItineraryProposal.create({
      trip: trip.id,
      job: jobId,
      createdBy: job.user,
      request,
      summary,
      pace: intent.pace,
      days: plan.days,
      gaps,
      warnings: plan.warnings,
      weather,
      budgetEstimate,
    });
    await AiJob.updateOne({ _id: jobId }, { $set: { proposal: proposal._id } });
    return { value: String(proposal._id) };
  });

  return { tripId: trip.id, proposalId };
};
