# VTix — Defense Rehearsal & Anticipated Instructor Q&A

Prepare all 5 members (A, B, C, D, E) to answer cross-domain questions smoothly.

## 1. Architecture & Scalability
1. **"Why Space-Based? Isn't it overkill for a student project?"**
   - *Answer:* We do NOT apply Space-Based everywhere. Our weighted comparison (Section 4.1.1) shows Space-Based is applied **strictly to the hot seat-hold path** (`SalesPU-1`/`PU-2` partitioned by zone), where 150k–250k fans cause a 100× spike. Once seats are held, checkout volume is naturally capped by finite venue seats (e.g., 50,000 seats), so PostgreSQL ACID commits handle payments effortlessly.
2. **"You ran SQLite on a laptop—how can you claim Space-Based?"**
   - *Answer:* We explicitly distinguish the laptop runtime as a **functional & concurrency prototype** proving zone partitioning, PU-1 failover to PU-2, atomic locking, idempotency, and SQLite partial `UNIQUE` / `CHECK` constraints. Thanks to our 6 Ports & Adapters (`14-design-class-ports`), production swaps in PostgreSQL 16 + Redis 7 + separate PU containers via Docker/K8s on OCI Ampere A1 or GCP Singapore without touching domain logic.
3. **"If Waiting Room is stateless, how do you prevent 1 user opening 10 tabs or replaying an admission token?"**
   - *Answer:* The **application pods** are stateless, while queue ranks, `(eventId, userId)` deduplication (C02), 5-min grace timestamps (C04), and consumed `jti` tokens (C05) live in replicated **Redis Cluster** (`QueueStorePort`). Restarting an app pod loses zero queue state (C07).

## 2. Concurrency, Data Integrity & Storage
4. **"What if PU-1 crashes before write-behind flushes to the DB?"**
   - *Answer:* We split durability (ADR-003): only temporary `SeatHold` (pre-payment) lives in PU memory (mirrored to standby PU-2; worst-case pre-payment hold loss simply asks the user to re-pick). **Paid orders and issued tickets NEVER use write-behind**—they commit **synchronously** to PostgreSQL/SQLite protected by partial `UNIQUE(event_id, seat_id)` (for seated zones) and `CHECK(sold_count <= capacity)` (for standing GA zones).
5. **"How much storage do you need over 10 years?"**
   - *Answer:* At 5M tickets/year, raw rows are ~10 GB/year, and **~25–35 GB/year including PostgreSQL tuple headers, indexes, and ~30% bloat** (ADR-007). Hot data (1–2 years, ~50–70 GB) sits on 1 PG Primary + 1 Replica; years 3–10 are partitioned and archived compressed to S3/R2 (~100–350 GB over 10 years). We store **zero** static QR/PDF files (generated dynamically from signed payloads), and hot flash-sale RAM is under **2 GB**.
6. **"What is your real maximum throughput?"**
   - *Answer:* Separate 3 layers: (1) Waiting Room: **150k–250k concurrent users** (500k+ on Edge); (2) Sales PUs: **2k–5k active selectors** (20k–40k hold ops/s); (3) Checkout: **300–500 paid orders/s**, where the real bottleneck is external payment gateway (VNPay/bank) rate limits—not PostgreSQL (1,500–3,000 write TPS).

## 3. Payment, Offline Check-in & Security
7. **"How do you prevent the real Ticketbox 'paid without ticket' incident?"**
   - *Answer:* Three layers (ADR-005): (1) Atomic CAS `Held -> PaymentPending` extends hold by +10 min (max 1 pending/user anti-DoS); (2) Idempotent `UNIQUE(order_id, gateway_txn_id)` webhook handling—if a callback still arrives late after `Expired`, VTix reclaims seats if free or **auto-refunds** immediately (C13); (3) A 60s `Reconciler` recovers dropped webhooks (C15).
8. **"How can your demo take real money with a real QR code without a corporate VNPay contract?"**
   - *Answer:* `PaymentGatewayPort` supports 3 swappable adapters: `VietQRSePayAdapter` generates a real NAPAS 247 VietQR image scannable by any VN bank app / VNPay-QR (deducting real 2.000đ and triggering an automatic SePay webhook in 2–5s), `VNPayAdapter` implements official VNPay HMAC-SHA512 IPN signing for Sandbox, and `FakePaymentAdapter` enables zero-cost chaos testing.
9. **"Why is the Gate QR Scanner a separate website? What if two offline gates scan the same ticket?"**
   - *Answer:* Isolating `:3001` (Internal Staff Web + `X-Staff-Key` + VPN/Tailscale) from `:3000` (Public Customer Site) removes check-in APIs from public attack surface and shields stadium entry from flash-sale load. For offline check-in (ADR-006), we explicitly choose **CAP AP** (availability over strict consistency) and mitigate duplicate screenshots via: (1) **T−24h unified freeze** on transfers & resales, (2) zone-bound gates, (3) Ed25519 offline signature verification, and (4) instant security conflict alerts upon reconnect (`C23`).
