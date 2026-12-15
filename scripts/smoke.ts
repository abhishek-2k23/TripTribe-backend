// scripts/smoke.ts
//
// End-to-end smoke test against a running server: `npm run smoke [-- http://localhost:3000]`.
//
// Two users, one shared trip, and a pass over every area of the API. Outside production the server
// answers 500 when a converted route's response drifts from its contract (lib/http.ts), so a clean
// run also means the responses match contract/*.ts. Writes test data; point it at a local database.

const base = `${process.argv[2] ?? "http://localhost:3000"}/api`;

interface Step {
  name: string;
  method: string;
  path: string;
  status: number;
  expected: number[];
}

const steps: Step[] = [];

async function call(
  name: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; expect?: number[] } = {},
): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  const expected = options.expect ?? [200, 201];
  steps.push({ name, method, path, status: response.status, expected });

  const ok = expected.includes(response.status);
  console.log(`${ok ? "ok  " : "FAIL"} ${response.status} ${method} ${path}  ${name}`);
  if (!ok) console.log(`     ${text.slice(0, 400)}`);

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Reads `data` (or a nested key of it) off an envelope without trusting its shape. */
function pick(body: unknown, ...path: string[]): unknown {
  let value: unknown = body;
  for (const key of ["data", ...path]) {
    if (typeof value !== "object" || value === null || !(key in value)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const stamp = Date.now();

async function signUp(name: string): Promise<string> {
  const body = await call(`register ${name}`, "POST", "/auth/register", {
    body: { name, email: `smoke+${name.toLowerCase()}-${stamp}@example.com`, password: "password123" },
  });
  return str(pick(body, "token"));
}

async function main(): Promise<void> {
  await call("health", "GET", "/health");

  const owner = await signUp("Owner");
  const friend = await signUp("Friend");
  await call("login", "POST", "/auth/login", {
    body: { email: `smoke+owner-${stamp}@example.com`, password: "password123" },
  });
  await call("sync", "POST", "/users/sync", { token: owner });
  await call("update profile", "PUT", "/users/update", { token: owner, body: { name: "Owner Smoke" } });

  // Trips
  const created = await call("create trip", "POST", "/trips/create", {
    token: owner,
    body: {
      name: "Smoke Trip",
      location: "Goa, India",
      description: "Smoke test",
      image: { url: "https://example.com/cover.jpg" },
      startDate: "2027-01-10",
      endDate: "2027-01-12",
    },
  });
  const tripId = str(pick(created, "_id"));
  const inviteCode = str(pick(created, "inviteCode"));
  const friendId = str(pick(await call("friend sync", "POST", "/users/sync", { token: friend }), "_id"));

  await call("join trip", "POST", "/trips/join", { token: friend, body: { inviteCode } });
  await call("my trips", "GET", "/trips/my-trips", { token: owner });
  await call("get trip", "GET", `/trips/${tripId}`, { token: friend });
  await call("update trip", "PUT", `/trips/${tripId}`, { token: owner, body: { tripName: "Smoke Trip 2" } });
  await call("promote friend", "PATCH", `/trips/${tripId}/role`, {
    token: owner,
    body: { userId: friendId, role: "editor" },
  });
  await call("update budget", "PATCH", `/trips/${tripId}/budget`, { token: owner, body: { total: 9000 } });
  await call("non-member blocked", "GET", `/trips/${tripId}`, { token: await signUp("Stranger"), expect: [403] });
  await call("revisions", "GET", `/sync/${tripId}/rev`, { token: owner });
  await call("credit pool", "GET", `/trips/${tripId}/credit-pool`, { token: owner });

  // Itinerary
  const itinerary = await call("add activity", "POST", "/itinerary/addActivity", {
    token: owner,
    body: { tripId, date: "2027-01-10", section: "Morning", title: "Beach walk", type: "Activity", time: "08:00" },
  });
  const itineraryId = str(pick(itinerary, "_id"));
  await call("trip itinerary", "GET", `/itinerary/getTripItinerary/${tripId}`, { token: friend });
  if (itineraryId) {
    await call("comment", "POST", "/itinerary/activity/comment", {
      token: friend,
      body: { itineraryId, activityId: "missing", text: "Nice" },
      expect: [200, 400, 404],
    });
  }

  // Checklist
  await call("add checklist items", "POST", `/checklist/addItems/${tripId}`, {
    token: owner,
    body: { categoryName: "Essentials", itemNames: ["Passport", "Charger"] },
  });
  await call("fetch checklist", "GET", `/checklist/fetchLists/${tripId}`, { token: friend });

  // Money
  await call("add expense", "POST", `/expenses/add/${tripId}`, {
    token: owner,
    body: {
      selectedTripId: tripId,
      title: "Dinner",
      amount: 1200,
      category: "Food",
      splitType: "equally",
      participants: [friendId],
    },
  });
  await call("debts", "GET", `/expenses/debts/${tripId}`, { token: friend });
  await call("budget dashboard", "GET", `/expenses/budgetDashBoard/${tripId}`, { token: owner });
  await call("home", "GET", "/home", { token: owner });
  await call("wallet", "GET", "/wallet", { token: owner });
  await call("credit balance", "GET", "/credits/balance", { token: owner });
  await call("credit ledger", "GET", "/credits/ledger", { token: owner });

  // Discussion, files, devices
  await call("send message", "POST", "/discussion/send", { token: friend, body: { tripId, text: "Hello" } });
  await call("messages", "GET", `/discussion/${tripId}`, { token: owner });
  await call("trip files", "GET", `/files/${tripId}`, { token: owner });
  const device = await call("register device", "POST", "/devices/register", {
    token: owner,
    body: { token: `ExponentPushToken[smoke-${stamp}]`, platform: "ios" },
  });
  const deviceId = str(pick(device, "_id"));
  if (deviceId) await call("remove device", "DELETE", `/devices/${deviceId}`, { token: owner });

  // Discovery: work without Google/Anthropic keys only up to "not configured".
  await call("templates", "GET", "/templates", { token: owner });
  await call("weather", "GET", `/weather?tripId=${tripId}`, { token: owner, expect: [200, 404, 503] });
  await call("places search", "GET", "/places/search?q=goa", { token: owner, expect: [200, 503] });
  await call("ai status", "GET", "/ai/status", { token: owner });
  await call("ai threads", "GET", "/ai/threads", { token: owner });

  // Account
  await call("export", "GET", "/users/me/export", { token: friend });
  await call("delete friend", "DELETE", "/users/me", { token: friend });
  await call("deleted token rejected", "GET", "/users/me", { token: friend, expect: [401] });

  const failed = steps.filter((step) => !step.expected.includes(step.status));
  console.log(`\n${steps.length - failed.length}/${steps.length} passed`);
  if (failed.length) process.exitCode = 1;
}

await main();
