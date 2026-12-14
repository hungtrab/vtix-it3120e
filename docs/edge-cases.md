# VTix Edge-Case Catalog (31 Scenarios — C01 to C31)

Every operational, concurrency, financial, security, and failure scenario is traced to its Use Case, Business Rule / ADR, and automated test or demo verification.

| ID | Category | Edge Case | Handling Strategy | UC / BR / ADR | Verification |
|---|---|---|---|---|---|
| **C01** | Waiting Room | Thousands join before sale open | Pre-queue with randomized Fisher-Yates shuffle at open | UC06, BR-01, ADR-002 | `vtix-core.test.js` (C01) |
| **C02** | Waiting Room | 1 account opens multiple tabs/devices | Deduplicated to 1 queue slot per `(eventId, userId)` | UC06, BR-02 | `vtix-core.test.js` (C02) |
| **C03** | Waiting Room | Bots / fake accounts | CAPTCHA challenge at queue entry + Argon2id auth + 3-tier rate limit (`5r/m` auth, `5r/s` hold) | UC06, UC15, ADR-002 | `vtix-core.test.js` (C03), `http-isolation.test.js` |
| **C04** | Waiting Room | User closes tab and returns | Heartbeat grace period of 5 min; expires afterwards | UC06, BR-03 | `vtix-core.test.js` (C04) |
| **C05** | Waiting Room | Shared or replayed admission token | HMAC-signed, bound to `(userId, eventId)`, 10 min TTL, single-use `jti` | UC-I01, BR-04 | `vtix-core.test.js` (C05) |
| **C06** | Waiting Room | Tickets sell out while queue remains | Shows "temporarily sold out"; expired holds reopen seats to next batch | UC06, UC07 | `sales-service.js` |
| **C07** | Waiting Room | Waiting room app pod crashes | Stateless app tier + externalized replicated Redis state keeps rank & `jti` | ADR-002 | `15-component`, `17-deployment` |
| **C08** | Seat Hold | Two users click same seat in same ms | Single-threaded atomic lock on owning Zone PU; loser gets nearest free seats | UC07, BR-11, ADR-003 | `vtix-core.test.js` (C08), `load_test.js` |
| **C09** | Seat Hold | User exceeds 4-ticket limit across orders | Counts `owned + currently held + requested <= 4` | UC-I01, BR-05 | `vtix-core.test.js` (C09) |
| **C10** | Seat Hold | 7-min hold expires during form entry | Sweeper transitions `Held -> Expired` and returns seats to PU | UC07, BR-06 | `vtix-core.test.js` (C10) |
| **C11** | Seat Hold | Standing GA zone (no seat numbers) | Atomic PU capacity counter + DB `CHECK(sold_count <= capacity)` | UC07, BR-11, ADR-003 | `vtix-core.test.js` (C11) |
| **C12** | Seat Hold | Primary Sales PU node crashes mid-sale | Standby PU promotes with mirrored holds; sync DB `UNIQUE` blocks oversell | ADR-003, BR-11 | `vtix-core.test.js` (C12) + Internal UI |
| **C13** | Payment | Money deducted, webhook arrives after expiry *(real incident)* | Atomic CAS `Held -> PaymentPending` (+10m, max 1/user); if late: reclaim if free, else **auto-refund** | UC08, BR-07/08, ADR-005 | `vtix-core.test.js` (C13a/b/c) |
| **C14** | Payment | Duplicate payment webhook sent | Idempotent `UNIQUE(order_id, gateway_txn_id)` returns `200 OK` | UC08, BR-09, ADR-004 | `vtix-core.test.js` (C14) |
| **C15** | Payment | Webhook never arrives (dropped) | `Reconciler` polls gateway for stale `PaymentPending` orders & issues/expires | UC08, ADR-005 | `vtix-core.test.js` (C15) |
| **C16** | Payment | Buyer pays twice (2 txns for 1 order) | First confirms order; second distinct txn triggers automatic refund | UC08, BR-09 | `vtix-core.test.js` (C16) |
| **C17** | Payment | Two buyers race for last promo code use | Single atomic SQL `UPDATE ... WHERE used_count < max_uses` | UC03, UC08, BR-10 | `vtix-core.test.js` (C17) |
| **C18** | Payment | Email/SMS delivery fails | Ticket immediately visible in "My Tickets"; Outbox retries notification | UC09, ADR-004 | `vtix-core.test.js` (C18) |
| **C19** | Post-Purchase | Transfer to unregistered recipient | 48h claim window, auto-cancelled at **T−24h** cutoff; returns to sender | UC10, BR-14 | `vtix-core.test.js` (T−24h) |
| **C20** | Post-Purchase | Sender screenshots QR before transfer | Transfer revokes old ticket and signs new QR with `qrVersion + 1` | UC10, UC13, BR-12 | `vtix-core.test.js` (C20) |
| **C21** | Post-Purchase *(Backend-only)* | Seller lists ticket then tries old QR | Backend policy disables QR while listed and auto-delists at T−24h *(public resale UI deferred in v1)* | BR-14 | `vtix-core.test.js` (C21) |
| **C22** | Post-Purchase *(Backend-only)* | Scalpers inflate resale prices | Backend policy caps `askingPrice <= faceValue` *(public resale UI deferred in v1)* | BR-13 | `vtix-core.test.js` (C22) |
| **C23** | Venue Gate | Two offline gates scan same QR | **CAP AP** admits offline; mitigated by zone-bound gates, **T−24h freeze**, and security conflict alert on sync | UC13, BR-14, ADR-006 | `vtix-core.test.js` (C23) + `gate.html` |
| **C24** | Venue Gate | Forged / tampered QR code | Offline persistent Ed25519 signature verification via pre-loaded public key | UC13, ADR-006 | `vtix-core.test.js` (C24) |
| **C25** | Venue Gate | Lost/stolen gate scanner device | Isolated `gate.*` subdomain (`:3001`), Argon2id `GateStaff` session revocation, AES-256-GCM snapshot | UC13, BR-15, ADR-006 | `http-isolation.test.js`, `crypto-signer.js` |
| **C26** | Venue Gate | Wrong event / wrong zone / re-entry | Offline & online verifier rejects mismatched `eventId` / `zoneId` with reason | UC13, NFR-07 | `checkin-service.js` |
| **C27** | Lifecycle | Event cancelled after ticket sales | Batch refund Saga cancels transfers/resales, revokes tickets, refunds orders | UC12, BR-16, ADR-004 | `vtix-core.test.js` (C27) |
| **C28** | Lifecycle | Event rescheduled to new date | Tickets remain valid; 7-day customer refund window; settlement shifts to `T_new+7` | UC12, BR-18 | `vtix-core.test.js` (C28) |
| **C29** | Lifecycle | Organizer edits seat map mid-sale | Modifications to zones with active holds/sales forbidden; `layoutVersion` bumped | UC01, BR-17 | `models.js` / `seed.js` |
| **C30** | Lifecycle | Event cancelled after organizer payout | Prevented by mandatory **T_actual + 7 days** settlement escrow | UC14, BR-18 | `vtix-core.test.js` (C30) |
| **C31** | Security | Credential stuffing / cross-role abuse | Argon2id password hashing + `HttpOnly` sessions + `5 req/min` auth rate limit (`429`) + strict RBAC (`403`) | UC15, BR-15, NFR-09 | `http-isolation.test.js` (`429` & `403`) |
