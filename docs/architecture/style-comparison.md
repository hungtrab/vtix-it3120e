# Architecture Style Comparison (Weighted Decision Matrix)

Following IT3120E Lecture `l05-Architecture` (Richards & Ford), we evaluate candidate architecture styles against VTix's driving characteristics: **100× flash-sale elasticity**, **zero-oversell integrity**, **fault tolerance & offline gate availability**, and **team simplicity / cost**.

| Architecture Characteristic (Weight) | Layered Monolith | Service-Based | Pure Microservices | Event-Driven (Broker) | Pure Space-Based | **VTix Hybrid (Selected)** |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| **Flash-Sale Elasticity (30%)** | 1 | 3 | 4 | 4 | 5 | **5** |
| **Data Integrity / Zero Oversell (25%)** | 4 | 4 | 2 | 2 | 3 | **5** |
| **Fault Tolerance & Offline Ops (20%)** | 2 | 3 | 4 | 4 | 4 | **5** |
| **Simplicity & 5-Student Cost (15%)** | 5 | 4 | 1 | 3 | 2 | **4** |
| **Portability & Testability (10%)** | 4 | 4 | 2 | 3 | 2 | **5** |
| **Weighted Score (/ 5.00)** | **2.85** | **3.50** | **2.85** | **3.25** | **3.55** | **4.85** |

### Why Hybrid Wins (and Why Pure Styles Fall Short)
- **Layered Monolith (2.85):** Simple, but a single relational database collapses in 1 second when 155,000 fans hammer seat locks simultaneously (exact Ticketbox AS-IS failure).
- **Pure Microservices (2.85):** High operational overhead (distributed tracing, service mesh, saga everywhere) for a 5-person team while adding latency to seat locking.
- **Pure Space-Based (3.55):** Ideal for high-concurrency seat holding, but risky for financial accounting and unnecessary for low-traffic Organizer/Admin workflows.
- **VTix Hybrid (4.85):** Applies **Space-Based (zone-partitioned Sales PUs)** *strictly* to the hot seat-hold path, **Service-Based + PostgreSQL ACID** for orders/tickets/finance (where throughput is already bounded by finite venue capacity), and **Event-Driven Broker + Transactional Outbox** (`l05` p.39) for post-purchase notifications and cancellation refund Sagas.
