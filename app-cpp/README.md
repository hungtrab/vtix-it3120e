# VTix — C++20 Hexagonal Core Reference Port (`app-cpp/`)

> **Role:** Proves in runnable, zero-warning **C++20** code that VTix's 7-Port Hexagonal Architecture (`domain.model` + `domain.ports`, `I = 0.00`) refactors cleanly across languages without altering domain rules or UML contracts. **Node.js (`app/`) remains the primary full-stack web application** (HTTP portals, bilingual UI, SQLite WAL, Argon2id, Gmail SMTPS, Nginx 3-subdomain Docker stack).

## 1-to-1 Architectural Mapping (Node.js `app/` ↔ C++20 `app-cpp/`)

| Hexagonal Layer | Node.js Main (`app/src/`) | C++20 Port (`app-cpp/`) | Compile-Time Coupling |
|---|---|---|---|
| Domain Models & State Tables | `domain/models.js` | `include/vtix/domain/models.hpp` | Pure STL (`I = 0.00`) |
| 7 Port Interfaces | `domain/ports.js` | `include/vtix/domain/ports.hpp` (`virtual ... = 0`) | Pure STL (`I = 0.00`) |
| Application Services (`UC06`–`UC14`) | `application/*.js` | `include/vtix/application/services.hpp` + `src/services.cpp` | **0 infra / 0 OpenSSL includes** |
| Zone-Partitioned Sales PUs (`PU-1`/`PU-2`) | `infrastructure/seat-grid-pu.js` | `include/vtix/infrastructure/seat_grid_pu.hpp` + `src/seat_grid_pu.cpp` | `std::mutex` + standby failover (`C12`) |
| ACID Repository (`UNIQUE`/`CHECK`/CAS) | `infrastructure/repo-sqlite.js` | `include/vtix/infrastructure/repo_memory.hpp` | Thread-safe ACID invariants |
| Ed25519 QR + HMAC-SHA256 Signer | `infrastructure/crypto-signer.js` | `include/vtix/infrastructure/crypto_signer.hpp` + `src/crypto_signer.cpp` | Real **OpenSSL EVP Ed25519** (`-lcrypto`) |
| Payment / Queue / Outbox / Mailer | `infrastructure/{payment-adapters,queue-memory,event-bus,mailer-smtp}.js` | `include/vtix/infrastructure/{payment_adapters,queue_memory,event_bus_outbox,mailer_console}.hpp` | Swappable concrete adapters |

## Quick Build & Verification (Linux / Ubuntu g++ 13 + OpenSSL)

```bash
cd app-cpp

# 1. Run full C++20 automated test suite (C01..C30 + VietQR/SePay)
make test

# 2. Run real OS multithreaded flash-sale benchmark (32 std::thread, 2,000 buyers vs 100 seats)
make bench

# 3. Run end-to-end CLI demo (Waiting Room -> Seat Hold -> VietQR -> Transfer -> Offline Ed25519 Gate)
make demo

# 4. Run AddressSanitizer + UndefinedBehaviorSanitizer (0 leaks, 0 UB)
make asan
```

CMake is also supported (`cmake -B build && cmake --build build`).
