#pragma once

#include <mutex>
#include <set>
#include <unordered_map>
#include <unordered_set>

#include "vtix/domain/ports.hpp"

namespace vtix::infra {

/**
 * Thread-safe ACID-guarded OrderRepositoryPort adapter.
 * Enforces the exact relational invariants of PostgreSQL / SQLite WAL:
 *  - Partial UNIQUE(event_id, seat_id) for Active/CheckedIn/TransferPending seated tickets (BR-11)
 *  - CHECK(sold_count <= capacity) for Standing GA zones (C11)
 *  - UNIQUE(order_id, gateway_txn_id) idempotent payment ledger (C14)
 *  - Atomic promo counter used_count < max_uses (C17)
 *  - Transactional Outbox + processed_events deduplication (ADR-004, C18)
 */
class InMemoryOrderRepository final : public domain::OrderRepositoryPort {
 public:
  void save_event(const domain::Event& event) override {
    std::lock_guard<std::mutex> lock(mu_);
    events_[event.id] = event;
    for (const auto& z : event.zones) {
      zone_cap_[z.id] = {z.kind, z.capacity, z.sold_count};
    }
  }

  std::optional<domain::Event> get_event(const std::string& event_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = events_.find(event_id);
    if (it == events_.end()) return std::nullopt;
    return it->second;
  }

  std::vector<domain::Event> list_events() const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::Event> out;
    for (const auto& [id, ev] : events_) out.push_back(ev);
    return out;
  }

  void update_event_status(const std::string& event_id, domain::EventStatus status) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = events_.find(event_id);
    if (it != events_.end()) it->second.status = status;
  }

  void reschedule_event(const std::string& event_id, int64_t new_start_ms) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = events_.find(event_id);
    if (it != events_.end()) it->second.start_time_ms = new_start_ms;
  }

  void save_promo(const domain::PromoCode& promo) override {
    std::lock_guard<std::mutex> lock(mu_);
    promos_[promo.code + ":" + promo.event_id] = promo;
  }

  // C17 / BR-10: Atomic single-step check-and-increment
  domain::PromoConsumeResult try_consume_promo(const std::string& code, const std::string& event_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = promos_.find(code + ":" + event_id);
    if (it == promos_.end() || it->second.used_count >= it->second.max_uses) {
      return {false, 0};
    }
    ++it->second.used_count;
    return {true, it->second.discount_value};
  }

  int count_user_active_tickets(const std::string& event_id, const std::string& user_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    int count = 0;
    for (const auto& [id, tk] : tickets_) {
      if (tk.event_id == event_id && tk.owner_id == user_id &&
          (tk.status == domain::TicketStatus::Active || tk.status == domain::TicketStatus::CheckedIn ||
           tk.status == domain::TicketStatus::TransferPending)) {
        ++count;
      }
    }
    return count;
  }

  void create_held_order(const domain::Order& order) override {
    std::lock_guard<std::mutex> lock(mu_);
    orders_[order.id] = order;
  }

  std::optional<domain::Order> get_order(const std::string& order_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = orders_.find(order_id);
    if (it == orders_.end()) return std::nullopt;
    return it->second;
  }

  std::vector<domain::Order> list_event_orders(const std::string& event_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::Order> out;
    for (const auto& [id, o] : orders_) {
      if (o.event_id == event_id) out.push_back(o);
    }
    return out;
  }

  // BR-07 / C13c: Max 1 active PaymentPending order per user
  bool has_active_payment_pending(const std::string& user_id, const std::string& exclude_order_id,
                                  int64_t now_ms) const override {
    std::lock_guard<std::mutex> lock(mu_);
    for (const auto& [id, o] : orders_) {
      if (o.user_id == user_id && o.id != exclude_order_id &&
          o.status == domain::OrderStatus::PaymentPending && o.payment_expires_at_ms > now_ms) {
        return true;
      }
    }
    return false;
  }

  bool cas_order_transition(const std::string& order_id, domain::OrderStatus expected_from,
                            domain::OrderStatus next_to, int64_t updated_at_ms,
                            std::optional<int64_t> payment_expires_at_ms = std::nullopt,
                            std::optional<int64_t> discount_amount = std::nullopt,
                            std::optional<int64_t> total_amount = std::nullopt,
                            std::optional<std::string> promo_code = std::nullopt) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = orders_.find(order_id);
    if (it == orders_.end() || it->second.status != expected_from) return false;
    if (!domain::can_transition_order(expected_from, next_to)) return false;

    it->second.status = next_to;
    it->second.updated_at_ms = updated_at_ms;
    if (payment_expires_at_ms.has_value()) it->second.payment_expires_at_ms = *payment_expires_at_ms;
    if (discount_amount.has_value()) it->second.discount_amount = *discount_amount;
    if (total_amount.has_value()) it->second.total_amount = *total_amount;
    if (promo_code.has_value()) it->second.promo_code = *promo_code;
    return true;
  }

  // BR-09 / C14: UNIQUE(order_id, gateway_txn_id)
  bool insert_payment_txn_idempotent(const domain::PaymentTransaction& txn) override {
    std::lock_guard<std::mutex> lock(mu_);
    const std::string key = txn.order_id + ":" + txn.gateway_txn_id;
    if (payment_txns_.count(key) > 0) return false;
    payment_txns_[key] = txn;
    return true;
  }

  // ADR-003 + ADR-004: Synchronous ACID commit of Order=Confirmed + Tickets + Outbox
  domain::CommitPaidResult sync_commit_paid_and_tickets(const std::string& order_id,
                                                        const std::vector<domain::Ticket>& tickets,
                                                        const domain::OutboxEvent& outbox,
                                                        int64_t now_ms) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto oit = orders_.find(order_id);
    if (oit == orders_.end()) return {false, "ORDER_NOT_FOUND"};
    if (oit->second.status != domain::OrderStatus::PaymentPending &&
        oit->second.status != domain::OrderStatus::Expired) {
      return {false, "INVALID_ORDER_STATE"};
    }

    // 1. Validate DB partial UNIQUE(event_id, seat_id) & CHECK(sold_count <= capacity) atomically
    std::unordered_map<std::string, int> standing_inc;
    for (const auto& tk : tickets) {
      if (tk.seat_id.has_value()) {
        const std::string seat_key = tk.event_id + ":" + *tk.seat_id;
        if (active_seats_.count(seat_key) > 0) {
          return {false, "SEAT_ALREADY_SOLD"};
        }
      } else {
        ++standing_inc[tk.zone_id];
      }
    }
    for (const auto& [zid, inc] : standing_inc) {
      auto zit = zone_cap_.find(zid);
      if (zit == zone_cap_.end() || zit->second.sold + inc > zit->second.capacity) {
        return {false, "STANDING_CAPACITY_EXCEEDED"};
      }
    }

    // 2. Commit all mutations in one atomic critical section (all-or-nothing)
    oit->second.status = domain::OrderStatus::Confirmed;
    oit->second.updated_at_ms = now_ms;
    for (const auto& tk : tickets) {
      tickets_[tk.id] = tk;
      if (tk.seat_id.has_value()) {
        active_seats_.insert(tk.event_id + ":" + *tk.seat_id);
      }
    }
    for (const auto& [zid, inc] : standing_inc) {
      zone_cap_[zid].sold += inc;
    }
    outbox_.push_back(outbox);
    return {true, ""};
  }

  std::vector<domain::Order> find_stale_payment_pending(int64_t now_ms) const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::Order> out;
    for (const auto& [id, o] : orders_) {
      if (o.status == domain::OrderStatus::PaymentPending && o.payment_expires_at_ms <= now_ms) {
        out.push_back(o);
      }
    }
    return out;
  }

  std::optional<domain::Ticket> get_ticket(const std::string& ticket_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = tickets_.find(ticket_id);
    if (it == tickets_.end()) return std::nullopt;
    return it->second;
  }

  std::vector<domain::Ticket> list_event_tickets(const std::string& event_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::Ticket> out;
    for (const auto& [id, tk] : tickets_) {
      if (tk.event_id == event_id) out.push_back(tk);
    }
    return out;
  }

  std::vector<domain::Ticket> list_user_tickets(const std::string& user_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::Ticket> out;
    for (const auto& [id, tk] : tickets_) {
      if (tk.owner_id == user_id) out.push_back(tk);
    }
    return out;
  }

  void update_ticket_status(const std::string& ticket_id, domain::TicketStatus status) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = tickets_.find(ticket_id);
    if (it == tickets_.end()) return;
    it->second.status = status;
    if ((status == domain::TicketStatus::Revoked || status == domain::TicketStatus::Refunded) &&
        it->second.seat_id.has_value()) {
      active_seats_.erase(it->second.event_id + ":" + *it->second.seat_id);
    }
  }

  void replace_ticket_on_transfer(const std::string& old_ticket_id, const domain::Ticket& new_ticket) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = tickets_.find(old_ticket_id);
    if (it != tickets_.end()) {
      it->second.status = domain::TicketStatus::Revoked;
    }
    tickets_[new_ticket.id] = new_ticket;
    if (new_ticket.seat_id.has_value()) {
      active_seats_.insert(new_ticket.event_id + ":" + *new_ticket.seat_id);
    }
  }

  void create_transfer(const domain::TicketTransfer& trf) override {
    std::lock_guard<std::mutex> lock(mu_);
    transfers_[trf.id] = trf;
  }

  std::optional<domain::TicketTransfer> get_transfer(const std::string& transfer_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = transfers_.find(transfer_id);
    if (it == transfers_.end()) return std::nullopt;
    return it->second;
  }

  void update_transfer_status(const std::string& transfer_id, const std::string& status) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = transfers_.find(transfer_id);
    if (it != transfers_.end()) it->second.status = status;
  }

  int cancel_pending_transfers_for_event(const std::string& event_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    int cancelled = 0;
    for (auto& [id, trf] : transfers_) {
      if (trf.event_id == event_id && trf.status == "Pending") {
        trf.status = "Cancelled";
        auto tkit = tickets_.find(trf.ticket_id);
        if (tkit != tickets_.end() && tkit->second.status == domain::TicketStatus::TransferPending) {
          tkit->second.status = domain::TicketStatus::Active;
        }
        ++cancelled;
      }
    }
    return cancelled;
  }

  domain::CheckinUpsertResult upsert_checkin_record(const domain::CheckinRecord& rec) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto first_it = first_checkin_by_ticket_.find(rec.ticket_id);
    if (first_it == first_checkin_by_ticket_.end()) {
      first_checkin_by_ticket_[rec.ticket_id] = rec;
      auto tkit = tickets_.find(rec.ticket_id);
      if (tkit != tickets_.end()) tkit->second.status = domain::TicketStatus::CheckedIn;
      checkins_.push_back(rec);
      return {true, false, rec.gate_id, ""};
    }

    auto dup = rec;
    dup.conflict_flag = true;
    dup.conflict_detail = "Duplicate scan on " + rec.gate_id + " (first admitted at " + first_it->second.gate_id + ")";
    checkins_.push_back(dup);
    return {false, true, first_it->second.gate_id, dup.conflict_detail};
  }

  std::vector<domain::CheckinRecord> list_checkin_conflicts(const std::string& event_id) const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::CheckinRecord> out;
    for (const auto& c : checkins_) {
      if (c.conflict_flag && (event_id.empty() || c.event_id == event_id)) out.push_back(c);
    }
    return out;
  }

  void enqueue_outbox(const domain::OutboxEvent& evt) override {
    std::lock_guard<std::mutex> lock(mu_);
    outbox_.push_back(evt);
  }

  std::vector<domain::OutboxEvent> fetch_pending_outbox() const override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::OutboxEvent> out;
    for (const auto& e : outbox_) {
      if (!e.dispatched) out.push_back(e);
    }
    return out;
  }

  void mark_outbox_dispatched(const std::string& outbox_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    for (auto& e : outbox_) {
      if (e.id == outbox_id) e.dispatched = true;
    }
  }

  bool mark_event_processed_idempotent(const std::string& consumer, const std::string& event_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    const std::string key = consumer + ":" + event_id;
    if (processed_events_.count(key) > 0) return false;
    processed_events_.insert(key);
    return true;
  }

 private:
  struct ZoneCap {
    domain::ZoneKind kind = domain::ZoneKind::Seated;
    int capacity = 0;
    int sold = 0;
  };

  mutable std::mutex mu_;
  std::unordered_map<std::string, domain::Event> events_;
  std::unordered_map<std::string, ZoneCap> zone_cap_;
  std::unordered_map<std::string, domain::PromoCode> promos_;
  std::unordered_map<std::string, domain::Order> orders_;
  std::unordered_map<std::string, domain::PaymentTransaction> payment_txns_;
  std::unordered_map<std::string, domain::Ticket> tickets_;
  std::unordered_set<std::string> active_seats_;
  std::unordered_map<std::string, domain::TicketTransfer> transfers_;
  std::unordered_map<std::string, domain::CheckinRecord> first_checkin_by_ticket_;
  std::vector<domain::CheckinRecord> checkins_;
  std::vector<domain::OutboxEvent> outbox_;
  std::unordered_set<std::string> processed_events_;
};

} // namespace vtix::infra
