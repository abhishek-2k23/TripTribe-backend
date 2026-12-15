# Types: how the backend and clients stay in sync

The backend is strict TypeScript, run directly by Node (type stripping, Node ≥ 22.18; no build
step). Every route's request and response shapes are Zod schemas in `contract/`, which is the
single source of truth:

- the backend validates requests with them and type-checks every response against them;
- the web and mobile apps keep a synced copy (`src/contract/`, `npm run contract:sync` there) and
  type their API calls from it.

`npm run typecheck` must pass with zero errors. `npm run smoke` exercises the API end to end
against a running server.

## Adding or changing a route

1. **Contract** — in `contract/<domain>.ts`, declare the body/query schemas and the route:

   ```ts
   export const CreateThingBody = z.object({ name: z.string().trim().min(1, "Name is required.") });

   export const thingRoutes = {
     create: route({ method: "POST", path: "/things/:tripId", body: CreateThingBody, response: ok(Thing) }),
   };
   ```

   - `path` is below `/api`, Express syntax. Path params are typed from it.
   - Responses describe JSON on the wire: ids are `Id`, dates are `IsoDateTime`, a reference that may
     be populated is `ref(UserSummary)`.
   - An optional model field is `.nullish()` — Mongoose types (and stored data) allow `null`.
   - List only fields clients may rely on. The response is parsed against the schema before it is
     sent, so unlisted fields are stripped.
   - Messages in schemas (`.min(1, "Name is required.")`) are what the client shows on a 400.
   - Query values arrive as strings: use `z.coerce.number()` etc.

2. **Handler** — in `controllers/`, wrap it with `handle`:

   ```ts
   export const createThing = handle(thingRoutes.create, async ({ params, body }, req, res) => {
     const { trip } = currentTrip(req);          // behind requireTripMember
     const user = currentUser(req);              // behind protect
     if (!thing) throw new HttpError(404, "Thing not found");
     res.status(201);
     return success(wire(thing));
   });
   ```

   - `params`, `query` and `body` are already validated and typed.
   - Return the response body. Mongoose documents and lean results go through `wire()`, which types
     them as the JSON they become; the compiler then checks that against the route's response.
   - Errors: `throw new HttpError(status, message, extra?)`. `errorHandler` turns it into
     `{ success: false, message, ...extra }`.
   - Responses that aren't JSON (images, redirects) use `handleRaw`.

3. **Router** — in `routes/`:

   ```ts
   const router = contractRouter("/things");     // mounted at /api/things in index.ts
   register(router, thingRoutes.create, protect, requireTripMember(["owner", "editor"]), createThing);
   export default router.router;
   ```

4. **Contract index** — new route groups are added to `contract/index.ts`.

5. Sync the clients: `npm run contract:sync` in `TripTribe-frontend` and `TripTribe-Mobile`.

## Rules

- No `any`, explicit or implicit, and no `@ts-ignore` / `@ts-expect-error`. Unknown input is
  `unknown` and is narrowed or parsed.
- Casts (`as`) only where the compiler can't follow something that is guaranteed at runtime, with a
  comment saying why. Never to silence a mismatch with the contract.
- Imports name the `.ts` file; type-only imports use `import type`.
- No TypeScript-only runtime syntax (enums, namespaces, parameter properties): Node strips types
  and can't run those. `tsconfig.json` (`erasableSyntaxOnly`) enforces it.
- Models export their document type: `export type ThingDocument = HydratedDocument<InferSchemaType<typeof thingSchema>>`.
