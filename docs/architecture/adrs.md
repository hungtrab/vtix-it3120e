# Architecture Decision Records (ADR-001 to ADR-007)

## ADR-001 — Hybrid Architecture Style (Service-Based + Space-Based + Event-Driven)
- **Context:** Normal daily traffic is low (<50 req/s), but concert openings create a sudden 100× spike (150k–250k concurrent users competing for 10k–50k finite seats).
- **Decision:** Adopt a **3-style hybrid**: (1) **Service-Based** core for discovery, identity, events, and settlements; (2) **Space-Based** (`l05` p.40) *only* for the hot seat-holding path; (3) **Event-Driven Broker** (`l05` p.39) via Transactional Outbox for notifications, transfer updates, and batch refund Sagas.
- **Trade-offs:** Slightly higher complexity than a monolith, mitigated by confining Space-Based partitioning to one well-defined port (`SeatGridPort`).

## ADR-002 — Virtual Waiting Room with Stateless App Tier + Externalized Replicated State
- **Context:** Directly exposing seat maps to 150k–250k users at `saleOpenTime` saturates connections and rewards bots.
- **Decision:** Place a Virtual Waiting Room in front of the Sales PUs. App pods remain **stateless**, while queue ranks, per-user deduplication (C02), 5-minute disconnect grace timestamps (C04), and consumed one-time `jti` tokens (C05) live in replicated **Redis Cluster** (`QueueStorePort`). Pre-queue entrants are shuffled via Fisher-Yates at open (C01) and admitted in controlled batches with HMAC-signed 10-minute tokens.
- **Trade-offs:** Adds a Redis dependency, but eliminates single-node failure (C07) and prevents replay/multi-tab abuse.

## ADR-003 — Zone-Partitioned In-Memory Sales PUs & Dual-Layer Anti-Oversell
- **Context:** Classic Space-Based write-behind risks overselling if a Processing Unit crashes before flushing to the DB and before replicating to its standby. Additionally, Standing GA zones lack individual seat IDs.
- **Decision:**
  1. Partition inventory **by Zone** (`PU-1` primary for Zones A/B + standby for C/D; `PU-2` primary for C/D + standby for A/B) to eliminate Space-Based *data collisions*.
  2. Split durability cleanly: temporary **`SeatHold` (7 min)** lives in PU memory (mirrored to standby; losing a pre-payment hold simply asks the buyer to re-select). Final **`Order Confirmed + Ticket Issued`** commits **synchronously** to PostgreSQL (or SQLite WAL locally) with two DB guards: partial `UNIQUE(event_id, seat_id)` on active seated tickets AND `CHECK(sold_count <= capacity)` on standing zones. Write-behind is restricted to non-financial telemetry.
- **Trade-offs:** Synchronous DB commit on payment adds ~5–15 ms, which is negligible because checkout volume is naturally capped by finite venue seats (e.g., 50,000 seats = at most 50,000 payment commits, well within a single PostgreSQL primary's 1,500–3,000 write TPS).

## ADR-004 — Transactional Outbox & Idempotent Event Consumers
- **Context:** Issuing tickets and publishing email/SMS/analytics events across separate systems risks dual-write inconsistency.
- **Decision:** Insert `OutboxEvent` rows inside the **same ACID transaction** as `Order Confirmed`. A dispatcher publishes to the broker; every consumer records `(consumer, eventId)` in `processed_events` to guarantee idempotent execution even under retries.

## ADR-005 — Payment Reliability: CAS Extension, Real QR Adapters & Reconciler
- **Context:** Real-world concert incidents showed buyers losing money when payment callbacks arrived after seat-hold expiry or failed silently.
- **Decision:**
  1. Transition `Held -> PaymentPending` via **atomic CAS**, extending hold by at most **+10 min** (≤17 min total) and enforcing **max 1 active `PaymentPending` order per account** to prevent inventory-locking DoS.
  2. Implement `PaymentGatewayPort` with 3 swappable adapters: **`VietQRSePayAdapter`** (real bank transfer QR + SePay webhook), **`VNPayAdapter`** (HMAC-SHA512 signed URL + IPN), and **`FakePaymentAdapter`** (automated fault injection).
  3. Enforce `UNIQUE(order_id, gateway_txn_id)` for idempotency (C14). On late callback after `Expired` (C13), reclaim seats if still free; otherwise auto-refund immediately. Run a 60s `Reconciler` job to recover dropped webhooks (C15).

## ADR-006 — Isolated Internal Gate Scanner & Offline CAP-AP Check-in
- **Context:** Stadium Wi-Fi/4G routinely fails when 40,000 attendees arrive; mixing gate check-in routes with the public customer website widens the attack surface and exposes staff ops to flash-sale load.
- **Decision:**
  1. Serve Public Customers (`vtix.*` → `:3000`), Venue Gate Check-in (`gate.*` → `:3001/gate.html`), and Organizer Management (`organizer.*` → `:3001/organizer.html`) on **3 strictly separated Nginx subdomains** with independent Argon2id sessions and role checks (`403 Forbidden` on cross-role calls), plus Tailscale/VPN access control for internal origins.
  2. Freeze ticket transfers at **T−24h** (BR-14), export AES-256-GCM encrypted zone snapshots + persistent **Ed25519** public key (`/app/data/ed25519.key.json`) to gate scanners.
  3. During outage, choose **Availability over Consistency (CAP AP)**: verify Ed25519 signatures offline via WebCrypto and admit locally. On reconnect, `syncOfflineBatch()` detects cross-gate duplicate scans (C23) and alerts venue security.

## ADR-007 — Storage Sizing, Production Capacity & Two-Tier Elastic Deployment
- **Storage Sizing (5M tickets/year, ~2,000 events/year):**
  - Raw relational rows ≈ 10 GB/year; **including PostgreSQL tuple headers, B-tree/unique indexes, and ~30% bloat ≈ 25–35 GB/year**.
  - Hot DB (1–2 years): **~50–70 GB** on 1 PostgreSQL Primary + 1 Read Replica. Cold archive (years 3–10 for 10-year Vietnamese accounting retention): yearly partitions compressed to S3/R2 (**~100–350 GB** total over 10 years).
  - Media (banners, seat-map SVG/JSON): **~10 GB/year** on Object Storage + CDN. **Zero static QR/PDF files stored** (generated dynamically from signed payloads).
  - Hot RAM during flash-sale: **< 2 GB** (200k queue entries ≈ 100 MB; 50k seats ≈ 10 MB; 50k active holds ≈ 50 MB).
  - Access logs sampled at **1%** (14d retention); 4xx/5xx error & financial audit logs retained **100%**.
- **Production Capacity Targets:**
  - **Waiting Room:** 150,000–250,000 concurrent users (500k+ with Edge/CDN).
  - **Sales PUs:** 2,000–5,000 concurrent active buyers (20k–40k in-memory hold ops/s).
  - **Checkout Commits:** 300–500 paid orders/s (bounded by external VNPay/bank gateway rate limits; PostgreSQL 8 vCPU handles 1,500–3,000 write TPS).
- **Elastic Deployment (Oracle Cloud Ampere A1 / GCP Singapore):**
  - **Edge & Reverse Proxy (`app/nginx/nginx.conf`):** Cloudflare CDN/WAF + **Nginx 1.27** enforcing **3 isolated subdomain server blocks** (`vtix.*` → `:3000`, `gate.*` → `:3001`, `organizer.*` → `:3001`), **2-second micro-caching** on `GET /api/events` (absorbs ~95% of homepage F5 storms), multi-tier IP rate limiting (`5r/m` on `/api/auth/*` against Argon2id CPU DoS, `5r/s` on `/api/sales/hold`, `20r/s` browse, unthrottled signed `/api/webhooks/*`), complemented by per-`userId` Token-Bucket rate limiting in `server-public.js`.
  - **Baseline (99% time):** 2 Core pods (`2vCPU/4GB`) + 2 Sales PU (`2vCPU/4GB`) + Redis (`2–4GB`) + PG Primary (`4vCPU/16GB NVMe`) + 1 Replica.
  - **Scheduled Flash-Sale Pre-Warm (1h before → 2h after):** 6–8 Waiting Room pods + Redis Cluster (3 shards × 4 GB) + 4–6 Sales PU pods (`4vCPU/8GB`) + 4 Payment/Reconciler workers + PG Primary (`8vCPU/32GB NVMe`).
  - **Local Laptop Simulation:** Node 22 + SQLite WAL runs the exact same codebase offline as a functional & concurrency prototype.
