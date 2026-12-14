# End-to-End Traceability Matrix

Traces real-world AS-IS failures through Requirements, Architecture Decisions, UML Diagrams, Code Modules, and Automated Verification.

| Real-World Problem (AS-IS) | UC & BR / NFR | ADR | UML Diagrams | Code Module (`app/src/`) | Automated Proof |
|---|---|---|---|---|---|
| Concert site crashes in 1s under 155k concurrent users | UC06, BR-01..04, NFR-01/02 | ADR-001, ADR-002 | `02b-activity-to-be`, `15-component`, `17-deployment` | `application/waiting-room.js`, `infrastructure/queue-memory.js`, `rate-limiter.js`, `nginx/nginx.conf` | `vtix-core.test.js` (C01–C05), `load_test.js`, `simulate_users.js` |
| Overselling / race conditions on hot seats & standing GA | UC07, UC-I01, BR-05/06/11, NFR-03/04/06 | ADR-001, ADR-003 | `05..08-uc07-*`, `16-process-concurrency` | `application/sales-service.js`, `infrastructure/seat-grid-pu.js`, `repo-sqlite.js` | `vtix-core.test.js` (C08–C12), `load_test.js` (`oversell=0`) |
| Customers charged money but receive "Sold Out" email (stuck refunds) | UC08, BR-07..10, NFR-05 | ADR-004, ADR-005 | `09-uc08-payment-sequence`, `11-state-order`, `14-design-class-ports` | `application/payment-service.js`, `infrastructure/payment-adapters.js`, `mailer-smtp.js`, `event-bus.js` | `vtix-core.test.js` (C13a–C18, Real VietQR/SePay & VNPay) |
| QR screenshot fraud after transfer & credential attacks | UC09–UC10, UC15, BR-12/14/15, NFR-09 | ADR-006 | `12-state-ticket`, `03-domain-model` | `application/ticket-service.js`, `application/auth-service.js`, `infrastructure/crypto-signer.js` | `vtix-core.test.js` (C19–C20), `http-isolation.test.js` (`429`/`403`) |
| Stadium Wi-Fi outage blocks gate check-in; public traffic interferes with staff ops | UC13, BR-14/15, NFR-07/08 | ADR-006 | `10-uc13-offline-checkin-sequence`, `04-package-overview`, `15-component`, `17-deployment` | `application/checkin-service.js`, `server-internal.js`, `internal-web/gate.html`, `internal-web/organizer.html` | `vtix-core.test.js` (C23–C24), `http-isolation.test.js` |
| Mass cancellation refunds & premature organizer payout | UC12, UC14, BR-16..18, NFR-11 | ADR-004, ADR-007 | `13-state-event`, `11-state-order` | `application/ticket-service.js`, `infrastructure/event-bus.js` | `vtix-core.test.js` (C27, C28, C30) |
