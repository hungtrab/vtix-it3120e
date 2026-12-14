#include <iostream>
#include <set>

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

int main() {
  infra::SystemClock clock;
  infra::OpenSslEd25519Signer signer;
  infra::InMemoryOrderRepository repo;
  infra::InMemoryQueueAdapter queue(clock, signer);
  infra::ZonePartitionedSeatGrid grid(clock);
  infra::OutboxEventBus bus(repo, clock);
  infra::InMemoryEmailAdapter mailer;
  infra::VietQRSePayAdapter vietqr("VCB", "1031523919", "VTIX EVENT", "vtix-sepay-dev-key");

  bus.subscribe("order.confirmed", "email_notifier", [&](const std::string& payload) {
    mailer.send_mail("alice@gmail.com", "[VTix] E-Ticket Confirmation", "Order confirmed: " + payload);
  });

  app::WaitingRoomService waiting(queue, repo, clock);
  app::SalesService sales(queue, grid, repo, signer, clock);
  app::PaymentService payment(repo, grid, vietqr, signer, bus, clock);
  app::TicketService tickets(repo, signer, vietqr, bus, clock);
  app::CheckinService checkin(repo, signer, clock);

  const int64_t now = clock.now_ms();
  domain::Event ev;
  ev.id = "EVT-REAL-QR";
  ev.title = "Acoustic Night: Hanoi Winter 2026";
  ev.venue_name = "Hanoi Opera House";
  ev.start_time_ms = now + 7LL * 24 * 3600 * 1000;
  ev.sale_open_time_ms = now - 60'000;
  ev.status = domain::EventStatus::OnSale;
  domain::Zone z_vip{"Z-VIP-A", "VIP Seating A", domain::ZoneKind::Seated, 2000, 6, 0, {}};
  for (int i = 1; i <= 6; ++i) z_vip.seats.push_back({"VA-A" + std::to_string(i), "A", i, domain::SeatStatus::Free});
  ev.zones = {z_vip};
  repo.save_event(ev);
  grid.load_event(ev);

  std::cout << "=== VTix C++20 Hexagonal Reference Demo (7 Ports, Real OpenSSL Ed25519) ===\n\n";

  // 1. UC06 Waiting Room
  waiting.enter_waiting_room(ev.id, "alice@gmail.com", "captcha-ok");
  const auto batch = waiting.admit_batch(ev.id, 1);
  std::cout << "[UC06] Admitted alice@gmail.com -> HMAC token issued (jti=" << batch[0].token_jti << ")\n";

  // 2. UC07 Atomic Seat Hold
  const auto hold = sales.hold_seats({ev.id, "Z-VIP-A", "alice@gmail.com", {"VA-A1"}, 0, batch[0].admission_token, true});
  std::cout << "[UC07] Held seat VA-A1 on " << hold.served_by_pu << " -> Order " << hold.order.id
            << " (" << hold.order.total_amount << " VND)\n";

  // 3. UC08 VietQR Checkout + SePay Webhook + Outbox
  const auto qr = payment.start_qr_payment(hold.order.id, "alice@gmail.com");
  std::cout << "[UC08] VietQR URL: " << qr.qr_image_url << "\n";
  const auto wh = payment.handle_webhook(
      {{"authorization", "Apikey vtix-sepay-dev-key"}},
      {{"content", "VCB " + qr.transfer_content}, {"transferAmount", "2000"}, {"referenceCode", "FT-CPP-001"}});
  bus.dispatch_pending_outbox();
  const auto tk1 = wh.tickets[0];
  std::cout << "[UC08] Webhook -> " << wh.outcome << " | Ticket " << tk1.id
            << " | Emails sent: " << mailer.sent_count() << "\n";
  std::cout << "       Signed Ed25519 QR: " << tk1.signed_payload.substr(0, 68) << "...\n";

  // 4. UC10 Transfer Ticket (rotates qrVersion -> 2)
  const auto trf = tickets.initiate_transfer(tk1.id, "alice@gmail.com", "bob@gmail.com");
  const auto acc = tickets.accept_transfer(trf.id, "bob@gmail.com");
  std::cout << "[UC10] Transferred to bob@gmail.com -> New Ticket " << acc.new_ticket.id
            << " (qrVersion=" << acc.new_ticket.qr_version << ", old QR revoked)\n";

  // 5. UC13 Offline OpenSSL Ed25519 Gate Check-in & C23 Duplicate Conflict Sync
  tickets.freeze_event_for_gate_ops(ev.id);
  const auto snap = checkin.export_zone_snapshot(ev.id, "Z-VIP-A");
  std::set<std::string> gate_a_seen, gate_b_seen;
  const auto v_old = checkin.verify_offline_scan(tk1.signed_payload, snap, gate_a_seen, "Z-VIP-A");
  const auto v_new_a = checkin.verify_offline_scan(acc.new_ticket.signed_payload, snap, gate_a_seen, "Z-VIP-A");
  const auto v_new_b = checkin.verify_offline_scan(acc.new_ticket.signed_payload, snap, gate_b_seen, "Z-VIP-A");
  std::cout << "[UC13] Offline Ed25519 check (old QR): " << (v_old.admit ? "ADMIT" : "REJECT") << " (" << v_old.code << ")\n";
  std::cout << "[UC13] Offline Ed25519 check (new QR, Gate A & B): " << v_new_a.code << " / " << v_new_b.code << "\n";

  checkin.sync_offline_batch("GATE-A", {{"", acc.new_ticket.id, ev.id, "Z-VIP-A", "GATE-A", now, true, false, ""}});
  const auto sync_b = checkin.sync_offline_batch("GATE-B", {{"", acc.new_ticket.id, ev.id, "Z-VIP-A", "GATE-B", now, true, false, ""}});
  std::cout << "[UC13] Reconnect sync conflict count: " << sync_b.conflict_count
            << " (" << sync_b.conflict_details[0] << ")\n";
  return 0;
}
