# VTix — High-Concurrency Event Ticketing Platform
### IT3120E System Analysis & Design — Group Project Report

**Institution:** School of Information and Communication Technology (SoICT), Hanoi University of Science and Technology (HUST)  
**Course:** IT3120E — System Analysis and Design  
**Instructor:** Dr. Nguyễn Hữu Đức  
**Team (5 Members):** Member A (Lead), Member B, Member C, Member D, Member E  
**Submission Date:** December 2026

### Executive Summary
Large concert ticket sales in Vietnam frequently fail under sudden traffic spikes: websites crash in seconds, delayed bank webhooks leave paying customers without tickets, and venue Wi-Fi outages stall gate check-in. **VTix** addresses these failures with a focused **Hybrid Architecture** combining a stateless **Virtual Waiting Room**, **Space-Based Zone-Partitioned Sales Processing Units (PUs)** for atomic seat holding, **synchronous ACID payment confirmation** with automatic late-callback refund recovery, and **three strictly isolated RBAC subdomains** (`vtix.*`, `gate.*`, `organizer.*`) including **100% offline Ed25519 QR gate verification**. The design is backed by **18 synchronized UML diagrams**, **7 Architecture Decision Records**, a **7-port Hexagonal reference implementation** with bilingual (`EN / VI`) web portals, **26 passing automated tests**, a **2,000-buyer flash-sale benchmark (`0` oversells, `0` paid-without-ticket)**, a **2,174 req/s live HTTP swarm**, and live real-money **VietQR/SePay** webhook and **Gmail SMTPS** verification.

### Report Structure

| Chapter | Scope | Key Deliverables |
|---|---|---|
| **Chapter 1** | Problem Statement | Real-world AS-IS failure evidence, 14-UC scope, Hybrid Architecture summary |
| **Chapter 2** | Business Modeling | Organizational units, AS-IS vs. TO-BE Activity diagrams, 15-entity Domain Class model |
| **Chapter 3** | Requirements Analysis | System Use Case diagram, UC07 full spec, UC08/UC13 & remaining 11 UC specs, BR-01..18, NFR-01..12, C01..31 |
| **Chapter 4** | System Analysis & Design | Style matrix, ADR-001..007, 4+1 Architectural Views, Coupling metrics, ECB/Sequence/Communication & State Machines |
| **Chapter 5** | Implementation & Deployment | 7-port Hexagonal codebase mapping, Nginx 3-subdomain Docker stack, Homecoming / OCI / GCP deployment |
| **Chapter 6** | Testing & Evaluation | 26/26 automated test suite, 2,000-user load test & 2,174 req/s HTTP swarm, Traceability Matrix, Trade-offs |
| **Chapter 7** | Conclusion & Future Work | Engineering summary and production cloud adapter roadmap |

---

## Chapter 1. Problem Statement

### 1.1 Context & Real-World AS-IS Incidents
Major concert launches in Vietnam have repeatedly exposed severe concurrency weaknesses in conventional ticketing websites. When tickets opened for the *Anh Trai Vượt Ngàn Chông Gai* (*Call Me by Fire*) concert on Ticketbox, roughly **155,000 fans** joined the queue at the same time. Three failure modes were widely reported:
1. **Immediate Availability Collapse:** The web application went down within one second of opening under thundering-herd traffic ([Lao Động, Nov 2024](https://news.laodong.vn/giai-tri/trang-ban-ve-anh-trai-vuot-ngan-chong-gai-sap-sau-1-giay-1420286.ldo)).
2. **Paid Without Ticket:** Buyers had money deducted from their bank or e-wallet accounts, yet received "Sold Out" or cancellation emails because delayed payment callbacks arrived after seat holds expired, leaving funds stuck for hours ([Lao Động, Dec 2024](https://news.laodong.vn/giai-tri/khan-gia-gap-rac-roi-bi-loi-ve-concert-anh-trai-vuot-ngan-chong-gai-1435228.ldo)).
3. **Venue Check-in Outages & QR Fraud:** Stadium Wi-Fi/4G congestion stalls online-only gate scanners, while static QR codes allow ticket screenshots to be reused after ownership transfer.

### 1.2 Functional Scope Overview
**VTix** is an independent event ticketing platform designed around these operational failures across **14 active Use Cases** (`UC01`–`UC10`, `UC12`–`UC15`) and 1 included Use Case (`UC-I01`), served over **3 strictly isolated RBAC subdomains** (`vtix.*` for Customers, `gate.*` for GateStaff, and `organizer.*` for Organizers).

### 1.3 Proposed Solution Summary
Rather than building an oversized media infrastructure, VTix focuses on **high-concurrency OLTP integrity** (~25–35 GB/year of relational data) using a **Hybrid Architecture**:
- **Virtual Waiting Room:** Stateless application tier backed by replicated Redis state to absorb 150k–250k concurrent buyers fairly with Fisher-Yates pre-queue shuffling.
- **Space-Based Zone-Partitioned Sales PUs** (`l05` p.40): In-memory atomic seat locking per zone with primary/standby mirroring, paired with **synchronous ACID database commits** (`UNIQUE` seat index + `CHECK` standing capacity) on payment confirmation.
- **Real VietQR Bank Payment (`PaymentGatewayPort`):** Live **VietQR + SePay webhook** over public HTTPS (Tailscale Funnel), backed by idempotent webhook processing, atomic CAS hold extension, customer self-cancellation (`Held`/`PaymentPending` → `Expired`), and automatic refund recovery for late callbacks.
- **3 Strictly Isolated RBAC Subdomains (`nginx/nginx.conf`):** Public Customer Site (`vtix.*`, bilingual `EN | VI`), `GateStaff` Check-in Manager (`gate.*` — camera QR + manual check-in + **100% offline Ed25519** CAP-AP verification with a persistent signing key), and `Organizer` Center (`organizer.*` — event creation, vouchers, revenue & T+7 settlement, PU controls), all protected by **Argon2id** authentication, **Gmail/Purelymail SMTPS**, and **3-tier rate limiting**.

---

## Chapter 2. Business Modeling

### 2.1 Organizational Structure
VTix operates as a two-sided ticketing platform bridging four internal/partner operational units:
- **Platform Administration (`PlatformAdmin`):** Reviews event compliance, enforces venue layout immutability (BR-17), and monitors platform fraud/conflicts.
- **Event Organizers (`Organizer`):** Configure venues, zones (Seated & Standing GA), pricing, promo codes, cancellations/reschedules, and receive T+7 settlements.
- **Venue Gate Operations (`GateStaff`):** Dedicated on-site staff operating the isolated gate check-in web app (`gate.*`, `:3001/gate.html`) bound to specific venue zones.
- **Finance & Settlement Ops:** Manages escrow custody of ticket proceeds until `T_actual + 7 days` (BR-18) and coordinates bank payouts (`BankingSystem`) and batch refund Sagas.

### 2.2 Business Processes (AS-IS vs. TO-BE Flash-Sale)

@fig diagrams/out/02a-activity-as-is.png | Figure 2.1: AS-IS Flash-Sale Process illustrating single-DB collapse and delayed-webhook "paid without ticket" failures.

@fig diagrams/out/02b-activity-to-be.png | Figure 2.2: TO-BE VTix Flash-Sale Process with fair Waiting Room, Zone-Partitioned Sales PU, CAS payment extension, and automatic refund recovery.

### 2.3 Domain Class Model (Conceptual)
Following IT3120E conceptual modeling rules, the Domain Class Diagram below omits data types, methods, and foreign keys while capturing multiplicities and composition/association semantics across all 15 core domain entities.

@fig diagrams/out/03-domain-model.png | Figure 2.3: VTix Conceptual Domain Class Diagram.

---

## Chapter 3. Requirements Analysis

### 3.1 Functional Requirements

#### 3.1.1 Functional Decomposition & System Use Case Diagram

@fig diagrams/out/01-use-case.png | Figure 3.1: VTix System Use Case Diagram (14 active UCs + UC-I01 across 3 isolated subdomains, primary actors left, secondary systems right).

#### 3.1.2 Use Case Specifications & User Stories

@include docs/use-cases.md

#### 3.1.3 Business Rules (BR-01 to BR-18)

@include docs/business-rules.md

### 3.2 Non-Functional Requirements & Edge-Case Analysis

@include docs/nfr.md

@include docs/edge-cases.md

---

## Chapter 4. System Analysis & Design

### 4.1 System Architecture (4+1 Views & ADRs)

#### 4.1.1 Architecture Style Selection & Decision Records

@include docs/architecture/style-comparison.md

@include docs/architecture/adrs.md

#### 4.1.2 Logical View (Acyclic Package Architecture)

@fig diagrams/out/04-package-overview.png | Figure 4.1: Logical View — Acyclic Package Diagram enforcing strict separation across Public Customer (`vtix.*`), Gate Scanner (`gate.*`), and Organizer Center (`organizer.*`).

#### 4.1.3 Implementation View (Component Architecture)

@fig diagrams/out/15-component-architecture.png | Figure 4.2: Implementation View — Component Diagram with provided/required interfaces, Nginx 3-subdomain routing (`vtix.*`, `gate.*`, `organizer.*`), and isolated Public (`:3000`) vs. Internal (`:3001`) tiers.

#### 4.1.4 Process View (Concurrency, Zone Partitioning & Failover)

@fig diagrams/out/16-process-concurrency.png | Figure 4.3: Process View — Space-Based Zone PU primary/standby mirroring, synchronous PG commit + Outbox, Reconciler, and offline gate sync.

#### 4.1.5 Deployment View (Cloud Production & Venue Offline Edge)

@fig diagrams/out/17-deployment-cloud-venue.png | Figure 4.4: Deployment View — Live Homecoming Docker Compose stack (`vtix.*`, `gate.*`, `organizer.*` via Nginx + Tailscale Funnel) and Oracle Cloud / GCP elastic target architecture.

**Mapping Richards & Ford Space-Based Architecture (`l05` p.40) to VTix:**

| Space-Based Building Block (`l05` p.40) | VTix Realization |
|---|---|
| Processing Unit (PU) | `SalesPU-1` (Zones A/B primary, C/D standby) & `SalesPU-2` (Zones C/D primary, A/B standby) |
| In-Memory Data Grid | Partitioned `SeatInventory` + mirrored `SeatHold` map (< 2 GB RAM) |
| Data Writer | Synchronous ACID commit (`Order + Tickets + Outbox`) on payment; write-behind for telemetry |
| Data Reader | Pre-sale zone layout loader (`loadEvent()`) |
| Messaging Grid | Virtual Waiting Room router + Transactional Outbox Event Broker |
| Deployment Manager | Scheduled pre-warm scaling (1h before sale open → 2h post-sale) |

### 4.2 Design Techniques, Patterns & Coupling Metrics

@include docs/architecture/design-patterns.md

@fig diagrams/out/14-design-class-ports.png | Figure 4.5: Portable Design Class Diagram — Hexagonal Ports & Adapters blueprint (trivially portable to Go, Java, Rust, or Python).

### 4.3 Use Case Analysis & Behavioral Design

#### 4.3.1 Deep Dive — UC07: Select & Hold Seats (Full Analysis Artifacts)

@fig diagrams/out/05-uc07-activity.png | Figure 4.6: UC07 Activity Diagram (Seated atomic lock, Standing GA counter, and conflict suggestions).

@fig diagrams/out/06-uc07-ecb-vopc.png | Figure 4.7: UC07 Analysis Class (ECB / VOPC) Diagram enforcing strict Boundary–Control–Entity separation.

@fig diagrams/out/07-uc07-sequence.png | Figure 4.8: UC07 Sequence Diagram (B–C–E with numbered messages and alt fragments).

@fig diagrams/out/08-uc07-communication.png | Figure 4.9: UC07 Communication Diagram mirroring UC07 sequence numbering.

#### 4.3.2 Critical Failure-Recovery Sequences — UC08 & UC13

@fig diagrams/out/09-uc08-payment-sequence.png | Figure 4.10: UC08 Sequence Diagram — Real VietQR/VNPay QR checkout, CAS extension, idempotent webhook, late-callback auto-refund (C13), and Reconciler (C15).

@fig diagrams/out/10-uc13-offline-checkin-sequence.png | Figure 4.11: UC13 Sequence Diagram — Isolated Internal Staff WebApp offline Ed25519 QR verification and post-reconnect duplicate conflict detection (C23).

#### 4.3.3 Entity Lifecycle State Machines

@fig diagrams/out/11-state-order.png | Figure 4.12: Order State Machine Diagram.

@fig diagrams/out/12-state-ticket.png | Figure 4.13: Ticket State Machine Diagram (unified T−24h freeze and QR version rotation).

@fig diagrams/out/13-state-event.png | Figure 4.14: Event State Machine Diagram (reschedule and T_actual + 7d settlement).

---

## Chapter 5. Implementation & Deployment

### 5.1 Source Code Organization & Architectural Mapping
To prove the design is clean, concise, and portable across programming languages, we implemented VTix using minimal dependencies (Node.js v22 built-ins `node:http`, `node:crypto`, `node:sqlite`, `node:tls`, `node:test`, plus `argon2` for OWASP-standard Argon2id password hashing). Every module maps 1-to-1 to the UML Component and Ports & Adapters diagrams:

| Layer | File (`app/src/`) | Responsibility |
|---|---|---|
| Domain Core | `domain/models.js`, `domain/ports.js` | Pure enums, state transition tables, 7 Port contracts (0 I/O dependencies) |
| Application | `application/auth-service.js`, `waiting-room.js`, `sales-service.js`, `payment-service.js`, `ticket-service.js`, `checkin-service.js` | Pure UC06–UC15 business orchestration (incl. Argon2id auth) depending *only* on Ports |
| Infrastructure | `infrastructure/seat-grid-pu.js`, `repo-sqlite.js`, `queue-memory.js`, `crypto-signer.js`, `payment-adapters.js`, `mailer-smtp.js`, `rate-limiter.js`, `event-bus.js` | Zone-partitioned PUs with failover, SQLite WAL ACID repo, persistent Ed25519/AES-256-GCM, 3 swappable payment adapters (`VietQRSePay`, `VNPay`, `Fake`), SMTPS TLS 465 mailer (Gmail/Purelymail), Token-Bucket rate limiter, Outbox bus |
| Edge & Proxy | `nginx/nginx.conf`, `server-public.js` (`:3000`), `server-internal.js` (`:3001`), `public-web/`, `internal-web/{gate,organizer}.html` | Nginx 3-subdomain RBAC routing + multi-tier rate limiting + 2s micro-cache; bilingual (`EN / VI`) Ticketbox-style Public SPA (`:3000`, **0 internal routes**); isolated Gate Camera QR (`gate.*`) and Organizer Center (`organizer.*`) |

**C++20 Portability Proof (`app-cpp/`):** To validate NFR-12 beyond diagrams, we also ported the domain models, all 7 pure virtual Port interfaces (`include/vtix/domain/ports.hpp`), application services (`src/services.cpp`, 0 infrastructure/OpenSSL includes), Zone-Partitioned PUs, and real OpenSSL EVP Ed25519 signing to **C++20** (`Makefile` + `CMakeLists.txt`, compiling cleanly with `-std=c++20 -O2 -Wall -Wextra -Werror` and AddressSanitizer/UBSan with 0 leaks), while keeping Node.js (`app/`) as the primary web stack.

### 5.2 Deployment Environments
- **Live Homecoming / Cloud Deployment (`app/Dockerfile`, `app/docker-compose.yml`, `app/nginx/nginx.conf`):** Multi-arch `node:22-alpine` + `nginx:1.27-alpine` stack deployed live on **`homecoming` (`100.98.236.6`)** with **3 isolated `nip.io` subdomains** (`vtix.*`, `gate.*`, `organizer.*`), persistent SQLite WAL + persisted `ed25519.key.json` + startup `hydrateSoldTickets()`, real **Gmail SMTPS (`:465`)**, and live **SePay VietQR webhook** verified over public HTTPS (`Tailscale Funnel`). Identical Compose config deploys to Oracle Cloud Ampere A1 (`arm64`) or GCP Singapore (`amd64`).
- **Local Functional & Concurrency Simulation:** Runs directly on a laptop via `node app/src/main.js` with persistent SQLite WAL (`app/data/vtix.db`) as an offline backup for live defense. *(We explicitly distinguish this single-process SQLite WAL simulation from multi-node PostgreSQL + Redis production deployment.)*

---

## Chapter 6. Testing & Evaluation

### 6.1 Automated Test Suite Verification (26 / 26 Passing)
Running `node --test app/test/*.test.js` executes **26 automated unit and HTTP integration tests** in **~850 ms** with **0 failures** (the majority of runtime comes from intentional ~40 ms Argon2id password hashing during auth tests), covering:
- **Waiting Room (`C01`–`C05`):** Fair pre-queue shuffle, multi-tab user deduplication, CAPTCHA enforcement, 5-minute grace expiry, user-bound single-use HMAC admission token anti-replay.
- **Seat Hold & PU Failover (`C08`–`C12`):** Millisecond seat conflict + nearest suggestions, 4-ticket combined cap, 7-minute hold expiry, Standing GA atomic counter + DB `CHECK(sold_count <= capacity)`, live `PU-1` crash promoting `PU-2` standby with zero oversell.
- **Payment Integrity (`C13`–`C18`):** CAS `Held -> PaymentPending` (+10m, max 1/user anti-DoS), customer order self-cancellation, late callback seat reclaim (`C13a`) & automatic refund when sold out (`C13b`), duplicate webhook idempotency (`C14`), dropped webhook Reconciler recovery (`C15`), double-payment auto-refund (`C16`), atomic promo counter (`C17`), Outbox idempotent dispatch (`C18`), plus real **VietQR/SePay** webhook & **VNPay HMAC-SHA512** verification.
- **Post-Purchase, Offline Gate, RBAC & Rate Limiting (`C19`–`C31`):** Transfer `qrVersion+1` invalidating old QR (`C20`), unified T−24h freeze, offline Ed25519 tampered QR rejection (`C24`), dual-gate offline duplicate scan conflict alert (`C23`), event cancel batch refund Saga (`C27`), rescheduled `T_new+7` settlement (`C28`/`C30`), Argon2id auth + `429 Too Many Requests` brute-force protection while keeping signed webhooks unthrottled, and strict subdomain/RBAC isolation (`404` on `:3000/internal/*`, `401` unauthenticated, `403` cross-role between `GateStaff` and `Organizer`).

### 6.2 Flash-Sale Load Test & HTTP Swarm Results
Two complementary stress scripts validate concurrency under both in-process and live HTTP load:
1. **In-Process Core Benchmark (`node app/load_test.js --users 2000 --seats 100`):** 2,000 concurrent virtual buyers competing for 100 numbered seats across `PU-1` and `PU-2` with full Waiting Room token verification, Payment CAS, Webhook confirmation, and Outbox dispatch.
2. **Live HTTP Swarm (`node app/simulate_users.js`):** Concurrent HTTP clients hitting the running public server (`GET /api/events`, waiting room join, seat hold, and checkout) over real sockets.

| Metric | Observed Result | Target (NFR) | Status |
|---|---:|---:|:---:|
| In-Process Virtual Buyers / Target Seats | 2,000 / 100 | 2,000 / 100 | PASS |
| Confirmed Tickets Sold | **100** | 100 | PASS |
| Seat Oversells (`oversell`) | **0** | 0 (NFR-04) | PASS |
| Paid Without Ticket (`paidWithoutTicket`) | **0** | 0 (NFR-05) | PASS |
| Hold Conflicts Gracefully Handled | 1,900 | — | PASS |
| In-Process Hold Latency p50 / p95 (Node.js) | **0.117 ms / 5.755 ms** | < 50 ms (NFR-03) | PASS |
| C++20 32-Thread Flash-Sale (`app-cpp/`, 2,000 buyers / 100 seats) | **12.5 ms total · p95 0.435 ms (0 oversell)** | < 50 ms (NFR-03/12) | PASS |
| Live HTTP Swarm Peak Throughput (`simulate_users.js`) | **2,174 req/s (0 oversell)** | > 500 req/s (NFR-01) | PASS |

### 6.3 End-to-End Traceability Matrix

@include docs/traceability.md

### 6.4 Critical Evaluation & Trade-Offs
- **Strengths:** Addresses the documented concert ticketing failure modes without over-building a petabyte-scale cluster; clean 7-port hexagonal core keeps business logic decoupled from Node.js and easy to port to Go, Java, Rust, or Python; genuine network and RBAC isolation across `vtix.*`, `gate.*`, and `organizer.*`; live end-to-end verification with real VietQR/SePay bank transfer, Gmail SMTPS delivery, and offline Ed25519 QR verification.
- **Known Trade-Offs:** Choosing CAP-AP availability at offline venue gates accepts a narrow window where two disconnected gates could admit identical screenshots simultaneously. We bound this risk with the T−24h transfer freeze, zone-bound gate assignments, and automatic cross-gate conflict alerts upon reconnect. Similarly, local/homecoming deployment runs SQLite WAL on a single node for simplicity; scaling horizontally beyond one host requires swapping in the PostgreSQL and Redis Cluster adapters behind `OrderRepositoryPort` and `QueueStorePort`.

---

## Chapter 7. Conclusion & Future Work

VTix applies system analysis and architecture trade-offs directly to documented failures in high-demand concert ticketing. Across 18 synchronized UML diagrams, 7 Architecture Decision Records, a 7-port hexagonal implementation, and 26 automated tests plus live SePay VietQR verification, the system maintains zero overselling and zero dropped paid orders while keeping operational complexity manageable for a five-student team.

Planned next steps for full multi-node production deployment include:
1. Implementing native PostgreSQL (`pg`) and Redis Cluster (`ioredis`) adapters behind `OrderRepositoryPort` and `QueueStorePort` without changing application services.
2. Enabling Cloudflare Turnstile verification in front of `UC06` queue entry.
3. Connecting automated Vietnamese bank payout APIs for `T_actual + 7d` organizer settlements (`UC14`).

### References
1. M. Richards and N. Ford, *Fundamentals of Software Architecture: An Engineering Approach*, O'Reilly Media, 2020 (Event-Driven & Space-Based Architecture, IT3120E Lecture `l05`, pp. 39–40).
2. P. Kruchten, "The 4+1 View Model of Architecture," *IEEE Software*, vol. 12, no. 6, pp. 42–50, Nov. 1995.
3. A. Dennis, B. Wixom, and D. Tegarden, *Systems Analysis and Design: An Object-Oriented Approach with UML*, 6th ed., Wiley, 2020.
4. Lao Động Newspaper, "Trang bán vé *Anh Trai Vượt Ngàn Chông Gai* sập sau 1 giây," Nov. 2024; "Khán giả gặp rắc rối bị lỗi vé concert *Anh Trai Vượt Ngàn Chông Gai*," Dec. 2024.
