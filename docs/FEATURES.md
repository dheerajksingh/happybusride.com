# Implemented Features — Living Index

Check here before claiming something is or isn't built — but don't trust this blindly either. It's only as current as the last person (or Claude) who updated it. If it's wrong or missing something, grep the code and fix this file. Backfilled 2026-11-24 via a full read of all 141 `route.ts` files under `src/app/api/`.

## Passenger — search & booking
- One-way search, with segment-aware seat/fare computation (raw-SQL route-stop self-join, lazy trip creation) — `src/app/api/search/route.ts`
- **Connecting search — exactly one transfer**, via set-intersection of reachable-from-origin / can-reach-destination city sets, 20-min min connection buffer — `src/app/api/search/connecting/route.ts`
- Seat map per schedule+date+segment (BOOKED/LOCKED/AVAILABLE, with stale-lock cleanup) — `src/app/api/schedules/[scheduleId]/seats/route.ts`
- Seat lock/release (up to 6 seats) — `src/app/api/seats/lock/route.ts` → `src/lib/seat-lock.ts`
- Booking creation + payment initiation (authoritative server-side fare recompute, Serializable-transaction overlap check, 1 retry on conflict) — `src/app/api/payments/initiate/route.ts`
- Payment confirmation — **mock gateway, always succeeds** — `src/app/api/payments/confirm/route.ts` → `src/lib/payment.ts`
- Bulk booking (agent walk-in cash sale or passenger multi-seat) — plain `findMany`-based availability check, **not** the dedicated seat-lock flow (more race-prone) — `src/app/api/bookings/bulk/route.ts`
- Connecting (2-leg) booking — atomic across both legs, **payment mocked/auto-succeeded** — `src/app/api/bookings/connecting/route.ts`
- My bookings list / detail (by id or PNR) — `src/app/api/bookings/route.ts`, `src/app/api/bookings/[bookingId]/route.ts`
- Cancel → refund calculation (policy + time-to-departure) — **seats are explicitly NOT released on cancel** (comment confirms; relies on booking-status filtering elsewhere) — `src/app/api/bookings/[bookingId]/cancel/route.ts`
- Driver ticket scan — PNR + optional QR-token verification; **lookup/verification only, doesn't mark boarded** — `src/app/api/driver/scan/route.ts`
- Reviews — post (only on COMPLETED own bookings) + public list — `src/app/api/reviews/route.ts`

## Freight
- **Multi-leg search — full BFS across the entire route network, up to 5 legs, enumerates ALL paths (not cheapest-only), rebuilds the graph from scratch every request** — `src/app/api/freight/search/route.ts`
- Requires an APPROVED agent at every handover point (origin, destination, each transfer city); checks per-trip weight+volume capacity
- Pricing via admin-configured, Claude-generated JS function (`new Function()`, no sandboxing) or a static fallback formula
- Booking (PENDING_PAYMENT) → confirm (payment mock, outbox event `freight.booking.created` → emails leg agents) — `src/app/api/freight/book/route.ts`, `src/app/api/freight/confirm/route.ts`
- Agent walk-in booking — cash, auto-confirmed, no payment-gateway flow — `src/app/api/agent/freight/book-walkin/route.ts`
- Leg status progression (PENDING→AGENT_RECEIVED→LOADED/COLLECTED), derives parent booking status, computes agent handling earnings — `src/app/api/agent/freight/[legId]/status/route.ts`
- Public tracking by bookingRef or QR token — `src/app/api/freight/track/[ref]/route.ts`
- Agent-based handover leg builder (ORIGIN/INTERIM/FINAL) — `src/lib/freight-legs.ts`

## Charter (whole-bus hire)
- Book (days×rate + km×rate, deposit, **mock payment**) — `src/app/api/charter/book/route.ts`
- Confirm (**mock payment confirmation**) — `src/app/api/charter/book/[bookingId]/confirm/route.ts`
- List / detail / cancel (status change only, **no refund calculation** unlike regular bookings) — `src/app/api/charter/bookings/`
- Buses listing/detail (charter-available, APPROVED operators only) — `src/app/api/charter/buses/`
- Unauthenticated price quote preview — `src/app/api/charter/quote/route.ts`
- Multi-waypoint route distance (Google Routes API, Haversine×1.35 fallback, custom polyline decoder) — `src/app/api/charter/route-distance/route.ts`

## Corporate charter
- Self-registration (company + user + profile) — `src/app/api/corporate/register/route.ts`
- Charter request CRUD, pre-filled suggested price from `CorporatePricingRule` — `src/app/api/corporate/requests/`
- Operator bidding: operators submit quotes, corporate accepts one bid (rejects the rest, awards the request) — `src/app/api/corporate/requests/[id]/bids/route.ts`, `src/app/api/operator/corporate/route.ts`
- Employee roster management (bulk create/replace, per-employee edit) — `src/app/api/corporate/requests/[id]/employees/`
- **Employee-shuttle route planner — a real greedy VRP-style optimizer**: geocodes office address, clusters employee homes into pickup stops by grid-bucketing, greedily assigns stops to bus routes under a travel-time budget via nearest-neighbor heuristic, calls Google Routes API per bus, recursively re-splits a route if real road time exceeds budget — `src/app/api/corporate/requests/[id]/routes/route.ts`
- Chat between corporate and operator per request — `src/app/api/corporate/requests/[id]/messages/route.ts`
- Batch geocoding (no DB cache, unlike `/api/distance`) — `src/app/api/corporate/geocode/route.ts`

## Cab / Shuttle
- Operator self-registration — **no admin approval gate found** (unlike bus operators/agents) — `src/app/api/cab/register/route.ts`, `src/app/api/shuttle/register/route.ts`
- Operator-side booking list + dashboard (pending count) — `src/app/api/cab/bookings/`, `src/app/api/cab/dashboard/`, `src/app/api/shuttle/bookings/`, `src/app/api/shuttle/dashboard/`
- Shuttle vehicle registration — `src/app/api/shuttle/vehicles/route.ts`
- **No customer-facing booking-creation endpoint found for either cab or shuttle** — only operator-side read/list exists in this API surface.

## Operator
- Bus CRUD, seat layout (destructive rewrite — deletes+recreates all `Seat` rows, no history), maintenance log, charter-for-hire settings — `src/app/api/operator/buses/`
- Driver CRUD (creates User+Driver together) — `src/app/api/operator/drivers/route.ts`
- Route CRUD, auto cumulative-distance backfill on create/stop-edit — `src/app/api/operator/routes/`
- Inter-city distance lookup (DB cache → Google Routes API → Haversine×1.35 fallback) — `src/app/api/operator/routes/distance/route.ts`
- Schedule CRUD — auto-generates `Trip` rows 90 days out, filtered by day-of-week; regeneration preserves trips that already have bookings — `src/app/api/operator/schedules/`
- Trips list (sortable, paginated, distinct-seat occupancy calc) + driver reassignment — `src/app/api/operator/trips/`
- Fare rules per seat-type/segment — `src/app/api/operator/fares/route.ts`
- Agent linking + discovery by route-served cities — `src/app/api/operator/agents/`
- Freight overview (read-only) — `src/app/api/operator/freight/route.ts`
- Operator↔agent messaging (GET also marks messages read as a side effect) — `src/app/api/operator/messages/`
- Profile/KYC (upsert company info, bank/doc fields) — `src/app/api/operator/route.ts`
- Dashboard + earnings (passenger + freight, by bus/period) — `src/app/api/operator/dashboard/route.ts`, `src/app/api/operator/earnings/route.ts`

## Agent
- Self-registration (no auth required) — `src/app/api/agent/register/route.ts`
- Operator linking + city-based bus/operator discovery — `src/app/api/agent/operators/route.ts`, `src/app/api/agent/city-buses/route.ts`
- Passenger bookings made by this agent — `src/app/api/agent/bookings/route.ts`
- Freight dashboard (booked vs. handling) — `src/app/api/agent/freight/route.ts`
- Agent↔operator messaging (same pattern as operator side, mirrored) — `src/app/api/agent/messages/`
- Earnings (all-time + period breakdown) — `src/app/api/agent/earnings/route.ts`
- Profile/KYC — `src/app/api/agent/profile/route.ts`

## Driver
- Attendance — **check-in only, no explicit check-out endpoint** — `src/app/api/driver/attendance/route.ts`
- Location reporting — **latest point only, overwrites `Trip.currentLat/currentLng`, no history** — `src/app/api/driver/location/route.ts`
- Trips list (next 7 days) + full manifest detail — `src/app/api/driver/trips/`
- Trip status lifecycle (BOARDING→IN_PROGRESS→COMPLETED/DELAYED/CANCELLED); COMPLETED bulk-marks all CONFIRMED bookings COMPLETED — `src/app/api/driver/trips/[tripId]/status/route.ts`

## Admin (45 routes — every one gates on `role === "ADMIN"`, each with its own inline check, no shared middleware)
- Operator lifecycle: create (auto-approved, skips KYC), approve/reject/suspend/deactivate/reactivate (suspend/deactivate also flips linked `User.isActive`) — `src/app/api/admin/operators/`
- Agent / cab-operator / shuttle-operator lifecycle (approve/reject/suspend) — **these do NOT toggle linked `User.isActive`**, unlike full operators — `src/app/api/admin/agents/`, `src/app/api/admin/cab-operators/`, `src/app/api/admin/shuttle-operators/`
- Routes CRUD + bulk distance backfill maintenance tool — `src/app/api/admin/routes/`
- **Dynamic-pricing-config generator**: admin pastes a free-text pricing table → Claude (`claude-opus-4-7`) converts it to a JS function body → executed via `new Function()` with one smoke test, no further sandboxing — for cab, shuttle, freight, and extra-luggage pricing — `src/app/api/admin/pricing/{cab,shuttle,freight,extra-luggage}/generate/route.ts`. **This is static pricing via LLM codegen, not demand/occupancy-based pricing.**
- Platform commission config (`CommissionRule`) — `src/app/api/admin/pricing/route.ts`
- Corporate per-km pricing rules — `src/app/api/admin/corporate/pricing/route.ts`
- Agent charge config (commission % per leg type) — `src/app/api/admin/agent-charges/route.ts`
- Refunds: approve (**credits wallet, not original payment method**; calls mock `processRefund`) / reject — `src/app/api/admin/refunds/[refundId]/approve/route.ts`
- Disputes list + resolve — `src/app/api/admin/disputes/`
- Cache management: list/clear keys, CSV upload (real DB-sync handler exists only for `cities`; any other key just gets raw-stored, no DB sync) — `src/app/api/admin/cache/`
- Dashboard + analytics + earnings aggregation (operator/freight/agent/shuttle, each capped at 500 rows, no pagination) — `src/app/api/admin/dashboard/route.ts`, `src/app/api/admin/analytics/route.ts`, `src/app/api/admin/earnings/route.ts`
- Bookings/users/charter list views (several hardcoded at 100-row caps, no real pagination) — `src/app/api/admin/bookings/`, `src/app/api/admin/users/`, `src/app/api/admin/charter/`

## Auth / identity
- NextAuth v5 (web session) — `src/app/api/auth/[...nextauth]/route.ts`
- Mobile/staff login (email+password → 30-day HS256 JWT) — restricted to OPERATOR/DRIVER/AGENT/ADMIN/SHUTTLE_OPERATOR/CAB_OPERATOR, passengers excluded — `src/app/api/auth/mobile/route.ts`
- A **second** mobile token-minting path that trusts a caller-supplied `userId` directly with no password/OTP check of its own — `src/app/api/mobile/auth/token/route.ts`
- OTP send/verify, plus MSG91 widget verification with an explicit anti-replay check (cross-checks the widget token's phone claim) — `src/app/api/otp/`
- Shared mobile bearer-JWT verifier, used across bookings/charter/seats/payments/profile/reviews/upload/wallet — `src/lib/mobile-auth.ts`

## Wallet / payments
- Wallet balance + last 50 transactions — **read-only, no top-up/deposit endpoint exists** — `src/app/api/wallet/route.ts`
- **Every payment/refund flow in the entire app — bus bookings, connecting bookings, charter, freight, admin refund approval — runs through one mock module.** No real PSP integration anywhere. — `src/lib/payment.ts`

## Cron / background
- Outbox drain, bearer-secret protected, loops up to 20 drains per invocation — **intended to be hit by an external scheduler; nothing currently schedules it** — `src/app/api/cron/outbox/route.ts`
- Outbox: `recordEvent()` (write-side) / `drainOutbox()` + `relayNow()` (process-side) — **only live event type today is `freight.booking.created`**; only producers are freight booking/confirm/walk-in routes — `src/lib/outbox.ts`, `src/lib/outbox-relay.ts`

## Misc
- Profile self-service (name/gender/dob/address) — `src/app/api/profile/route.ts`
- Generic authenticated file upload (5MB cap, default `kyc` subfolder) — `src/app/api/upload/route.ts`
- City autocomplete (prefix-then-substring match, CDN-cached 1hr) — `src/app/api/cities/route.ts`
- Point-to-point distance (DB cache → Google Routes API → Haversine×1.35 fallback) — `src/app/api/distance/route.ts`

## Cross-cutting patterns worth knowing
- **Dual-auth** (`auth() ?? getMobileSession(req)`) across most passenger-facing routes, supporting both web session cookies and mobile bearer JWTs.
- **Two separate multi-leg algorithms** for structurally similar problems: freight search is general N-leg BFS over the whole network; passenger connecting search is hardcoded to exactly one transfer via set-intersection. Not unified.
- **Inconsistent pagination**: several list endpoints are fully uncapped, others hardcoded at 100 or 500 rows with no cursor — older data silently drops off reports like `/admin/earnings`.
- **Destructive overwrites, no versioning**: bus seat-layout rewrite and route-stop replacement both delete-then-recreate child rows with no history kept.
- **GET-with-side-effect**: both operator↔agent messaging inboxes mark messages read as a side effect of the listing GET, not a separate action.
- **LLM-in-the-loop static pricing** (Claude-generated `new Function()` bodies) already exists for cab/shuttle/freight/extra-luggage — this is a real code-execution surface today, independent of anything else in this doc.

## Confirmed NOT built (as of 2026-11-24)
- No partner/OTA API surface (`api/partners/`, `api/ota/`)
- No real payment gateway — confirmed mock across every money-movement flow in the app
- No wallet top-up / UPI funding flow
- No customer-facing cab or shuttle booking-creation endpoint
- No admin-approval gate for cab/shuttle operator registration (bus operators and agents both have one)
- No demand/occupancy-based dynamic pricing (existing "dynamic" pricing is static-table-via-LLM-codegen, not demand-responsive)
- No scheduled trigger for the outbox drain (manual/inline only)
- No queue/worker library in `package.json` (no SQS client, BullMQ, node-cron, Agenda)
- No distinct "conductor" role — today's roles are passenger/operator/driver/admin/agent/corporate/cab_operator/shuttle_operator
- No location history for buses (latest point only)
- No driver check-out (attendance is check-in only)

## Changelog
Newest first. One line per feature added/updated/deleted — see `CLAUDE.md` for when to add an entry. Don't rewrite history here; append.

- 2026-11-24 — **Backfilled** the full inventory above via a 4-way parallel audit of all 141 `route.ts` files under `src/app/api/`.

---
Update this whenever a feature ships or whenever you (Claude) discover something here is wrong — don't let it go stale like `happybusrid_docs/happybusride-architecture.md` did.
