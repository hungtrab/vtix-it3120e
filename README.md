# VTix — High-Concurrency Event Ticketing Platform

**Course:** IT3120E — System Analysis & Design (School of ICT, Hanoi University of Science and Technology)  
**Instructor:** Dr. Nguyễn Hữu Đức  

VTix is an event ticketing platform engineered to prevent the three recurring failures seen during large concert launches in Vietnam: **1-second database collapse under flash-sale traffic**, **buyers charged without receiving tickets** after delayed bank webhooks, and **venue check-in stalls during stadium Wi-Fi outages**.

---

## Key Capabilities & Architecture

- **Hybrid Architecture (`VTix Hybrid`, scored 4.85 / 5.00):**
  - **Virtual Waiting Room (`UC06`):** Fisher-Yates randomized pre-queue, single-slot deduplication per account, 5-minute disconnect grace window, and single-use HMAC-SHA256 admission tokens.
  - **Space-Based Zone-Partitioned Sales PUs (`UC07`):** `PU-1` and `PU-2` own disjoint venue zones in memory with standby mirroring and live failover (`C12`), eliminating seat-lock contention while enforcing `owned + held + requested <= 4` (`BR-05`).
  - **Synchronous ACID Financial Commits & Real VietQR (`UC08`):** Atomic CAS `Held -> PaymentPending` (+10 min max, 1 pending order per account), live **VietQR + SePay** bank webhook integration, idempotent payment ledger (`C14`), late-callback seat reclaim or automatic refund (`C13`), 60-second `Reconciler` (`C15`), and Transactional Outbox (`ADR-004`).
  - **3 Strictly Isolated RBAC Subdomains (`nginx/nginx.conf`):**
    - `vtix.*` (`:3000`) — Bilingual (`EN | VI`) public customer portal; `/internal/*` returns `404`.
    - `gate.*` (`:3001/gate.html`) — Dedicated `GateStaff` camera QR & manual check-in app with **100% offline Ed25519** WebCrypto verification and cross-gate duplicate detection (`C23`); Organizer/Ops routes blocked `403`.
    - `organizer.*` (`:3001/organizer.html`) — Dedicated `Organizer` center for live event creation, vouchers, revenue & `T+7` settlement tracking, and PU failover controls.
  - **Defense-in-Depth Security:** Argon2id password hashing, `HttpOnly` sessions, persistent Ed25519 QR signing, Gmail/Purelymail SMTPS (`:465`), Nginx 2-second micro-caching, and 3-tier rate limiting (`5 req/min` on auth, `5 req/s` on seat holds, unthrottled signed payment webhooks).
- **Language-Portable 7-Port Hexagonal Core (`I = 0.00`):** Proven in both **Node.js v22 (`app/`, primary web application)** and a runnable **C++20 reference port (`app-cpp/`)** with real OpenSSL EVP Ed25519 and multi-threaded `std::thread` load testing.

---

## Repository Structure

| Path | Description |
|---|---|
| `docs/` | English specifications: [Glossary](docs/glossary.md), [Use Cases](docs/use-cases.md), [Business Rules](docs/business-rules.md), [NFRs](docs/nfr.md), [Edge Cases (C01–C31)](docs/edge-cases.md), [Traceability Matrix](docs/traceability.md), and [Architecture / ADRs](docs/architecture/adrs.md) |
| `diagrams/` | 18 synchronized PlantUML 4+1 & UML behavioral diagrams (`*.puml` + rendered `out/*.png` + `review.html`) |
| `report/` | 30-page basic LaTeX academic report ([VTix_Report.tex](report/VTix_Report.tex) → [VTix_Report.pdf](report/build/VTix_Report.pdf)) & 17-slide HUST Beamer deck ([VTix_Slides.pdf](report/slides/VTix_Slides.pdf)) |
| `app/` | Primary full-stack **Node.js v22** application (7-port hexagonal core, SQLite WAL, Argon2id, bilingual `EN \| VI` UIs, Nginx + Docker Compose, 26 automated tests, load tests) |
| `app-cpp/` | **C++20** hexagonal core reference port (7 pure virtual Port interfaces, OpenSSL EVP Ed25519, 32-thread benchmark, ASan/UBSan clean; `Makefile` + `CMakeLists.txt`) |
| `PLAN.md`, `PROGRESS.md`, `DEPLOY.md` | Project plan, milestone checklist/work log, and local / SePay / cloud deployment guide |

---

## Quick Start

### 1. Node.js Main Application (`app/`)

```bash
# Install the single runtime dependency (argon2)
cd app && npm ci && cd ..

# Run all 26 automated unit & HTTP integration tests
node --test app/test/*.test.js

# Run the 2,000-buyer flash-sale load test (100 seats across PU-1 & PU-2)
node app/load_test.js --users 2000 --seats 100

# Start both isolated HTTP servers locally (:3000 Public Customer, :3001 Internal Gate/Organizer)
node app/src/main.js
```

### 2. C++20 Hexagonal Core Reference Port (`app-cpp/`)

Requires `g++` (C++20) and OpenSSL development headers (`libssl-dev`).

```bash
# Compile with -std=c++20 -O2 -Wall -Wextra -Werror and run unit tests, 32-thread benchmark, and CLI demo
make -C app-cpp test bench demo

# Run AddressSanitizer + UndefinedBehaviorSanitizer (0 leaks, 0 UB)
make -C app-cpp asan
```

### 3. Docker Compose Production Stack (3 Subdomains + Nginx)

```bash
cp app/.env.example app/.env   # Fill in SMTP & optional SePay/VietQR credentials
cd app && docker compose up -d --build
```

### 4. Rebuild UML Diagrams & Report PDF

```bash
./build.sh
```

---

## Verification Highlights

| Check | Command | Observed Result |
|---|---|---|
| Node.js Automated Suite | `node --test app/test/*.test.js` | **26 / 26 PASS** (`~0.9 s` incl. Argon2id) |
| Node.js Flash-Sale Load Test | `node app/load_test.js --users 2000 --seats 100` | `sold=100`, **`oversell=0`**, **`paidWithoutTicket=0`**, `p50=0.117 ms`, `p95=5.755 ms` |
| Live HTTP Swarm | `node app/simulate_users.js` | **2,174 req/s** (`0` oversell, `429` rate limit verified) |
| C++20 32-Thread Benchmark | `make -C app-cpp bench` | **12.47 ms total** (2,000 buyers / 100 seats), `p50=0.099 ms`, `p95=0.435 ms`, **`oversell=0`** |
| C++20 Memory & UB Safety | `make -C app-cpp asan` | **8 / 8 PASS** + 16-thread load test (**0 leaks, 0 UB**) |
| Live Real Bank Transfer (VietQR + SePay) | Tailscale Funnel HTTPS webhook | Real bank transfer via VietQR → automatic ticket issuance & Gmail SMTPS delivery |

---

## Team (5 Members)

- **Tran Quang Hung (20235502):** `UC06`, `UC07` (full analysis suite), `UC-I01`, Glossary, Architecture Style Matrix, `ADR-001`–`003`, Component & Process views, Sales PU core & report integration.
- **Dinh Quoc Bao (20235478):** `UC04`, `UC05`, `UC09`, `UC15`, Business Modeling (Org structure, AS-IS/TO-BE, Domain Model), NFRs, `ADR-007` (storage & sizing), public customer web UI.
- **Chu Anh Duc (20230081):** `UC08` (payment recovery sequence), `UC10`, `Order` state machine, `ADR-004`/`005`, payment adapters & `Reconciler`.
- **Vu Thuong Tin (20230091):** `UC01`–`UC03`, `Event` state machine, Deployment view, Design Patterns & Coupling Metrics, Organizer center & Docker/Nginx ops.
- **Nguyen Dinh Truong (20235566):** `UC12`–`UC14`, `Ticket` state machine, `ADR-006` (offline Ed25519 gate), isolated Gate scanner UI & LaTeX Beamer slides.
