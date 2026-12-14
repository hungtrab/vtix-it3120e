#pragma once

#include <cstdint>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace vtix::domain {

// Canonical business constants (BR-01 .. BR-18) — mirrors app/src/domain/models.js
struct Constants {
  static constexpr int MAX_TICKETS_PER_USER = 4;
  static constexpr int64_t BASE_HOLD_SEC = 7 * 60;          // 7 min (BR-06)
  static constexpr int64_t PAYMENT_EXTEND_SEC = 10 * 60;    // +10 min max (BR-07)
  static constexpr int64_t QUEUE_GRACE_SEC = 5 * 60;        // 5 min disconnect grace (BR-03)
  static constexpr int64_t ADMISSION_TOKEN_SEC = 10 * 60;   // 10 min token TTL (BR-04)
  static constexpr int64_t FREEZE_BEFORE_EVENT_SEC = 24 * 3600;   // T-24h (BR-14)
  static constexpr int64_t SETTLEMENT_AFTER_EVENT_SEC = 7 * 24 * 3600; // T+7d (BR-18)
  static constexpr int64_t TRANSFER_CLAIM_SEC = 48 * 3600;  // 48h claim window (C19)
};

enum class EventStatus {
  Draft, PendingReview, Published, OnSale, Frozen, Live, Completed, Settled, Cancelled
};

enum class ZoneKind { Seated, Standing };

enum class QueueStatus { PreQueue, Queued, Admitted, Consumed, Expired };

enum class OrderStatus { Held, PaymentPending, Confirmed, Expired, RefundPending, Refunded };

enum class TicketStatus { Active, TransferPending, CheckedIn, Revoked, Refunded, Listed };

enum class SeatStatus { Free, Held, Sold };

inline std::string to_string(OrderStatus s) {
  switch (s) {
    case OrderStatus::Held: return "Held";
    case OrderStatus::PaymentPending: return "PaymentPending";
    case OrderStatus::Confirmed: return "Confirmed";
    case OrderStatus::Expired: return "Expired";
    case OrderStatus::RefundPending: return "RefundPending";
    case OrderStatus::Refunded: return "Refunded";
  }
  return "Unknown";
}

inline std::string to_string(TicketStatus s) {
  switch (s) {
    case TicketStatus::Active: return "Active";
    case TicketStatus::TransferPending: return "TransferPending";
    case TicketStatus::CheckedIn: return "CheckedIn";
    case TicketStatus::Revoked: return "Revoked";
    case TicketStatus::Refunded: return "Refunded";
    case TicketStatus::Listed: return "Listed";
  }
  return "Unknown";
}

inline std::string to_string(EventStatus s) {
  switch (s) {
    case EventStatus::Draft: return "Draft";
    case EventStatus::PendingReview: return "PendingReview";
    case EventStatus::Published: return "Published";
    case EventStatus::OnSale: return "OnSale";
    case EventStatus::Frozen: return "Frozen";
    case EventStatus::Live: return "Live";
    case EventStatus::Completed: return "Completed";
    case EventStatus::Settled: return "Settled";
    case EventStatus::Cancelled: return "Cancelled";
  }
  return "Unknown";
}

// Explicit state-machine transition validation (diagrams/11-state-order.puml)
inline bool can_transition_order(OrderStatus from, OrderStatus to) {
  switch (from) {
    case OrderStatus::Held:
      return to == OrderStatus::PaymentPending || to == OrderStatus::Expired;
    case OrderStatus::PaymentPending:
      return to == OrderStatus::Confirmed || to == OrderStatus::Expired || to == OrderStatus::RefundPending;
    case OrderStatus::Expired:
      return to == OrderStatus::Confirmed || to == OrderStatus::RefundPending;
    case OrderStatus::Confirmed:
      return to == OrderStatus::RefundPending;
    case OrderStatus::RefundPending:
      return to == OrderStatus::Refunded;
    case OrderStatus::Refunded:
      return false;
  }
  return false;
}

inline bool is_frozen_for_event(int64_t event_start_ms, int64_t now_ms) {
  return now_ms >= (event_start_ms - Constants::FREEZE_BEFORE_EVENT_SEC * 1000);
}

inline bool is_settlement_eligible(int64_t event_start_ms, int64_t now_ms) {
  return now_ms >= (event_start_ms + Constants::SETTLEMENT_AFTER_EVENT_SEC * 1000);
}

class DomainError : public std::runtime_error {
 public:
  DomainError(std::string code, std::string message, int status_code = 400)
      : std::runtime_error(message), code_(std::move(code)), status_code_(status_code) {}
  const std::string& code() const noexcept { return code_; }
  int status_code() const noexcept { return status_code_; }

 private:
  std::string code_;
  int status_code_;
};

// --- Core Conceptual Domain Entities (mirrors docs/glossary.md) ---

struct Seat {
  std::string id;
  std::string row;
  int number = 0;
  SeatStatus status = SeatStatus::Free;
};

struct Zone {
  std::string id;
  std::string name;
  ZoneKind kind = ZoneKind::Seated;
  int64_t price = 0;
  int capacity = 0;
  int sold_count = 0;
  std::vector<Seat> seats;
};

struct Event {
  std::string id;
  std::string title;
  std::string venue_name;
  int64_t start_time_ms = 0;
  int64_t sale_open_time_ms = 0;
  int layout_version = 1;
  int max_tickets_per_user = Constants::MAX_TICKETS_PER_USER;
  EventStatus status = EventStatus::OnSale;
  std::vector<Zone> zones;
};

struct QueueEntry {
  std::string event_id;
  std::string user_id;
  int rank = 0;
  QueueStatus status = QueueStatus::Queued;
  int64_t last_seen_ms = 0;
  std::string token_jti;
  std::string admission_token;
};

struct OrderItem {
  std::string zone_id;
  std::optional<std::string> seat_id; // nullopt for Standing GA
  std::string seat_label;
  int64_t unit_price = 0;
};

struct Order {
  std::string id;
  std::string event_id;
  std::string user_id;
  std::string hold_id;
  OrderStatus status = OrderStatus::Held;
  int64_t subtotal_amount = 0;
  int64_t discount_amount = 0;
  int64_t total_amount = 0;
  std::string promo_code;
  int64_t hold_expires_at_ms = 0;
  int64_t payment_expires_at_ms = 0;
  int64_t created_at_ms = 0;
  int64_t updated_at_ms = 0;
  std::vector<OrderItem> items;
};

struct PaymentTransaction {
  std::string order_id;
  std::string gateway;
  std::string gateway_txn_id;
  int64_t amount = 0;
  std::string status; // "PAID" | "REFUNDED"
  int64_t created_at_ms = 0;
};

struct Ticket {
  std::string id;
  std::string order_id;
  std::string event_id;
  std::string zone_id;
  std::optional<std::string> seat_id;
  std::string seat_label;
  std::string owner_id;
  int64_t face_value = 0;
  int qr_version = 1;
  std::string signed_payload;
  TicketStatus status = TicketStatus::Active;
  int64_t created_at_ms = 0;
};

struct TicketTransfer {
  std::string id;
  std::string ticket_id;
  std::string event_id;
  std::string from_user_id;
  std::string recipient_contact;
  int64_t expires_at_ms = 0;
  std::string status; // "Pending" | "Completed" | "Cancelled"
};

struct PromoCode {
  std::string code;
  std::string event_id;
  int64_t discount_value = 0;
  int max_uses = 0;
  int used_count = 0;
};

struct CheckinRecord {
  std::string id;
  std::string ticket_id;
  std::string event_id;
  std::string zone_id;
  std::string gate_id;
  int64_t scanned_at_ms = 0;
  bool offline_flag = false;
  bool conflict_flag = false;
  std::string conflict_detail;
};

struct OutboxEvent {
  std::string id;
  std::string topic;
  std::string payload; // serialized key-value / JSON string
  bool dispatched = false;
  int64_t created_at_ms = 0;
};

} // namespace vtix::domain
