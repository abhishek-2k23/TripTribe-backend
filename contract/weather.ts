// contract/weather.ts — daily weather from Open-Meteo, through the backend.

import { z } from "zod";

import { ok, route } from "./http.ts";

/**
 * `GET /weather?tripId=` for a trip's days (member only), or `GET /weather?lat=&lng=&from=&to=` for
 * any point and up to 31 days (`from` defaults to today, `to` to `from`; both `YYYY-MM-DD`).
 *
 * A value that isn't a number or a date counts as not sent: without `tripId`, that answers 400
 * "Send tripId, or lat and lng".
 */
export const WeatherQuery = z.object({
  tripId: z.string().optional(),
  lat: z.coerce.number().optional().catch(undefined),
  lng: z.coerce.number().optional().catch(undefined),
  from: z.string().optional(),
  to: z.string().optional(),
});
export type WeatherQuery = z.input<typeof WeatherQuery>;

export const WeatherDataSource = z.enum(["forecast", "typical", "observed"]);
export type WeatherDataSource = z.infer<typeof WeatherDataSource>;

/**
 * One day. `forecast` inside the forecast window; `typical` is the same date last year, for days
 * beyond it; `observed` is a past day's record.
 */
export const WeatherDayReport = z.object({
  /** `YYYY-MM-DD`. */
  date: z.string(),
  source: WeatherDataSource,
  summary: z.string(),
  tempMaxC: z.number().nullable(),
  tempMinC: z.number().nullable(),
  precipitationMm: z.number().nullable(),
  /** Forecast days only. */
  rainChancePct: z.number().nullable(),
  /** Heavy rain or snow, a thunderstorm, or 38°C and above. */
  severe: z.boolean(),
});

/** A day Open-Meteo had nothing for. */
export const WeatherDayUnavailable = z.object({
  date: z.string(),
  source: z.literal("unavailable"),
});

export const DailyWeather = z.union([WeatherDayReport, WeatherDayUnavailable]);
export type DailyWeather = z.infer<typeof DailyWeather>;

/** One day of a forecast, as the home dashboard and the weather route both return it. */
export const WeatherDay = DailyWeather;
export type WeatherDay = DailyWeather;

export const WeatherLocation = z.object({
  /** null for plain coordinates. */
  name: z.string().nullish(),
  lat: z.number(),
  lng: z.number(),
  /** `place`: the trip's resolved destination; `geocoder`: matched from its free-text location. */
  source: z.enum(["place", "geocoder", "coordinates"]),
  /** Metres, of the forecast grid cell; null when unknown. */
  elevation: z.number().nullable(),
});
export type WeatherLocation = z.infer<typeof WeatherLocation>;

export const WeatherReport = z.object({
  /** null when the trip's location couldn't be placed; `days` is then empty. */
  location: WeatherLocation.nullable(),
  days: z.array(DailyWeather),
});
export type WeatherReport = z.infer<typeof WeatherReport>;

export const weatherRoutes = {
  /** Spends the daily weather quota (429 with `retryAfterSeconds` when gone). 502 when Open-Meteo can't be reached. */
  get: route({ method: "GET", path: "/weather", query: WeatherQuery, response: ok(WeatherReport) }),
};
