# Trip Tribe — Backend

Express + MongoDB API for the Trip Tribe web and mobile apps. The full route contract is in
[`route.md`](route.md); the interactive reference is served at `/api-docs`.

Sign-in is email and password: `POST /api/auth/register` and `/api/auth/login` return a JWT
session token that every other route takes as `Authorization: Bearer <token>`. Email verification
isn't implemented yet.

## TypeScript and the API contract

The code is strict TypeScript that Node runs directly (type stripping) — no build step, but it
needs **Node 22.18 or newer** (the Docker image uses Node 24; set the same on any host).

Every route's request and response shapes are Zod schemas in [`contract/`](contract), the single
source of truth: requests are validated against them, responses are type-checked against them at
compile time and validated at runtime outside production, and the web and mobile apps type their
API calls from a synced copy. How to add or change a route: [`docs/types.md`](docs/types.md).

| Command | Checks |
|---|---|
| `npm run typecheck` | `tsc` in strict mode — must be 0 errors |
| `npm run lint` | no `any`, no `@ts-ignore`, no `!` |
| `npm run docs:validate` | the contract, the mounted Express routes and `/api-docs` list the same routes |
| `npm run smoke` | end-to-end pass over the API against a running server (writes test data) |

After changing `contract/`, run `npm run contract:sync` in `../TripTribe-frontend` and
`../TripTribe-Mobile`.

## Run locally with Docker

Needs Docker Desktop running.

```bash
cp .env.example .env          # fill in the keys below
docker compose up --build     # -d to run in the background
```

| Service | URL |
|---|---|
| API | http://localhost:3000 (docs at `/api-docs`) |
| MongoDB | `mongodb://localhost:27017/triptribe?directConnection=true` (Compass / mongosh) |
| Inngest dev UI | http://localhost:8288 — only with `--profile inngest` |

The source is bind-mounted and nodemon restarts the server on save, so there is no rebuild step
while coding. Rebuild (`--build`) only after changing `package.json`.

### What `.env` needs

`MONGODB_URI` is ignored under Docker — compose points it at the bundled database. Everything
else is read from `.env`:

| Var | Without it |
|---|---|
| `JWT_SECRET` | Signs sign-in tokens. Under Docker a development default is used; anywhere else the server refuses to start without it. Changing it signs everyone out. |
| `CLOUDINARY_*` | File and cover uploads fail. |
| `ANTHROPIC_API_KEY` | AI trip planning fails. |
| `GOOGLE_MAPS_SERVER_KEY` | Places, maps and AI plans answer 503. |

### MongoDB runs as a replica set

`lib/credits.js` and `lib/ai/jobs.js` use transactions, which MongoDB refuses on a standalone
server. Compose starts Mongo as a one-node replica set (`rs0`) and initiates it from the
healthcheck; the backend waits until it is healthy. When connecting from the host, add
`directConnection=true` — the set advertises itself as `mongo:27017`, which only resolves
inside Docker.

### Durable AI jobs (optional)

Without Inngest, AI jobs run in-process and are lost on restart, which is fine locally. To run
them through Inngest's dev server, set `INNGEST_DEV=1` in `.env` and:

```bash
docker compose --profile inngest up
```

### Common commands

```bash
docker compose logs -f backend        # follow server logs
docker compose exec mongo mongosh triptribe
docker compose down                   # stop; data is kept in the mongo-data volume
docker compose down -v                # stop and wipe the database
```

## Run without Docker

```bash
npm install
cp .env.example .env    # set JWT_SECRET; MONGODB_URI must point at a replica set (Atlas works)
npm run dev
```

## Pointing the apps at this backend

- **Web** (`../TripTribe-frontend`): API base `http://localhost:3000`.
- **Mobile** (`../TripTribe-Mobile`): `EXPO_PUBLIC_API_URL=http://localhost:3000` in its `.env`.
  In dev builds the app rewrites `localhost` to this Mac's LAN IP, so it works from the iOS
  Simulator and from a physical iPhone on the same Wi-Fi.
