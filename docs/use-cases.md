# VTix Use Case Specifications & User Stories

## 1. Use Case Catalog (14 Active Use Cases + 1 Included UC)

| ID | Package / Subdomain | Use Case | Primary Actor | Secondary Actors | Priority |
|---|---|---|---|---|---|
| **UC01** | Organizer (`organizer.*`) | Create & publish event (zones, seat map, standing GA, prices) | Organizer | — | High |
| **UC02** | Organizer (`organizer.*`) | Review & approve event | PlatformAdmin | — | High |
| **UC03** | Organizer (`organizer.*`) | Manage promo codes & sponsor holds | Organizer | — | Medium |
| **UC04** | Discovery (`vtix.*`) | Browse, search & filter events by category | Guest | — | High |
| **UC05** | Discovery (`vtix.*`) | View event details & live availability | Guest | — | High |
| **UC06** | Sales Core (`vtix.*`) | Enter virtual waiting room (pre-queue shuffle, dedup, token) | Customer | CaptchaService | Critical |
| **UC07** | Sales Core (`vtix.*`) | **Select & hold seats** *(full specification below)* | Customer | — | Critical |
| **UC08** | Sales Core (`vtix.*`) | **Pay via VietQR / Cancel pending order** *(SePay real webhook & recovery)* | Customer | PaymentGateway, EmailService | Critical |
| **UC09** | Tickets (`vtix.*`) | View & present Ed25519 QR ticket | Customer | — | High |
| **UC10** | Tickets (`vtix.*`) | Transfer ticket (rotates QR version + 1, T−24h cutoff) | Customer | EmailService | High |
| **UC12** | Organizer (`organizer.*`) | Cancel / reschedule event & batch refund Saga | Organizer | PaymentGateway, EmailService | High |
| **UC13** | Gate (`gate.*`) | **Scan QR / Manual check-in** *(Isolated `gate.*`, online & offline Ed25519)* | GateStaff | — | Critical |
| **UC14** | Organizer (`organizer.*`) | Revenue report, attendee list & T+7 settlement | Organizer | BankingSystem | Medium |
| **UC15** | Identity (All) | Register & login (Email + Argon2id + RBAC `Customer`/`GateStaff`/`Organizer`) | Guest | EmailService | High |
| **UC-I01** | Identity (`vtix.*`) | Verify purchase eligibility (`<<include>>` from UC07/UC08) | — | — | Critical |

*(Note: Official resale `UC11` was intentionally scoped out of the public UI to keep the ticket lifecycle focused on primary sales and safe peer-to-peer transfer `UC10`.)*

---

## 2. Full Specification — UC07: Select & Hold Seats (Core)

- **Primary Actor:** `Customer` | **Secondary Actors:** None | **Includes:** `UC-I01`
- **Preconditions:** Customer is authenticated; Event status is `OnSale`; Customer holds a valid signed admission token from `UC06` (when waiting room is active).
- **Postconditions (Success):** Selected seats (or standing capacity slots) are atomically locked in the owning `SalesPU` and mirrored to the standby PU; a `SeatHold` (TTL = 7 min) and an `Order` in state `Held` are created; admission token `jti` is marked consumed.
- **Main Success Scenario:**
  1. Customer opens the event seat map (`SeatMapScreen`).
  2. System fetches real-time zone availability from the owning Zone PUs (`PU-1` / `PU-2`).
  3. Customer selects a `Seated` zone and up to 4 available seats (or selects a `Standing` zone and quantity `1..4`) and clicks **Hold Seats**.
  4. `HoldSeatsController` invokes `UC-I01` (`EligibilityController`) to verify the signed admission token, one-time `jti`, and 4-ticket account cap (`owned + held + requested <= 4`, BR-05).
  5. `HoldSeatsController` routes the request to the owning Zone PU (`SeatGridPort`) to atomically lock the selected seats.
  6. Owning PU locks the seats, mirrors the `SeatHold` to the standby PU, and returns hold confirmation.
  7. System persists an `Order` in state `Held` with a 7-minute hold timer and displays the checkout countdown to Customer (proceeding to `UC08`).
- **Alternative Flows:**
  - **A1 (Standing GA Zone — C11):** At step 5, if `Zone.kind == Standing`, the PU atomically decrements `capacity - soldCount - heldCount` instead of locking numbered seats.
  - **A2 (Hold Timeout — C10):** If Customer does not initiate payment within 7 minutes, the background expiry sweep transitions `Order` from `Held` to `Expired` and releases the seats back to the PU.
- **Exception Flows:**
  - **E1 (Seat Conflict — C08):** Another customer locked one of the chosen seats milliseconds earlier. The PU rejects the hold atomically, computes nearest free seats in the same zone, and `SeatMapScreen` displays suggestions without partial locking.
  - **E2 (Invalid/Replayed Token or Limit Exceeded — C05, C09):** `UC-I01` rejects the request with a clear reason (`TOKEN_ALREADY_USED`, `TOKEN_OWNER_MISMATCH`, or `TICKET_LIMIT_EXCEEDED`).
  - **E3 (Primary PU Crash — C12):** The router detects primary PU failure and transparently routes to the promoted standby PU holding the mirrored state.

---

## 3. Concise Specifications — UC08 (Real QR Payment) & UC13 (Offline Gate Check-in)

### UC08: Pay for Order (Real VietQR & Webhook Recovery)
- **Primary Actor:** `Customer` | **Secondary Actors:** `PaymentGateway`, `EmailService` | **Includes:** `UC-I01`
- **Main Flow:** Customer clicks **Pay** (optionally entering a promo code, BR-10). `PaymentController` performs an atomic CAS `Held -> PaymentPending` (extending hold by +10 min, enforcing max 1 active `PaymentPending` order per user, BR-07) and calls `PaymentGatewayPort.createQrPayment()` to generate a real **VietQR** transfer QR code (or VNPay URL). Customer scans the QR on a Vietnamese banking app and transfers real funds. When the asynchronous SePay webhook arrives, `PaymentController` verifies the API key, records `(orderId, gatewayTxnId)` idempotently (C14), synchronously commits `Order = Confirmed` + persistent-key Ed25519-signed `Ticket`s + `OutboxEvent` (protected by DB `UNIQUE` seat / `CHECK` standing constraints), and delivers tickets to "My Tickets" and email. Customer may also self-cancel a `Held` or `PaymentPending` order (`POST /api/orders/:id/cancel`) to immediately release seats back to the PU.
- **Key Exceptions:**
  - **E1 (Duplicate Callback — C14):** Ignored idempotently with `200 OK`.
  - **E2 (Late Callback After Expiry — C13):** If seats are still free, VTix reclaims them and issues tickets; if already sold to another buyer, VTix transitions to `RefundPending -> Refunded` and triggers an automatic refund.
  - **E3 (Lost Webhook — C15):** Background `Reconciler` queries the gateway for stale `PaymentPending` orders and reconciles them via the same idempotent path.

### UC13: Scan Ticket at Gate (Isolated `gate.*` Subdomain)
- **Primary Actor:** `GateStaff` | **Secondary Actors:** None
- **Main Flow:** After the T−24h freeze (BR-14), `GateStaff` signs in with Argon2id credentials on the **isolated gate subdomain (`gate.*`, port `:3001/gate.html`)** and downloads the AES-256-GCM encrypted zone snapshot plus the persistent Ed25519 public key. At the venue door, `GateStaff` scans customer QR tickets via device camera (or looks up `ticketId` for manual check-in if a screen is cracked). Online mode verifies the signature and live database status; **Offline mode** verifies the Ed25519 signature locally via WebCrypto and checks the frozen snapshot and local scanned set with zero network calls. On reconnect, `syncOfflineBatch()` uploads offline check-ins and raises a cross-gate duplicate conflict alert (`C23`) for venue security.

---

## 4. Summary Specifications for Remaining Active Use Cases

| ID | Preconditions | Main Flow Summary | Postconditions |
|---|---|---|---|
| **UC01** | `Organizer` authenticated on `organizer.*`. | Organizer enters event metadata, venue, schedule, and Seated/Standing zones (`POST /internal/org/events`); system validates schema and saves `Event` (`Draft`/`OnSale`), loading zone inventory into Sales PUs. | Event is created and live on `vtix.*` once published; layout edits on sold zones are blocked (BR-17). |
| **UC02** | `PlatformAdmin` authenticated; event in `PendingReview`. | Admin inspects event pricing, venue capacity, and organizer compliance, then approves (`Published`) or rejects with reason. | Approved event transitions to `Published` and enters scheduled sale calendar. |
| **UC03** | `Organizer` owns target event. | Organizer creates promo code (`code`, `discountVnd`, `maxUses`) via `POST /internal/org/promos` or reserves sponsor seats. | Promo code is active for atomic consumption in `UC08` (BR-10). |
| **UC04** | None (`Guest` or `Customer`). | Visitor browses `vtix.*`, filters by category or keyword; Nginx serves 2-second micro-cached `GET /api/events` responses. | Matching events and starting prices are displayed. |
| **UC05** | Target event is `Published` or `OnSale`. | Visitor opens event page; system returns schedule, zone pricing, and real-time seat/standing counts from `SeatGridPort`. | Live availability rendered without locking inventory. |
| **UC06** | `Customer` authenticated; event waiting room active. | Customer solves CAPTCHA (`CaptchaService`) and joins queue (`BR-02` deduplicated); pre-queue entries are Fisher-Yates shuffled at open (`BR-01`) and admitted in batches with 10-minute single-use HMAC tokens (`BR-04`). | Customer holds a valid signed admission token for `UC07`. |
| **UC09** | `Customer` owns ≥ 1 `Active` ticket. | Customer opens "My Tickets"; system returns ticket records and renders scalable SVG QR codes containing the Ed25519-signed payload dynamically in the browser. | QR code ready for venue presentation; zero static QR files stored. |
| **UC10** | `Customer` owns `Active` ticket and `now < T−24h`. | Sender enters recipient email; system checks T−24h freeze (`BR-14`), revokes old ticket, issues a new Ed25519-signed ticket with `qrVersion + 1` (`BR-12`), and emails the recipient. | Recipient owns new QR; sender's old screenshot is permanently invalid. |
| **UC12** | `Organizer` owns event; event not `Settled`. | Organizer cancels or reschedules event. Cancellation invokes a batch Saga revoking active/pending tickets and queuing refunds (`BR-16`); reschedule keeps tickets valid and shifts settlement to `T_new + 7d` (`BR-18`). | All affected orders refunded or notified via `OutboxEvent`. |
| **UC14** | `Organizer` authenticated on `organizer.*`. | Organizer views real-time revenue, sold/checked-in counts, attendee CSV list, and settlement eligibility (`T_actual + 7d`, BR-18). | Financial report displayed; settlement unlocked only after `T_actual + 7d`. |
| **UC15** | `Guest` submits email, password, and name. | System enforces auth rate limit (`5 req/min`), hashes password with Argon2id, creates account/session (`HttpOnly` cookie), and sends welcome email via SMTPS (`EmailService`). | Authenticated session bound to role (`Customer`, `GateStaff`, or `Organizer`). |
| **UC-I01** | Invoked by `UC07` or `UC08`. | Verifies admission token HMAC signature, `(userId, eventId)` binding, one-time `jti`, and per-account 4-ticket cap (`owned + held + requested <= 4`, BR-05). | Eligibility confirmed or rejected with explicit error code. |

---

## 5. Key User Stories (Agile Traceability)

- **US-01 (UC06):** *As a Customer*, I want a fair randomized pre-queue so bots and fast refreshers cannot take all tickets in the first second.
- **US-02 (UC07):** *As a Customer*, I want atomic seat selection with nearby suggestions on conflict so I never pay for a seat someone else already locked.
- **US-03 (UC08):** *As a Customer*, I want to pay via VietQR and never lose money if a bank webhook arrives late.
- **US-04 (UC09/UC10):** *As a Customer*, I want to transfer my ticket to a friend so that my previous QR screenshot is immediately invalidated.
- **US-05 (UC15):** *As a Platform Operator*, I want role-isolated subdomains (`vtix.*`, `gate.*`, `organizer.*`) with Argon2id login so customer traffic cannot reach staff or organizer APIs.
- **US-06 (UC13):** *As a GateStaff member*, I want a dedicated internal camera scanner that keeps working when stadium Wi-Fi fails and flags duplicate scans upon reconnect.
- **US-07 (UC12/UC14):** *As an Organizer*, I want live event creation, voucher control, automated cancellation refunds, and transparent T+7 settlement tracking.
