// config/products.ts
//
// What each store product grants (ai-plan §8.2). The ids must match the products created in App
// Store Connect and Google Play Console, and attached to the RevenueCat offering the app shows.
//
// Prices live in the stores, not here — the paywall reads them from RevenueCat — and are
// provisional until real job costs are measured (design.md D-042).

export interface CreditPack {
  kind: "pack";
  credits: number;
}

export interface CreditSubscription {
  kind: "subscription";
  /** Credits per renewal. */
  credits: number;
  /** The subscription bucket is topped up to this, never past it. */
  rolloverCap: number;
}

export type CreditProduct = CreditPack | CreditSubscription;

export const CREDIT_PRODUCTS: Readonly<Record<string, CreditProduct>> = {
  triptribe_credits_100: { credits: 100, kind: "pack" },
  triptribe_credits_350: { credits: 350, kind: "pack" },
  triptribe_credits_1000: { credits: 1000, kind: "pack" },
  // Monthly: 300 credits each renewal. Unused ones roll over, but the subscription bucket is
  // capped at twice the monthly amount, so a renewal tops up to the cap rather than past it.
  triptribe_monthly_300: { credits: 300, kind: "subscription", rolloverCap: 600 },
};

/** The product's grant, or null for an id that isn't ours (or isn't a string). */
export const productFor = (productId: unknown): CreditProduct | null =>
  typeof productId === "string" && Object.hasOwn(CREDIT_PRODUCTS, productId) ? (CREDIT_PRODUCTS[productId] ?? null) : null;
