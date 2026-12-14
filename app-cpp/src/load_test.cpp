#include <algorithm>
#include <atomic>
#include <barrier>
#include <chrono>
#include <iomanip>
#include <iostream>
#include <mutex>
#include <numeric>
#include <string>
#include <thread>
#include <vector>

#include "vtix/application/services.hpp"
#include "vtix/infrastructure/clock.hpp"
#include "vtix/infrastructure/crypto_signer.hpp"
#include "vtix/infrastructure/event_bus_outbox.hpp"
#include "vtix/infrastructure/payment_adapters.hpp"
#include "vtix/infrastructure/queue_memory.hpp"
#include "vtix/infrastructure/repo_memory.hpp"
#include "vtix/infrastructure/seat_grid_pu.hpp"

using namespace vtix;

int main(int argc, char** argv) {
  int total_users = 2000;
  int total_seats = 100;
  int thread_count = 32;

  for (int i = 1; i + 1 < argc; i += 2) {
    const std::string flag = argv[i];
    if (flag == "--users") total_users = std::stoi(argv[i + 1]);
    else if (flag == "--seats") total_seats = std::stoi(argv[i + 1]);
    else if (flag == "--threads") thread_count = std::stoi(argv[i + 1]);
  }
  thread_count = std::max(1, std::min(thread_count, total_users));

  infra::SystemClock clock;
  infra::OpenSslEd25519Signer signer;
  infra::InMemoryOrderRepository repo;
  infra::InMemoryQueueAdapter queue(clock, signer);
  infra::ZonePartitionedSeatGrid grid(clock);
  infra::OutboxEventBus bus(repo, clock);
  infra::FakePaymentAdapter gw;

  app::SalesService sales(queue, grid, repo, signer, clock);
  app::PaymentService payment(repo, grid, gw, signer, bus, clock);

  // Build 2 seated zones (split across PU-1 and PU-2) totaling `total_seats`
  const int z1_seats = total_seats / 2;
  const int z2_seats = total_seats - z1_seats;
  domain::Event ev;
  ev.id = "EVT-FLASH-CPP";
  ev.title = "C++20 Multithreaded Flash-Sale Benchmark";
  ev.venue_name = "My Dinh National Stadium";
  ev.start_time_ms = clock.now_ms() + 7LL * 24 * 3600 * 1000;
  ev.sale_open_time_ms = clock.now_ms() - 60'000;
  ev.status = domain::EventStatus::OnSale;

  domain::Zone z1{"Z-PU1-A", "Zone A (PU-1)", domain::ZoneKind::Seated, 1'000'000, z1_seats, 0, {}};
  for (int i = 1; i <= z1_seats; ++i) z1.seats.push_back({"A-" + std::to_string(i), "A", i, domain::SeatStatus::Free});
  domain::Zone z2{"Z-PU2-B", "Zone B (PU-2)", domain::ZoneKind::Seated, 1'000'000, z2_seats, 0, {}};
  for (int i = 1; i <= z2_seats; ++i) z2.seats.push_back({"B-" + std::to_string(i), "B", i, domain::SeatStatus::Free});
  ev.zones = {z1, z2};
  repo.save_event(ev);
  grid.load_event(ev);

  // Pre-issue admission tokens for all buyers
  std::vector<std::string> tokens(static_cast<size_t>(total_users));
  for (int u = 0; u < total_users; ++u) {
    queue.join_queue(ev.id, "buyer-" + std::to_string(u), false);
  }
  const auto admitted = queue.admit_next_batch(ev.id, total_users);
  for (const auto& entry : admitted) {
    const int idx = std::stoi(entry.user_id.substr(6));
    tokens[static_cast<size_t>(idx)] = entry.admission_token;
  }

  std::atomic<int> hold_wins{0};
  std::atomic<int> hold_conflicts{0};
  std::atomic<int> sold{0};
  std::atomic<int> paid_without_ticket{0};

  std::mutex lat_mu;
  std::vector<double> latencies_ms;
  latencies_ms.reserve(static_cast<size_t>(total_users));

  // Release all OS worker threads simultaneously via C++20 std::barrier!
  std::barrier sync_start(thread_count);
  const auto t_start = std::chrono::steady_clock::now();

  std::vector<std::thread> workers;
  workers.reserve(static_cast<size_t>(thread_count));
  for (int t = 0; t < thread_count; ++t) {
    workers.emplace_back([&, t] {
      std::vector<double> local_lats;
      sync_start.arrive_and_wait();
      for (int u = t; u < total_users; u += thread_count) {
        const std::string uid = "buyer-" + std::to_string(u);
        const bool pick_z1 = (u % 2 == 0);
        const std::string zone_id = pick_z1 ? "Z-PU1-A" : "Z-PU2-B";
        const int seat_num = ((u / 2) % (pick_z1 ? z1_seats : z2_seats)) + 1;
        const std::string seat_id = (pick_z1 ? "A-" : "B-") + std::to_string(seat_num);

        const auto op_t0 = std::chrono::steady_clock::now();
        const auto hr = sales.hold_seats({ev.id, zone_id, uid, {seat_id}, 0, tokens[static_cast<size_t>(u)], true});
        const auto op_t1 = std::chrono::steady_clock::now();
        local_lats.push_back(std::chrono::duration<double, std::milli>(op_t1 - op_t0).count());

        if (!hr.ok) {
          hold_conflicts.fetch_add(1, std::memory_order_relaxed);
          continue;
        }
        hold_wins.fetch_add(1, std::memory_order_relaxed);

        payment.start_qr_payment(hr.order.id, uid);
        const auto wh = payment.handle_webhook(
            {}, {{"orderId", hr.order.id}, {"gatewayTxnId", "TXN-" + std::to_string(u)}, {"amount", "1000000"}});
        if (wh.outcome == "CONFIRMED_AND_ISSUED") {
          sold.fetch_add(static_cast<int>(wh.tickets.size()), std::memory_order_relaxed);
        } else if (wh.outcome != "LATE_CALLBACK_AUTO_REFUNDED") {
          paid_without_ticket.fetch_add(1, std::memory_order_relaxed);
        }
      }
      std::lock_guard<std::mutex> lk(lat_mu);
      latencies_ms.insert(latencies_ms.end(), local_lats.begin(), local_lats.end());
    });
  }
  for (auto& w : workers) w.join();
  bus.dispatch_pending_outbox();

  const auto t_end = std::chrono::steady_clock::now();
  const double elapsed_ms = std::chrono::duration<double, std::milli>(t_end - t_start).count();

  // Audit strict zero-oversell invariant directly from repository tickets
  const auto all_tickets = repo.list_event_tickets(ev.id);
  std::set<std::string> unique_seats;
  int oversell = 0;
  for (const auto& tk : all_tickets) {
    if (tk.seat_id.has_value()) {
      if (!unique_seats.insert(*tk.seat_id).second) ++oversell;
    }
  }

  std::sort(latencies_ms.begin(), latencies_ms.end());
  const auto pct = [&](double p) -> double {
    if (latencies_ms.empty()) return 0.0;
    const size_t idx = std::min(latencies_ms.size() - 1, static_cast<size_t>(p * latencies_ms.size()));
    return latencies_ms[idx];
  };

  std::cout << "=== VTix C++20 Multithreaded Flash-Sale Load Test ===\n"
            << "threads=" << thread_count << " users=" << total_users << " targetSeats=" << total_seats
            << " elapsedMs=" << std::fixed << std::setprecision(2) << elapsed_ms << "\n"
            << "holdWins=" << hold_wins.load() << " holdConflicts=" << hold_conflicts.load()
            << " sold=" << sold.load() << " oversell=" << oversell
            << " paidWithoutTicket=" << paid_without_ticket.load() << "\n"
            << "holdLatency p50=" << std::setprecision(3) << pct(0.50) << "ms"
            << " p95=" << pct(0.95) << "ms p99=" << pct(0.99) << "ms\n";

  return (oversell == 0 && paid_without_ticket.load() == 0 && sold.load() == total_seats) ? 0 : 1;
}
