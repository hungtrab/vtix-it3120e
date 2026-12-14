# Design Techniques, Patterns & Package Coupling Metrics (Section 4.2)

## 1. Design Patterns Applied

| Pattern | Where Applied in VTix | Benefit & Portability |
|---|---|---|
| **Hexagonal / Ports & Adapters** | `domain/ports.js` (7 interfaces: 6 core service ports + `EventBusPort`) implemented by `infrastructure/*` adapters | Zero framework or DB coupling in business logic; straightforward refactoring from Node.js to Go, Java, Rust, or Python. |
| **Repository Pattern (Persistence)** | `OrderRepositoryPort` → `SqliteOrderRepository` (local/homecoming) / `PostgresOrderRepository` (cloud) | Encapsulates ACID transactions, partial `UNIQUE` indexes, `CHECK` constraints, and Outbox writes behind clean domain methods. |
| **Strategy / Adapter Pattern (External Payment & Mail)** | `PaymentGatewayPort` (`VietQRSePayAdapter`, `VNPayAdapter`, `FakePaymentAdapter`) & `EmailServicePort` (`PurelymailGmailSmtpsMailer`) | Switch between live VietQR/SePay bank webhooks, VNPay HMAC-SHA512 IPN, and fault-injection tests via environment variables. |
| **State Machine Pattern** | `Order`, `Ticket`, `Event`, `QueueEntry` (`domain/models.js` transition tables + CAS) | Eliminates illegal transitions (e.g., paying a cancelled order, scanning a revoked/transferred ticket) and guarantees atomic `Held -> PaymentPending`. |
| **Transactional Outbox & Idempotent Consumer** | `outbox_events` + `processed_events` (`event-bus.js`) | Solves dual-write failures between ticket issuance and email/refund dispatch without 2PC distributed locks. |
| **ECB (Entity–Control–Boundary)** | Use-case analysis (`06-uc07-ecb-vopc`, `07-uc07-sequence`) | Prohibits direct UI-to-Entity access; isolates public customer edge (`vtix.*`, `:3000`) from internal `gate.*` and `organizer.*` subdomains (`:3001`). |

## 2. Logical Package Coupling Metrics (Robert C. Martin)

| Package | Ca (Afferent) | Ce (Efferent) | Instability `I = Ce/(Ca+Ce)` | Assessment |
|---|:---:|:---:|:---:|---|
| `domain.model` | 6 | 0 | **0.00** | Maximally stable core (used by 6 app packages); zero outward dependencies. |
| `domain.ports` | 13 | 0 | **0.00** | Pure interface contracts (7 ports; used by 6 app + 7 adapters); target of DIP. |
| `application.*` (6 packages) | 3 | 2 | **0.40** | Depends *only* on `domain.model` and `domain.ports`. |
| `infrastructure.*` (7 adapters) | 0 | 1 | **1.00** | Concrete swappable adapters; isolated from each other. |
| `presentation_public` (`vtix.*`) | 1 | 5 | **0.83** | Depends on `auth`, `waiting_room`, `sales`, `payment`, `ticket`; zero dependency on `checkin_app`. |
| `presentation_gate` (`gate.*`) | 1 | 2 | **0.67** | Depends *only* on `auth_app` & `checkin_app`; blocked `403` from organizer APIs. |
| `presentation_organizer` (`organizer.*`) | 1 | 3 | **0.75** | Depends on `auth_app`, `payment_app`, `ticket_app`; blocked `403` from gate scan APIs. |
| `edge_nginx` | 0 | 3 | **1.00** | Top-level reverse proxy routing `vtix.*`, `gate.*`, and `organizer.*`. |

**Cyclic Dependencies:** **0** (verified acyclic dependency DAG from presentation/infrastructure inward to `domain`).
