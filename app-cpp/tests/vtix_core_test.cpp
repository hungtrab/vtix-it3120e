#include <cassert>
#include <functional>
#include <iostream>
#include <set>
#include <string>
#include <vector>

#include "vtix/application/services.hpp"
#include "vtix/infrastructure/clock.hpp"
#include "vtix/infrastructure/crypto_signer.hpp"
#include "vtix/infrastructure/event_bus_outbox.hpp"
#include "vtix/infrastructure/mailer_console.hpp"
#include "vtix/infrastructure/payment_adapters.hpp"
#include "vtix/infrastructure/queue_memory.hpp"
#include "vtix/infrastructure/repo_memory.hpp"
#include "vtix/infrastructure/seat_grid_pu.hpp"

using namespace vtix;

struct TestEnv {
  infra::SystemClock clock;
  infra::OpenSslEd25519Signer signer;
  infra::InMemoryOrderRepository repo;
  infra::InMemoryQueueAdapter queue{clock, signer};
  infra::ZonePartitionedSeatGrid grid{clock};
  infra::OutboxEventBus bus{repo, clock};
  infra::InMemoryEmailAdapter mailer;
  infra::FakePaymentAdapter fake_gw;
  infra::VietQRSePayAdapter vietqr_gw;

  app::WaitingRoomService waiting{queue, repo, clock};
  app::SalesService sales{queue, grid, repo, signer, clock};
  app::PaymentService payment{repo, grid, fake_gw, signer, bus, clock};
  app::TicketService tickets{repo, signer, fake_gw, bus, clock};
  app::CheckinService checkin{repo, signer, clock};

  void seed_standard_event() {
    const int64_t now = clock.now_ms();
    const int64_t day = 24LL * 3600 * 1000;
    domain::Event ev;
    ev.id = "EVT-CPP-01";
    ev.title = "Sao Dem Concert Hanoi 2026";
    ev.venue_name = "My Dinh National Stadium";
    ev.start_time_ms = now + 10 * day;
    ev.sale_open_time_ms = now - 60'000;
    ev.status = domain::EventStatus::OnSale;

    domain::Zone z_a{"Z-VIP-A", "VIP Seating A", domain::ZoneKind::Seated, 2'000'000, 12, 0, {}};
    for (int i = 1; i <= 12; ++i) z_a.seats.push_back({"VA-A" + std::to_string(i), "A", i, domain::SeatStatus::Free});

    domain::Zone z_b{"Z-GA-B", "Standing Pit B", domain::ZoneKind::Standing, 500'000, 3, 0, {}};
    ev.zones = {z_a, z_b};

    repo.save_event(ev);
    grid.load_event(ev);
    repo.save_promo({"LAST1", ev.id, 100'000, 1, 0});
  }
};

#define EXPECT_EQ(a, b)                                                                                        \
  do {                                                                                                         \
    if ((a) != (b)) {                                                                                          \
      throw std::runtime_error(std::string("Assertion failed at line ") + std::to_string(__LINE__) + ": " #a   \
                               " != " #b);                                                                     \
    }                                                                                                          \
  } while (0)

#define EXPECT_TRUE(cond)                                                                                      \
  do {                                                                                                         \
    if (!(cond)) {                                                                                             \
      throw std::runtime_error(std::string("Assertion failed at line ") + std::to_string(__LINE__) + ": " #cond); \
    }                                                                                                          \
  } while (0)

template <typename Fn>
void expect_domain_error(Fn&& fn, const std::string& expected_code) {
  try {
    fn();
  } catch (const domain::DomainError& e) {
    if (e.code() == expected_code) return;
    throw std::runtime_error("Expected DomainError(" + expected_code + "), got (" + e.code() + "): " + e.what());
  }
  throw std::runtime_error("Expected DomainError(" + expected_code + "), but no exception thrown");
}

int main() {
  struct TestCase {
    std::string name;
    std::function<void()> fn;
  };

  std::vector<TestCase> cases = {
      {"C01: Pre-queue Fisher-Yates shuffle at sale open",
       [] {
         TestEnv env;
         env.seed_standard_event();
         auto ev = *env.repo.get_event("EVT-CPP-01");
         ev.sale_open_time_ms = env.clock.now_ms() + 300'000;
         env.repo.save_event(ev);
         for (int i = 0; i < 20; ++i) {
           auto e = env.waiting.enter_waiting_room(ev.id, "user-" + std::to_string(i), "cap-ok");
           EXPECT_TRUE(e.status == domain::QueueStatus::PreQueue);
         }
         env.waiting.open_sale_and_shuffle(ev.id, 20261214ULL);
         bool changed = false;
         for (int i = 0; i < 20; ++i) {
           auto st = env.queue.get_status(ev.id, "user-" + std::to_string(i));
           EXPECT_TRUE(st.has_value() && st->status == domain::QueueStatus::Queued);
           if (st->rank != i + 1) changed = true;
         }
         EXPECT_TRUE(changed);
       }},

      {"C02 & C03: Multi-tab deduplication & CAPTCHA enforcement",
       [] {
         TestEnv env;
         env.seed_standard_event();
         expect_domain_error([&] { env.waiting.enter_waiting_room("EVT-CPP-01", "alice", ""); }, "CAPTCHA_REQUIRED");
         auto e1 = env.waiting.enter_waiting_room("EVT-CPP-01", "alice", "cap-1");
         auto e2 = env.waiting.enter_waiting_room("EVT-CPP-01", "alice", "cap-2");
         EXPECT_EQ(e1.rank, e2.rank);
       }},

      {"C04 & C05: 5-min disconnect grace window & user-bound single-use HMAC token",
       [] {
         TestEnv env;
         env.seed_standard_event();
         env.waiting.enter_waiting_room("EVT-CPP-01", "alice", "cap");
         env.waiting.enter_waiting_room("EVT-CPP-01", "bob", "cap");
         env.clock.advance_seconds(240); // 4 min: alice heartbeats, bob silent
         env.waiting.heartbeat("EVT-CPP-01", "alice");
         env.clock.advance_seconds(120); // bob now 6 min idle (>5m)
         EXPECT_EQ(env.waiting.prune_disconnected("EVT-CPP-01"), 1);

         auto admitted = env.waiting.admit_batch("EVT-CPP-01", 5);
         EXPECT_EQ(admitted.size(), 1u);
         const std::string token = admitted[0].admission_token;

         // Wrong user cannot use alice's token
         expect_domain_error(
             [&] { env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A1"}, 0, token, true}); },
             "TOKEN_OWNER_MISMATCH");

         // Alice consumes token once -> succeeds
         auto h1 = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A1"}, 0, token, true});
         EXPECT_TRUE(h1.ok);

         // Replaying same token fails (C05)
         expect_domain_error(
             [&] { env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A2"}, 0, token, true}); },
             "TOKEN_ALREADY_USED");
       }},

      {"C08, C09, C10: Seat conflict suggestions, 4-ticket cap & 7-min hold expiry",
       [] {
         TestEnv env;
         env.seed_standard_event();
         auto h1 = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A1", "VA-A2"}, 0, "", false});
         EXPECT_TRUE(h1.ok);

         // C08: Bob conflicts on VA-A2 -> zero partial lock & gets free suggestions
         auto h_conflict = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A2", "VA-A3"}, 0, "", false});
         EXPECT_TRUE(!h_conflict.ok);
         EXPECT_EQ(h_conflict.error_code, "SEAT_CONFLICT");
         EXPECT_TRUE(!h_conflict.suggested_seats.empty());

         // C09: Alice already holds 2 -> requesting 3 more exceeds 4-ticket cap
         expect_domain_error(
             [&] { env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A4", "VA-A5", "VA-A6"}, 0, "", false}); },
             "TICKET_LIMIT_EXCEEDED");

         // C10: Advance 7m + 1s -> seat VA-A1 released back to pool
         env.clock.advance_seconds(domain::Constants::BASE_HOLD_SEC + 1);
         EXPECT_EQ(env.grid.expire_holds(), 1);
         auto h_bob = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A1"}, 0, "", false});
         EXPECT_TRUE(h_bob.ok);
       }},

      {"C11 & C12: Standing GA atomic counter & live PU-1 crash failover to PU-2",
       [] {
         TestEnv env;
         env.seed_standard_event();
         auto s1 = env.sales.hold_seats({"EVT-CPP-01", "Z-GA-B", "alice", {}, 2, "", false});
         auto s2 = env.sales.hold_seats({"EVT-CPP-01", "Z-GA-B", "bob", {}, 2, "", false});
         EXPECT_TRUE(s1.ok);
         EXPECT_TRUE(!s2.ok && s2.error_code == "STANDING_SOLD_OUT");

         // C12: Kill PU-1 mid-sale (primary for Z-VIP-A) -> PU-2 standby serves with zero oversell
         auto before_crash = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A1"}, 0, "", false});
         EXPECT_EQ(before_crash.served_by_pu, "PU-1");
         env.grid.kill_pu("PU-1");

         auto dup_on_standby = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A1"}, 0, "", false});
         EXPECT_TRUE(!dup_on_standby.ok);
         EXPECT_EQ(dup_on_standby.served_by_pu, "PU-2");
         EXPECT_TRUE(dup_on_standby.failed_over);

         auto free_on_standby = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A2"}, 0, "", false});
         EXPECT_TRUE(free_on_standby.ok && free_on_standby.served_by_pu == "PU-2" && free_on_standby.failed_over);
       }},

      {"C13a/b/c, C14, C15, C16, C17, C18: Full payment reliability & Outbox idempotency",
       [] {
         TestEnv env;
         env.seed_standard_event();
         int notified = 0;
         env.bus.subscribe("order.confirmed", "email_notifier", [&](const std::string&) { ++notified; });

         // C13c + C17: Atomic promo LAST1 + max 1 PaymentPending per user
         auto h1 = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A1"}, 0, "", false});
         auto h2 = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A2"}, 0, "", false});
         auto sess1 = env.payment.start_qr_payment(h1.order.id, "alice", "LAST1");
         EXPECT_EQ(sess1.amount_vnd, 1'900'000);
         expect_domain_error([&] { env.payment.start_qr_payment(h2.order.id, "alice"); }, "CONCURRENT_PAYMENT_PENDING");

         // Second user cannot reuse exhausted promo LAST1 (C17)
         auto hb = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "bob", {"VA-A3"}, 0, "", false});
         expect_domain_error([&] { env.payment.start_qr_payment(hb.order.id, "bob", "LAST1"); }, "PROMO_INVALID");

         // C14 + C16 + C18: Confirm, duplicate webhook ignored, double-pay auto-refunded, Outbox dispatched once
         auto w1 = env.payment.handle_webhook({}, {{"orderId", h1.order.id}, {"gatewayTxnId", "TXN-1"}, {"amount", "1900000"}});
         EXPECT_EQ(w1.outcome, "CONFIRMED_AND_ISSUED");
         auto w_dup = env.payment.handle_webhook({}, {{"orderId", h1.order.id}, {"gatewayTxnId", "TXN-1"}, {"amount", "1900000"}});
         EXPECT_EQ(w_dup.outcome, "DUPLICATE_IGNORED");
         auto w_dbl = env.payment.handle_webhook({}, {{"orderId", h1.order.id}, {"gatewayTxnId", "TXN-2"}, {"amount", "1900000"}});
         EXPECT_EQ(w_dbl.outcome, "DOUBLE_PAYMENT_AUTO_REFUNDED");
         EXPECT_EQ(env.bus.dispatch_pending_outbox(), 1);
         EXPECT_EQ(env.bus.dispatch_pending_outbox(), 0);
         EXPECT_EQ(notified, 1);

         // C13b: Late webhook after hold expired & seat sold to Charlie -> automatic refund (0 paidWithoutTicket)
         env.payment.start_qr_payment(hb.order.id, "bob");
         env.clock.advance_seconds(domain::Constants::PAYMENT_EXTEND_SEC + 5);
         env.grid.expire_holds();
         env.payment.reconcile_pending_orders(); // marks Bob's order Expired
         auto hc = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "charlie", {"VA-A3"}, 0, "", false});
         env.payment.start_qr_payment(hc.order.id, "charlie");
         auto wc = env.payment.handle_webhook({}, {{"orderId", hc.order.id}, {"gatewayTxnId", "TXN-C"}, {"amount", "2000000"}});
         EXPECT_EQ(wc.outcome, "CONFIRMED_AND_ISSUED");

         auto w_late = env.payment.handle_webhook({}, {{"orderId", hb.order.id}, {"gatewayTxnId", "TXN-B-LATE"}, {"amount", "2000000"}});
         EXPECT_EQ(w_late.outcome, "LATE_CALLBACK_AUTO_REFUNDED");
         EXPECT_TRUE(env.repo.get_order(hb.order.id)->status == domain::OrderStatus::Refunded);

         // C15: Dropped webhook recovered automatically by Reconciler
         auto hd = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "dave", {"VA-A4"}, 0, "", false});
         env.payment.start_qr_payment(hd.order.id, "dave");
         env.fake_gw.record_settled_for_reconciler(hd.order.id, "TXN-RECON", 2'000'000);
         env.clock.advance_seconds(domain::Constants::PAYMENT_EXTEND_SEC + 5);
         EXPECT_EQ(env.payment.reconcile_pending_orders(), 1);
         EXPECT_TRUE(env.repo.get_order(hd.order.id)->status == domain::OrderStatus::Confirmed);
       }},

      {"C20, C23, C24, C27, C28, C30: Transfer QR rotation, Offline Ed25519, Cancel Saga & T+7 Settlement",
       [] {
         TestEnv env;
         env.seed_standard_event();
         auto h = env.sales.hold_seats({"EVT-CPP-01", "Z-VIP-A", "alice", {"VA-A1"}, 0, "", false});
         env.payment.start_qr_payment(h.order.id, "alice");
         auto w = env.payment.handle_webhook({}, {{"orderId", h.order.id}, {"gatewayTxnId", "TXN-1"}, {"amount", "2000000"}});
         const auto old_tk = w.tickets[0];

         // C20: Transfer rotates qrVersion + 1 & invalidates old screenshot QR
         auto trf = env.tickets.initiate_transfer(old_tk.id, "alice", "bob@gmail.com");
         auto acc = env.tickets.accept_transfer(trf.id, "bob");
         EXPECT_EQ(acc.new_ticket.qr_version, 2);
         auto old_scan = env.checkin.scan_online(old_tk.signed_payload, "GATE-A", "EVT-CPP-01");
         EXPECT_TRUE(!old_scan.admit && old_scan.code == "OLD_QR_VERSION");

         // C24 + C23: Offline OpenSSL Ed25519 verify rejects tampered QR & detects dual-gate offline clone on sync
         env.tickets.freeze_event_for_gate_ops("EVT-CPP-01");
         const auto snap = env.checkin.export_zone_snapshot("EVT-CPP-01", "Z-VIP-A");
         std::set<std::string> gate_a_local, gate_b_local;

         std::string tampered = acc.new_ticket.signed_payload;
         tampered.back() = (tampered.back() == 'A') ? 'B' : 'A';
         auto bad_v = env.checkin.verify_offline_scan(tampered, snap, gate_a_local, "Z-VIP-A");
         EXPECT_TRUE(!bad_v.admit && bad_v.code == "FAKE_OR_TAMPERED_QR");

         auto ok_a = env.checkin.verify_offline_scan(acc.new_ticket.signed_payload, snap, gate_a_local, "Z-VIP-A");
         auto ok_b = env.checkin.verify_offline_scan(acc.new_ticket.signed_payload, snap, gate_b_local, "Z-VIP-A");
         EXPECT_TRUE(ok_a.admit && ok_b.admit); // CAP-AP admits offline

         const auto r1 = env.checkin.sync_offline_batch(
             "GATE-A", {{"", acc.new_ticket.id, "EVT-CPP-01", "Z-VIP-A", "GATE-A", env.clock.now_ms(), true, false, ""}});
         const auto r2 = env.checkin.sync_offline_batch(
             "GATE-B", {{"", acc.new_ticket.id, "EVT-CPP-01", "Z-VIP-A", "GATE-B", env.clock.now_ms(), true, false, ""}});
         EXPECT_EQ(r1.conflict_count, 0);
         EXPECT_EQ(r2.conflict_count, 1);

         // C28 & C30: Reschedule shifts T+7 settlement eligibility
         const int64_t day = 24LL * 3600 * 1000;
         const int64_t new_start = env.clock.now_ms() + 30 * day;
         env.tickets.reschedule_event("EVT-CPP-01", new_start);
         env.clock.advance_seconds(35 * 24 * 3600); // T_new + 5d -> NOT eligible yet
         EXPECT_TRUE(!env.tickets.check_settlement_eligible("EVT-CPP-01"));
         env.clock.advance_seconds(3 * 24 * 3600);  // T_new + 8d -> eligible!
         EXPECT_TRUE(env.tickets.check_settlement_eligible("EVT-CPP-01"));

         // C27: Cancel event triggers batch refund Saga
         auto cancel = env.tickets.cancel_event_and_batch_refund("EVT-CPP-01");
         EXPECT_EQ(cancel.refunded_orders, 1);
         EXPECT_TRUE(!env.tickets.check_settlement_eligible("EVT-CPP-01"));
       }},

      {"VietQRSePayAdapter: Real VietQR URL generation & SePay Apikey webhook parsing",
       [] {
         infra::VietQRSePayAdapter gw("VCB", "1031523919", "VTIX EVENT", "secret-key");
         auto qr = gw.create_qr_payment("ORD00000001", 2000, "VTIX ORD00000001");
         EXPECT_TRUE(qr.qr_image_url.find("img.vietqr.io/image/VCB-1031523919") != std::string::npos);

         auto bad = gw.verify_webhook({{"authorization", "Apikey wrong"}}, {{"content", "VTIX ORD00000001"}});
         EXPECT_TRUE(!bad.valid);

         auto ok = gw.verify_webhook({{"authorization", "Apikey secret-key"}},
                                     {{"content", "VCB VTIX ORD00000001"}, {"transferAmount", "2000"}, {"referenceCode", "FT-1"}});
         EXPECT_TRUE(ok.valid && ok.order_id == "ORD00000001" && ok.amount_vnd == 2000);
       }},
  };

  int passed = 0;
  for (const auto& tc : cases) {
    try {
      tc.fn();
      std::cout << "[PASS] " << tc.name << "\n";
      ++passed;
    } catch (const std::exception& e) {
      std::cerr << "[FAIL] " << tc.name << " -> " << e.what() << "\n";
      return 1;
    }
  }
  std::cout << "\nAll " << passed << "/" << cases.size() << " C++20 Hexagonal Core tests PASSED (0 failures).\n";
  return 0;
}
