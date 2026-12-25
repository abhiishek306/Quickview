# Quickview

Quickview is a full-stack movie ticket booking platform with a React frontend and an Express/MongoDB backend.

## What is included

- Browse movies by section:
  - Movies (all available movies)
  - Theaters (currently in theaters)
  - Releases (recently released)
- Movie details page with trailer playback
- Home trailer gallery with click-to-play behavior
- Seat selection and booking flow
- Stripe checkout integration
- Stripe webhook payment status updates
- Clerk authentication
- Admin area for adding/listing shows and bookings
- Real-time seat updates using Socket.IO
- Production-oriented middleware (rate limiting, helmet, compression, logging)

## Project structure

- `client/`: React + Vite app
- `server/`: Express API + MongoDB

## Prerequisites

- Node.js 18+
- npm
- Docker Engine with Docker Compose v2 (for `npm run test:contention`)
- MongoDB Atlas (or local MongoDB)
- Clerk account
- Stripe account
- TMDB API token

## Environment variables

Create environment files before running.

### Client (`client/.env`)

Example:

```env
VITE_CURRENCY='$'
VITE_CLERK_PUBLISHABLE_KEY=your_clerk_publishable_key
VITE_BASE_URL=http://localhost:3000
VITE_TMDB_IMAGE_BASE_URL=https://image.tmdb.org/t/p/original
```

### Server (`server/.env`)

Use your existing server configuration and ensure these are present:

- `MONGODB_URI`
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_SECRET_KEY`
- `TMDB_API_KEY`
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `CLIENT_URL` (for Stripe success/cancel redirects)
- `REDIS_URL` (required for atomic seat reservations and Socket.IO scaling)

### Vercel deployment

Deploy the backend and frontend as separate Vercel projects. Set the backend project's Root Directory to `server`; Vercel detects the Express app from `server.js` and must preserve incoming paths such as `/api/show/all` (do not add a catch-all rewrite to `/server.js`). Set the frontend project's Root Directory to `client`, and configure `VITE_BASE_URL` to the backend deployment URL plus the client Clerk publishable key in its Vercel environment. Add the required server variables in the backend project's Vercel environment settings; local `.env` files are ignored and are not uploaded during deployment. Redeploy after changing environment variables.

## Installation

Install dependencies separately:

```bash
npm --prefix client install
npm --prefix server install
```

## Run locally

Start backend:

```bash
npm --prefix server run dev
```

Start frontend:

```bash
npm --prefix client run dev
```

Client default URL: `http://localhost:5173`

Server default URL: `http://localhost:3000`

## Build

Build frontend:

```bash
npm --prefix client run build
```

Server sanity check:

```bash
npm --prefix server run check
```

Run focused authorization, show-input, and seat-hold regression tests with `npm run test:security`.

Run the high-contention reservation test from the repository root with `npm run test:contention`. Docker Compose provisions Redis, a single-node MongoDB replica set, the test API, and k6. It verifies database seat/payment invariants, transaction rollback, open-transaction process recovery, and five worker-kill trials against a durable Stripe-idempotency test stub. Refund recovery waits for the worker lease to expire naturally and reports its median and range. It also sends a locally generated, Stripe-SDK-signed payment webhook through the real endpoint. These are local simulations, not live Stripe refunds or Stripe CLI deliveries. Test volumes are isolated per run and previous result files are preserved. The auth and payment-confirmation bypass is enabled only when `NODE_ENV=test` and `ENABLE_LOAD_TEST_MODE=true`.

### Load and performance test matrix

Run `npm run test:performance` to repeat one isolated workload at least five times. Choose `normal_booking_traffic` (default), `large_seat_map`, `duplicate_webhooks`, or `payment_expiry_race` with `K6_SCENARIO`; `K6_DURATION` changes the normal-traffic run length. The large-seat scenario requires exactly 10,000 distinct database bookings. The expiry-race scenario uses the local Inngest development server, a 2-second hold TTL, and randomized confirmation delays, then checks terminal booking states and released locks. Each run is checked against MongoDB state, and JSON summaries are retained in `tests/load/.results/`.

Additional benchmarks:

- `npm run benchmark:scale` tests booking traffic behind nginx with 1, 2, and 4 API instances, five runs per setting, and a 1 CPU / 1 GiB memory limit per API instance.
- `npm run benchmark:database` compares indexed and unindexed query/transaction latency over five repeats.
- `npm run test:redis-interruption` performs five Redis stop/restart checkout trials and verifies database state.
- `npm run test:inngest-expiry` runs the real Inngest development server with a 2-second hold TTL and verifies expiration and seat-lock release.

The suite reports p50, p95, and p99 for these metrics separately:

- Successful checkout latency
- Rejected checkout latency
- Redis lock acquisition latency
- Database transaction latency
- Webhook processing latency
- Seat synchronization latency

The k6 response callback treats expected 409 conflicts as non-failures. Oversells, confirmed-seat ownership, payment journal counts, and booking states are checked from MongoDB after each run; they are not inferred from k6 counters. Duplicate load-test webhooks use `POST /api/booking/load-test/webhook`, available only in test load mode. The local signed-webhook check exercises signature verification but is not a Stripe CLI delivery or a live Stripe account test.

### Booking accounting

Paid bookings and successful refunds write balanced double-entry transactions in MongoDB transactions. When a paid booking conflicts with a seat reservation, the booking state change, payment journal entry, and durable refund intent are committed atomically. A leased worker processes intents with a stable Stripe idempotency key; a crash after Stripe accepts a refund safely retries the same key. Refund journal posting and outbox completion are atomic. Pending Stripe refunds remain tracked as submitted; failed refunds are retained for investigation. Amounts are integer USD cents and journal writes are idempotent. Administrators can read account totals at `GET /api/admin/ledger/balances`.

Show times entered by administrators are interpreted and displayed in UTC, independent of the server and browser timezones. Production bookings accept only the current seat layout (`A1`–`J9`); test mode allows broader seat identifiers for large-map load tests. Seat reservations last 31 minutes to cover Stripe Checkout's 30-minute expiration with a one-minute safety buffer.

MongoDB owns its write-ahead logging, checkpointing, recovery, and write batching; this application does not maintain a second WAL or implement application-level group commit. API rate limiting provides overload rejection rather than an unbounded in-memory write queue.

## Important notes

- There is no root `package.json` script for `npm run dev`.
- Run scripts from `client/` and `server/` (or use `npm --prefix ...`).
- Trailer playback is implemented via YouTube iframe embeds for stability.

## API highlights

- `GET /api/show/now-playing`
- `GET /api/show/all`
- `GET /api/show/:movieId`
- `POST /api/booking/create-booking`
- `POST /api/stripe`

## Deployment

- Frontend and backend can be deployed independently.
- Ensure production environment variables are configured on both services.
- Set proper CORS origins and webhook URLs in production.

## License

This project is provided as-is for educational and development use.
