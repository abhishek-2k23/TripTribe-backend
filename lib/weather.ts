// lib/weather.ts
//
// Daily weather from Open-Meteo — free, no API key. Dates inside the forecast window get the
// forecast; dates further out get the same dates a year earlier from the historical archive, as a
// "typical for this time of year" outlook. Responses are cached in memory for 3 hours.

import { z } from "zod";

import type { DailyWeather, WeatherDataSource } from "../contract/weather.ts";
import { dayId } from "./itinerary.ts";

const CACHE_TTL_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, { data: unknown; expires: number }>();

const WEATHER_CODES: Readonly<Record<number, string>> = {
  0: "Clear",
  1: "Mostly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Fog",
  51: "Light drizzle",
  53: "Drizzle",
  55: "Heavy drizzle",
  56: "Freezing drizzle",
  57: "Freezing drizzle",
  61: "Light rain",
  63: "Rain",
  65: "Heavy rain",
  66: "Freezing rain",
  67: "Freezing rain",
  71: "Light snow",
  73: "Snow",
  75: "Heavy snow",
  77: "Snow grains",
  80: "Light showers",
  81: "Showers",
  82: "Violent showers",
  85: "Snow showers",
  86: "Heavy snow showers",
  95: "Thunderstorm",
  96: "Thunderstorm with hail",
  99: "Thunderstorm with hail",
};
const SEVERE_CODES = new Set([65, 67, 75, 82, 86, 95, 96, 99]);

/* ------------------------------------------------------------------ *
 * Open-Meteo responses
 * ------------------------------------------------------------------ */

/** A daily series: one value per date in `time`, null where the model has none. */
const Series = z.array(z.number().nullable()).optional();

const ForecastResponse = z.object({
  elevation: z.number().optional(),
  daily: z
    .object({
      time: z.array(z.string()).optional(),
      weather_code: Series,
      temperature_2m_max: Series,
      temperature_2m_min: Series,
      precipitation_sum: Series,
      precipitation_probability_max: Series,
    })
    .optional(),
});
type DailySeries = NonNullable<z.infer<typeof ForecastResponse>["daily"]>;

const GeocodeResponse = z.object({
  results: z
    .array(
      z.object({
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        country: z.string().optional(),
        admin1: z.string().optional(),
        feature_code: z.string().optional(),
        population: z.number().optional(),
      })
    )
    .optional(),
});

/** Thrown when Open-Meteo answers with an error status or a body we can't read. */
export class WeatherServiceError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "WeatherServiceError";
    this.retryable = retryable;
  }
}

async function fetchJson<S extends z.ZodType>(url: string, schema: S): Promise<z.output<S>> {
  const hit = cache.get(url);
  let data: unknown = hit && hit.expires > Date.now() ? hit.data : undefined;

  if (data === undefined) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw new WeatherServiceError(
        `Weather service responded ${response.status}`,
        response.status === 429 || response.status >= 500
      );
    }
    data = await response.json();
    cache.set(url, { data, expires: Date.now() + CACHE_TTL_MS });
    if (cache.size > 500) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
  }

  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new WeatherServiceError(`Weather service sent an unexpected response: ${parsed.error.issues[0]?.message}`, false);
  }
  return parsed.data;
}

const normalizeName = (value: string | null | undefined): string =>
  (value ?? "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();

const MAJOR_FEATURE_CODES = new Set(["PPLC", "PPLA"]);
const MAJOR_POPULATION = 100_000;

export interface GeocodedPlace {
  name: string;
  lat: number;
  lng: number;
  country: string | null;
}

/**
 * Place-name lookup for trips without a resolved destination (no Google Maps key).
 *
 * Open-Meteo's geocoder indexes populated places, not states or regions, and many Indian names are
 * shared by small villages: "Goa, India" returns a village in Rajasthan, "Manali" ranks a Tamil
 * Nadu suburb above the hill station, and "Coorg" returns nothing. Wrong weather is worse than
 * none, so a result is accepted only when its name matches exactly and either the query names its
 * state, or it's a capital or a city of 100k+ people in the country the query names. Otherwise null.
 */
export async function geocode(query: string | null | undefined): Promise<GeocodedPlace | null> {
  const [name, ...context] = (query ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (!name) return null;

  const params = new URLSearchParams({ name, count: "20", language: "en", format: "json" });
  const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params}`, GeocodeResponse);
  const exact = (data.results ?? []).filter((r) => normalizeName(r.name) === normalizeName(name));

  const contextNames = context.map(normalizeName);
  const mentioned = (value: string | undefined): boolean => Boolean(value) && contextNames.includes(normalizeName(value));

  const inNamedState = exact.find((r) => mentioned(r.admin1));
  const majorCity = exact.find(
    (r) =>
      ((r.feature_code !== undefined && MAJOR_FEATURE_CODES.has(r.feature_code)) ||
        (r.population ?? 0) >= MAJOR_POPULATION) &&
      (contextNames.length === 0 || mentioned(r.country) || mentioned(r.admin1))
  );

  const match = inNamedState ?? majorCity;
  return match
    ? { name: match.name, lat: match.latitude, lng: match.longitude, country: match.country ?? null }
    : null;
}

const shiftDays = (id: string, days: number): string =>
  new Date(Date.parse(`${id}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const yearEarlier = (id: string): string => {
  const date = new Date(`${id}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  return date.toISOString().slice(0, 10);
};

function toDay(date: string, source: WeatherDataSource, daily: DailySeries, index: number): DailyWeather {
  const code = daily.weather_code?.[index] ?? null;
  const tempMaxC = daily.temperature_2m_max?.[index] ?? null;
  const precipitationMm = daily.precipitation_sum?.[index] ?? null;
  return {
    date,
    source,
    summary: (code === null ? undefined : WEATHER_CODES[code]) ?? "Mixed",
    tempMaxC,
    tempMinC: daily.temperature_2m_min?.[index] ?? null,
    precipitationMm,
    rainChancePct: daily.precipitation_probability_max?.[index] ?? null,
    severe: (code !== null && SEVERE_CODES.has(code)) || (precipitationMm ?? 0) >= 25 || (tempMaxC ?? 0) >= 38,
  };
}

export interface DailyWeatherResult {
  days: DailyWeather[];
  /** Open-Meteo requests made (cache hits count too). */
  calls: number;
  /** The grid cell's height in metres, or null. */
  elevation: number | null;
}

/**
 * Weather per trip day. Days with no data come back with `source: "unavailable"`. Without finite
 * coordinates there is nothing to look up, and no days come back.
 */
export async function getDailyWeather({
  lat,
  lng,
  dayIds,
}: {
  lat: number | null | undefined;
  lng: number | null | undefined;
  dayIds: readonly string[];
}): Promise<DailyWeatherResult> {
  if (!dayIds.length || typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { days: [], calls: 0, elevation: null };
  }

  const today = dayId(new Date());
  const forecastFrom = shiftDays(today, -60);
  const forecastTo = shiftDays(today, 15);
  const inForecast = dayIds.filter((id) => id >= forecastFrom && id <= forecastTo);
  const outside = dayIds.filter((id) => !inForecast.includes(id));

  const byDate = new Map<string, DailyWeather>();
  const location = { latitude: lat.toFixed(4), longitude: lng.toFixed(4), timezone: "auto" };
  let calls = 0;
  let elevation: number | null = null;

  const [firstForecast, lastForecast] = [inForecast[0], inForecast[inForecast.length - 1]];
  if (firstForecast !== undefined && lastForecast !== undefined) {
    calls += 1;
    const params = new URLSearchParams({
      ...location,
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max",
      start_date: firstForecast,
      end_date: lastForecast,
    });
    const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`, ForecastResponse);
    elevation = data.elevation !== undefined && Number.isFinite(data.elevation) ? data.elevation : elevation;
    const daily = data.daily;
    (daily?.time ?? []).forEach((date, index) => {
      if (daily && inForecast.includes(date)) byDate.set(date, toDay(date, "forecast", daily, index));
    });
  }

  if (outside.length) {
    // Future dates beyond the forecast map to the same dates last year; long-past dates use themselves.
    const referenceOf = new Map(outside.map((id) => [id > today ? yearEarlier(id) : id, id]));
    const references = [...referenceOf.keys()].sort();
    const [firstReference, lastReference] = [references[0], references[references.length - 1]];
    if (firstReference !== undefined && lastReference !== undefined) {
      calls += 1;
      const params = new URLSearchParams({
        ...location,
        daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum",
        start_date: firstReference,
        end_date: lastReference,
      });
      const data = await fetchJson(`https://archive-api.open-meteo.com/v1/archive?${params}`, ForecastResponse);
      elevation = data.elevation !== undefined && Number.isFinite(data.elevation) ? data.elevation : elevation;
      const daily = data.daily;
      (daily?.time ?? []).forEach((reference, index) => {
        const date = referenceOf.get(reference);
        if (date && daily) byDate.set(date, toDay(date, date > today ? "typical" : "observed", daily, index));
      });
    }
  }

  return {
    days: dayIds.map((id) => byDate.get(id) ?? { date: id, source: "unavailable" }),
    calls,
    elevation,
  };
}
