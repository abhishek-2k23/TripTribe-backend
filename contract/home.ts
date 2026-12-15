// contract/home.ts — the two cross-trip screens: Home (`GET /home`) and Wallet (`GET /wallet`).
// Both aggregate across every trip the signed-in user belongs to.

import { z } from "zod";

import { CreditBalance } from "./credits.ts";
import { Id, IsoDateTime, ok, route } from "./http.ts";
import { TripPlace, TripTheme } from "./places.ts";
import { TripImage, TripRole } from "./trips.ts";
import { UserSummary } from "./users.ts";
import { WeatherDay } from "./weather.ts";

/** A trip as the dashboard shows it. */
export const CompactTrip = z.object({
  _id: Id,
  name: z.string(),
  location: z.string(),
  /** Absent when the trip has no image. */
  image: TripImage.optional(),
  theme: TripTheme.nullable(),
  place: TripPlace.nullable(),
  startDate: IsoDateTime,
  endDate: IsoDateTime,
  memberCount: z.number().int(),
  /** The trip's budget currency. */
  currency: z.string(),
  status: z.enum(["upcoming", "ongoing"]),
  /** 0 once the trip has started. */
  daysUntil: z.number().int(),
  totalDays: z.number().int(),
});
export type CompactTrip = z.infer<typeof CompactTrip>;

export const NextTrip = CompactTrip.extend({
  /** Days with at least one activity. */
  plannedDays: z.number().int(),
  activityCount: z.number().int(),
  doneCount: z.number().int(),
  /** The next few days from the start (or today, once under way); null when unavailable. */
  weather: z.object({ location: z.string(), days: z.array(WeatherDay) }).nullable(),
});
export type NextTrip = z.infer<typeof NextTrip>;

/** Money across trips in one currency. */
export const CurrencyTotal = z.object({
  currency: z.string(),
  youAreOwed: z.number(),
  youOwe: z.number(),
});
export type CurrencyTotal = z.infer<typeof CurrencyTotal>;

export const ActivityActor = z.object({
  _id: Id,
  /** "You" for the signed-in user. */
  name: z.string().nullish(),
  imageUrl: z.string().nullish(),
});
export type ActivityActor = z.infer<typeof ActivityActor>;

export const RecentActivity = z.object({
  kind: z.enum(["expense", "message", "activity", "member"]),
  /** Null for activities, which record no author. */
  actor: ActivityActor.nullable(),
  text: z.string(),
  tripId: Id,
  tripName: z.string().nullable(),
  at: IsoDateTime,
});
export type RecentActivity = z.infer<typeof RecentActivity>;

/** A plan template card. */
export const TemplateCard = z.object({
  _id: Id,
  slug: z.string(),
  title: z.string(),
  summary: z.string().nullish(),
  destination: z.object({ name: z.string(), region: z.string().nullish() }),
  days: z.number().int(),
  nights: z.number().int().nullish(),
  theme: TripTheme,
  heroImage: z
    .object({
      photoRef: z.string().nullish(),
      attributions: z.array(z.object({ name: z.string().nullish(), uri: z.string().nullish() })).optional(),
    })
    .nullish(),
  budgetBand: z.enum(["budget", "mid", "premium"]),
  /** Per person, INR on the ground. */
  estCostPerPerson: z.number().nullish(),
  /** 1–12. */
  bestMonths: z.array(z.number().int()).optional(),
  tags: z.array(z.string()).optional(),
  featured: z.boolean().nullish(),
});
export type TemplateCard = z.infer<typeof TemplateCard>;

/** `GET /home`. */
export const HomeDashboard = z.object({
  user: z.object({
    _id: Id,
    name: z.string().nullish(),
    imageUrl: z.string().nullish(),
    creditBalance: z.number(),
  }),
  /** The soonest trip that hasn't ended. */
  nextTrip: NextTrip.nullable(),
  /** Up to three more trips that haven't ended. */
  activeTrips: z.array(CompactTrip),
  tripCount: z.number().int(),
  /** Headline money, in the currency with the most at stake; other currencies listed beside it. */
  balances: CurrencyTotal.extend({
    /** First names, most money first. */
    owedBy: z.array(z.string()),
    oweTo: z.array(z.string()),
    otherCurrencies: z.array(CurrencyTotal),
  }),
  recentActivity: z.array(RecentActivity),
  /** Up to six, in-season first. */
  featuredTemplates: z.array(TemplateCard),
  suggestion: z.object({
    kind: z.enum(["seasonal", "plan"]),
    text: z.string(),
    templateSlug: z.string().nullable(),
  }),
});
export type HomeDashboard = z.infer<typeof HomeDashboard>;

export const HomeQuery = z.object({
  /** Any value skips the one-minute per-user cache (pull to refresh). */
  fresh: z.string().optional(),
});
export type HomeQuery = z.input<typeof HomeQuery>;

export const WalletDebt = z.object({
  /** `owed`: the counterpart owes you (you paid, so you can settle it). `owe`: you owe them. */
  direction: z.enum(["owed", "owe"]),
  counterpart: UserSummary,
  amount: z.number(),
  title: z.string(),
  expenseId: Id,
});
export type WalletDebt = z.infer<typeof WalletDebt>;

export const WalletTrip = z.object({
  trip: z.object({
    _id: Id,
    name: z.string(),
    location: z.string(),
    /** Absent when the trip has no image. */
    image: TripImage.optional(),
    theme: TripTheme.nullable(),
    startDate: IsoDateTime,
    endDate: IsoDateTime,
    status: z.enum(["upcoming", "ongoing", "past"]),
    role: TripRole,
  }),
  /** The trip's budget currency. */
  currency: z.string(),
  youAreOwed: z.number(),
  youOwe: z.number(),
  debts: z.array(WalletDebt),
  budget: z.object({
    total: z.number(),
    spent: z.number(),
    remaining: z.number(),
    utilization: z.number(),
  }),
});
export type WalletTrip = z.infer<typeof WalletTrip>;

/** `GET /wallet`. */
export const Wallet = z.object({
  /** Per currency, most at stake first. */
  totals: z.array(CurrencyTotal),
  /** Newest start date first. */
  trips: z.array(WalletTrip),
  credits: CreditBalance,
});
export type Wallet = z.infer<typeof Wallet>;

export const homeRoutes = {
  /** Cached for a minute per user; `?fresh=1` skips the cache. */
  home: route({ method: "GET", path: "/home", query: HomeQuery, response: ok(HomeDashboard) }),
  /** Balances, open debts and budgets across every trip, plus credits. */
  wallet: route({ method: "GET", path: "/wallet", response: ok(Wallet) }),
};
