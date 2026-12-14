# VTix — Implementation Progress & Workflow Tracker

> **Principle:** Diagram-first, clean Ports & Adapters (hexagonal), minimal readable code, language-agnostic domain core (easy to port to Go/Java/Rust/Python), and strict Public (`:3000`) vs Internal Gate (`:3001`) isolation.

## Workflow Pipeline

```
[Phase 0: Plan & 18 Diagrams] ✅ ──▶ [Phase 1: Domain & Ports] ✅ ──▶ [Phase 2: Infra & PUs] ✅
                                                                                │
                                                                                ▼
[Phase 5: Cloud Deploy, Report & Slides] ✅ ◀── [Phase 4: Dual Web Apps & Load Test] ✅ ◀── [Phase 3: Services & 26 Tests] ✅
```

---

## Phase 0 — Planning, Glossary & 18 UML Diagrams
- [x] Audit & finalize [PLAN.md](PLAN.md) (scope, ADR-001..007, storage/capacity/deployment sizing, guideline alignment)
- [x] Lock single-source-of-truth [docs/glossary.md](docs/glossary.md)
- [x] Draw & render all 18 PlantUML diagrams with 0 errors ([diagrams/review.html](diagrams/review.html))
- [x] Visually review & isolate Public Customer Web (`:3000`) from Internal Staff Gate Web (`:3001`)

## Phase 1 — Domain Core & Portable Ports (`app/src/domain/`)
- [x] [app/src/domain/models.js](app/src/domain/models.js) — Canonical states (`Event`, `QueueEntry`, `Order`, `Ticket`), validation & pure state transitions
- [x] [app/src/domain/ports.js](app/src/domain/ports.js) — Language-agnostic Port contracts (`QueueStorePort`, `SeatGridPort`, `OrderRepositoryPort`, `PaymentGatewayPort`, `TicketSignerPort`, `EventBusPort`)

## Phase 2 — Swappable Infrastructure Adapters (`app/src/infrastructure/`)
- [x] [app/src/infrastructure/clock.js](app/src/infrastructure/clock.js) — Injectable clock (real time / fast-forward for TTL & T-24h tests)
- [x] [app/src/infrastructure/crypto-signer.js](app/src/infrastructure/crypto-signer.js) — RFC 8032 Ed25519 ticket QR signing/verification, HMAC admission tokens, AES-256-GCM gate snapshots
- [x] [app/src/infrastructure/queue-memory.js](app/src/infrastructure/queue-memory.js) — `QueueStorePort` adapter (pre-queue shuffle, 1-rank/user dedup, 5m grace, 1-time `jti` anti-replay)
- [x] [app/src/infrastructure/seat-grid-pu.js](app/src/infrastructure/seat-grid-pu.js) — Zone-partitioned `PU-1` (Zone A/B primary, C/D standby) & `PU-2` (Zone C/D primary, A/B standby) with live crash/failover & standing GA atomic counter
- [x] [app/src/infrastructure/repo-sqlite.js](app/src/infrastructure/repo-sqlite.js) — `OrderRepositoryPort` on `node:sqlite` (WAL, partial `UNIQUE` seat constraint, `CHECK(sold_count <= capacity)`, idempotent payments, Transactional Outbox)
- [x] [app/src/infrastructure/payment-adapters.js](app/src/infrastructure/payment-adapters.js) — 3 swappable `PaymentGatewayPort` adapters:
  - `VietQRSePayAdapter` (Real VietQR / VNPay-QR bank transfer — real money + automatic SePay webhook)
  - `VNPayAdapter` (VNPay Sandbox HMAC-SHA512 signed URL + IPN verification)
  - `FakePaymentAdapter` (Chaos simulator: approve / late C13 / duplicate C14 / lost C15)
- [x] [app/src/infrastructure/event-bus.js](app/src/infrastructure/event-bus.js) — Transactional Outbox dispatcher + idempotent consumers
- [x] [app/src/infrastructure/seed.js](app/src/infrastructure/seed.js) — Ticketbox-style concerts (incl. 2.000đ real-money demo concert, seated + standing GA zones, promo codes)
- [ ] Optional: `infrastructure/repo-postgres.js` & `infrastructure/queue-redis.js` (if scaling multi-container Postgres/Redis on OCI/GCP)

## Phase 3 — Application Services & Automated Test Suite (`app/src/application/`, `app/test/`)
- [x] [app/src/application/waiting-room.js](app/src/application/waiting-room.js) — UC06 (pre-queue, shuffle, dedup, grace period, admission token)
- [x] [app/src/application/sales-service.js](app/src/application/sales-service.js) — UC07 + UC-I01 (token & 4-ticket limit, seated + standing atomic hold, conflict suggestions)
- [x] [app/src/application/payment-service.js](app/src/application/payment-service.js) — UC08 (CAS `Held -> PaymentPending` +10m max 1/user, promo atomic counter, idempotent webhook, C13 late-callback reclaim/auto-refund, C15 reconciler)
- [x] [app/src/application/ticket-service.js](app/src/application/ticket-service.js) — UC09–UC12 (Ed25519 QR tickets, transfer `qrVersion+1` & T-24h cutoff, resale `<= faceValue` & T-24h auto-delist, cancel batch refund Saga, T+7 settlement)
- [x] [app/src/application/checkin-service.js](app/src/application/checkin-service.js) — UC13 (T-24h encrypted zone snapshot, offline Ed25519 verify, batch sync & C23 dual-gate conflict detection)
- [x] [app/src/app-factory.js](app/src/app-factory.js) — Clean composition root wiring Ports & Adapters
- [x] [app/test/vtix-core.test.js](app/test/vtix-core.test.js) & [app/test/http-isolation.test.js](app/test/http-isolation.test.js) — **26/26 tests passing** (`node --test`)

## Phase 4 — Dual Isolated Web Servers, Ticketbox UI & Load Test
- [x] [app/src/server-public.js](app/src/server-public.js) (Port `3000`) — Public Customer API + Ticketbox-style UI (**zero** internal check-in routes exposed)
- [x] [app/src/server-internal.js](app/src/server-internal.js) (Port `3001`) — Internal Staff Ops & Gate QR Scanner API (`X-Staff-Key` protected, isolated)
- [x] [app/src/main.js](app/src/main.js) — Unified startup booting both isolated HTTP servers + background Outbox/Expiry loop
- [x] [app/public-web/index.html](app/public-web/index.html) — Dark Ticketbox-style customer website (Events, Seat Map, Standing GA, Real VietQR/VNPay QR checkout, My Tickets with offline real QR codes)
- [x] [app/internal-web/index.html](app/internal-web/index.html) — Isolated Staff Gate Camera QR Scanner (real camera via `jsQR`, 100% offline Ed25519 WebCrypto verification, offline queue sync, C23 conflict alerts, PU-1 failover/chaos controls)
- [x] [app/load_test.js](app/load_test.js) — Verified: `users=2000 targetSeats=100 sold=100 oversell=0 paidWithoutTicket=0 p50Ms=0.117 p95Ms=5.755`

## Phase 5 — Cloud Deployment (OCI / GCP / Homecoming) & Report Artifacts
- [x] [app/Dockerfile](app/Dockerfile), [app/nginx/nginx.conf](app/nginx/nginx.conf) & [app/docker-compose.yml](app/docker-compose.yml) (multi-arch `arm64`/`amd64`, Nginx multi-tier rate limiting + 2s micro-cache, isolated Public `:18080` & Internal `127.0.0.1:18081`)
- [x] [app/src/infrastructure/rate-limiter.js](app/src/infrastructure/rate-limiter.js) & [app/simulate_users.js](app/simulate_users.js) — App-tier Token-Bucket rate limiter (`429 + Retry-After`) & live HTTP multi-user swarm simulator
- [x] [DEPLOY.md](DEPLOY.md) — Guide for Local run, SePay VietQR real-money webhook, and OCI/GCP/Homecoming Docker deploy
- [x] Live deploy to **`homecoming` (`100.98.236.6` / LAN `192.168.1.19`)** via Docker Compose (`vtix-nginx` + `vtix-app`) with 3 isolated `nip.io` subdomains (`vtix.*`, `gate.*`, `organizer.*`) and 4 AI-generated 16:9 concert banners!
- [x] Write full report docs ([README.md](README.md), [docs/edge-cases.md](docs/edge-cases.md), [docs/business-rules.md](docs/business-rules.md), [docs/nfr.md](docs/nfr.md), [docs/use-cases.md](docs/use-cases.md), [docs/traceability.md](docs/traceability.md), [docs/architecture/style-comparison.md](docs/architecture/style-comparison.md), [docs/architecture/adrs.md](docs/architecture/adrs.md), [docs/architecture/design-patterns.md](docs/architecture/design-patterns.md))
- [x] Build report PDF (**30 pages**, within 25–30 page target): [build.sh](build.sh), [report/build_report.py](report/build_report.py), [report/report.md](report/report.md), [report/outline.md](report/outline.md) → [report/build/VTix_Report.pdf](report/build/VTix_Report.pdf)
- [x] Build English LaTeX Beamer slides (**17 slides**, official HUST Red 16:9 template): [report/slides/VTix_Slides.tex](report/slides/VTix_Slides.tex) → [report/slides/VTix_Slides.pdf](report/slides/VTix_Slides.pdf)
- [x] Full Bilingual (`EN | VI`) UI support across all 4 web portals (`public-web/index.html`, `internal-web/{index,gate,organizer}.html`) + code refinement & Organizer-event restart hydration
- [x] **3-Round Independent Subagent Academic Review (Dr. Nguyễn Hữu Đức persona):** **`APPROVED / PASS`** (0 Critical, 0 Major, 0 Minor remaining)

---

## Work Log
- **2026-12-12 01:15** — Completed Phase 0: finalized `PLAN.md`, `docs/glossary.md`, and 18 visually verified PlantUML diagrams (`diagrams/review.html`).
- **2026-12-12 01:25** — Isolated Public Customer Web (`:3000`) from Internal Staff Gate Scanner Web (`:3001`) across all architecture & sequence diagrams.
- **2026-12-12 01:36** — Completed Phases 1–3: implemented pure Domain Core, 6 Ports, SQLite WAL + Zone-Partitioned Sales PUs + 3 Payment Adapters (`VietQR/SePay`, `VNPay`, `Fake`), and 5 Application Services.
- **2026-12-12 01:41** — Completed Phase 4 + Docker setup: built Ticketbox-style Public Web (`:3000`), isolated Internal Staff Camera QR Web (`:3001`), verified **26/26 automated tests** (`124ms`) and **2,000-user load test** (`sold=100, oversell=0, paidWithoutTicket=0, p95=5.75ms`).
- **2026-12-12 01:46** — Completed Phase 5 docs & PDF build: wrote all English specification/architecture docs, built [report/build/VTix_Report.pdf](report/build/VTix_Report.pdf) (**28 pages**, 18 diagrams embedded), and started live localhost servers (`:3000` Public + `:3001` Internal).
- **2026-12-12 02:30** — Upgraded Public UI (`:3000`) to Ticketbox.vn styling + Email/Password auth hashed with **Argon2id** (`argon2`), 4 seeded sample accounts (`alice/bob/charlie/demo@gmail.com`, pass `123456`), and zero-dep **Purelymail/Gmail SMTPS (`:465`)** mailer (`app/src/infrastructure/mailer-smtp.js`). Verified real Gmail SMTP delivery (`{ ok: true, mode: 'smtps' }`).
- **2026-12-12 14:45** — Added defense-in-depth **Nginx Reverse Proxy** (`app/nginx/nginx.conf` + `docker-compose.yml`: multi-tier `limit_req` + 2s micro-cache on `/api/events` + strict Public/Internal isolation), **App-tier Token-Bucket Rate Limiter** (`rate-limiter.js`), live HTTP simulator (`simulate_users.js`), synced `UC15` & rate limits into diagrams/docs, rebuilt [report/build/VTix_Report.pdf](report/build/VTix_Report.pdf) (**28 pages**), and verified **26/26 tests passing**.
- **2026-12-12 14:58** — Split Internal (`:3001`) into **2 strict RBAC Argon2id portals**: `/gate` (`GateStaff`: `gate1@vtix.vn`, `gate2@vtix.vn` — camera QR, offline Ed25519, manual check-in; blocked `403` from Organizer/Ops) and `/organizer` (`Organizer`: `org@vtix.vn` — Create Event live to `:3000`, Vouchers, Revenue/Attendee/T+7 Report, PU Failover & Ops). Verified **26/26 tests passing**.
- **2026-12-12 17:58** — Generated 4 cinematic 16:9 event banners (`app/public-web/images/*.jpg`), polished UI copy to natural Vietnamese, configured **3 Nginx subdomain virtual hosts** (`vtix.*`, `gate.*`, `organizer.*`), and deployed live via Docker Compose on **`homecoming` (`100.98.236.6`)** — verified all 3 subdomains & RBAC isolation (`404`/`403`) end-to-end!
- **2026-12-13 23:18** — Verified live **2.000đ VietQR + SePay webhook over Tailscale Funnel HTTPS** issuing real ticket `TKT-67AD51EA33`; added persistent `ed25519.key.json`, startup `hydrateSoldTickets()`, customer order cancellation (`POST /api/orders/:id/cancel`), removed resale from public UI, synced **11 UML diagrams + glossary + docs** to match the deployed architecture 1-to-1, and rebuilt [report/build/VTix_Report.pdf](report/build/VTix_Report.pdf) (**28 pages**).
- **2026-12-14 10:17** — Completed full English LaTeX Beamer deck ([report/slides/VTix_Slides.pdf](report/slides/VTix_Slides.pdf), **17 slides**, HUST Red 16:9 template), polished English Report ([report/build/VTix_Report.pdf](report/build/VTix_Report.pdf), **30 pages**, cover Executive Summary/ToC + References + 11 remaining UC specs), added full instant **`EN | VI` bilingual mode** across all 4 web portals + English event metadata + code cleanup (`assertPort` runtime contracts, Organizer-event restart hydration, session IDOR protection), and passed **3 rounds of strict independent Subagent Review** with final verdict **`APPROVED / PASS`** (**26/26 tests passing**, **0 oversells**).
- **2026-12-14 10:42** — Built runnable **C++20 Hexagonal Core Reference Port (`app-cpp/`)** proving compile-time language portability (`I = 0.00`, 7 pure virtual Port interfaces, real OpenSSL EVP Ed25519 + HMAC-SHA256, zero infra includes in `src/services.cpp`); compiled with `-std=c++20 -O2 -Wall -Wextra -Werror` and CMake, passed 8/8 core test suites, 32-thread `std::thread` benchmark (**2,000 buyers vs 100 seats in 12.47 ms**, `oversell=0`, `p50=0.099 ms`, `p95=0.435 ms`), CLI demo, and **AddressSanitizer + UBSan (`0` leaks, `0` UB)**. Node.js (`app/`) remains the primary full-stack application.
