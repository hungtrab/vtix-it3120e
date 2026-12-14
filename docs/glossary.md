# VTix Glossary (Single Source of Truth)

> Every Actor, Entity, State, Interface (Port), and Use Case name in `diagrams/`, `docs/`, `report/`, and `app/` MUST match this glossary verbatim.

## 1. Actors

| Actor | Type | Description |
|---|---|---|
| `Guest` | Primary (Human) | Unauthenticated visitor who can browse/search events and register. |
| `Customer` | Primary (Human, inherits `Guest`) | Email/Argon2id-authenticated buyer on `vtix.*` who enters waiting rooms, holds/pays via VietQR, transfers, and presents QR tickets. |
| `Organizer` | Primary (Human) | Event creator on `organizer.*` who creates/publishes events, configures zones & vouchers, monitors revenue/T+7 settlement, and operates PU controls. |
| `GateStaff` | Primary (Human) | Venue door staff on `gate.*` operating the isolated QR camera & manual check-in web app (online or offline; blocked `403` from Organizer/Ops APIs). |
| `PlatformAdmin` | Primary (Human) | Platform operator who approves/publishes events and monitors platform integrity. |
| `PaymentGateway` | Secondary (System) | External payment rail (`VietQR/SePay` real bank transfer, `VNPay` sandbox/IPN, or `Fake` simulator). |
| `EmailService` | Secondary (System) | External SMTPS provider (Gmail / Purelymail TLS `:465`) for registration confirmation, ticket delivery, and refund notices. |
| `BankingSystem` | Secondary (System) | Banking rail used for T+7 organizer payouts and batch refunds. |
| `CaptchaService` | Secondary (System) | Bot-mitigation challenge service (Cloudflare Turnstile / CAPTCHA). |

## 2. Core Conceptual Domain Entities (15 Entities)

| Entity | Description |
|---|---|
| `User` | Argon2id-authenticated platform account (`Customer`, `Organizer`, `GateStaff`, `PlatformAdmin`). |
| `Session` | `HttpOnly` cookie session (`vtix_session` on public `vtix.*`, `vtix_internal_session` on `gate.*`/`organizer.*`). |
| `Event` | Ticketed show with schedule, venue, layout version, sale window, and lifecycle state. |
| `Zone` | Section of an event venue (`Seated` with numbered seats, or `Standing` general admission with capacity). |
| `Seat` | Individual numbered seat inside a `Seated` zone (`row`, `number`, `status`). |
| `QueueEntry` | Customer's deduplicated position in a virtual waiting room (`userId`, `rank`, `lastSeen`, `tokenJti`). |
| `SeatHold` | Short-lived exclusive reservation of seats or standing slots in a Sales PU (7 min base, +10 min max during `PaymentPending`). |
| `Order` | Customer purchase transaction grouping reserved items, promo discount, total amount, and payment state. |
| `OrderItem` | Line item linking an `Order` to a specific `Seat` or standing `Zone` slot. |
| `PaymentTransaction` | Idempotent record of a payment attempt/webhook (`orderId`, `gatewayTxnId`, `amount`, `status`). |
| `Ticket` | Issued electronic ticket containing `ticketId`, `qrVersion`, and Ed25519-signed QR payload. |
| `TicketTransfer` | Ticket ownership transfer rotating `qrVersion + 1` and revoking sender QR (48h window, auto-cancels at T−24h). |
| `PromoCode` | Discount code with atomic usage counter (`usedCount < maxUses`). |
| `CheckinRecord` | Gate scan log (`ticketId`, `gateId`, `scannedAt`, `offlineFlag`, `conflictFlag`). |
| `Settlement` | Post-event payout record for an `Organizer`, eligible at `T_actual + 7 days`. |

*(Architectural persistence record — excluded from the conceptual Domain Class Diagram: `OutboxEvent` stores transactional outbox messages alongside ACID commits for at-least-once event delivery to idempotent consumers; see ADR-004.)*

## 3. Canonical States

- **`Event`:** `Draft`, `PendingReview`, `Published`, `OnSale`, `Frozen`, `Live`, `Completed`, `Settled`, `Cancelled`
- **`QueueEntry`:** `PreQueue`, `Queued`, `Admitted`, `Consumed`, `Expired`
- **`Order`:** `Held`, `PaymentPending`, `Confirmed`, `Expired`, `RefundPending`, `Refunded`
- **`Ticket`:** `Active`, `TransferPending`, `CheckedIn`, `Revoked`, `Refunded` *(Note: `Listed` exists in `models.js` solely for deferred backend resale unit tests C21/C22 and is excluded from the active public UI lifecycle.)*

## 4. Portable Architecture Ports (Language-Agnostic Interfaces)

| Port (Interface) | Primary Adapters (Production / Cloud) | Local / Test Adapter |
|---|---|---|
| `QueueStorePort` | `RedisQueueAdapter` (Redis 7) | `InMemoryQueueAdapter` |
| `SeatGridPort` | `SalesPUClientAdapter` (Zone-partitioned HTTP/RPC PUs) | `LocalWorkerPUAdapter` |
| `OrderRepositoryPort` | `PostgresOrderRepository` (PostgreSQL 16 + UNIQUE/CHECK) | `SqliteOrderRepository` (`node:sqlite`) |
| `PaymentGatewayPort` | `VietQRSePayAdapter` (real bank QR + webhook), `VNPayAdapter` | `FakePaymentAdapter` (fault injection) |
| `TicketSignerPort` | `PersistentEd25519Signer` (RFC 8032 Ed25519 persisted to `/app/data/ed25519.key.json`) | `PersistentEd25519Signer` |
| `EmailServicePort` | `PurelymailGmailSmtpsMailer` (SMTPS TLS `:465`) | `PurelymailGmailSmtpsMailer` (local log fallback) |
| `EventBusPort` | `OutboxBrokerAdapter` (RabbitMQ / Redis Streams) | `InMemoryOutboxBus` |
