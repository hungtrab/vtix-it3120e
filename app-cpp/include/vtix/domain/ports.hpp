#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <string>
#include <vector>

#include "vtix/domain/models.hpp"

namespace vtix::domain {

// ============================================================================
// Portable Hexagonal Architecture — 7 Pure Virtual Port Contracts (I = 0.00)
// Maps 1-to-1 to diagrams/14-design-class-ports.puml & app/src/domain/ports.js
// ============================================================================

struct ClockPort {
  virtual ~ClockPort() = default;
  virtual int64_t now_ms() const = 0;
};

// 1. QueueStorePort (UC06 — Virtual Waiting Room)
class QueueStorePort {
 public:
  virtual ~QueueStorePort() = default;
  virtual QueueEntry join_queue(const std::string& event_id, const std::string& user_id, bool is_pre_queue) = 0;
  virtual bool heartbeat(const std::string& event_id, const std::string& user_id) = 0;
  virtual void shuffle_pre_queue(const std::string& event_id, uint64_t seed) = 0;
  virtual std::vector<QueueEntry> admit_next_batch(const std::string& event_id, int count) = 0;
  virtual std::optional<QueueEntry> get_status(const std::string& event_id, const std::string& user_id) = 0;
  virtual bool consume_token_once(const std::string& jti, const std::string& user_id) = 0;
  virtual int expire_stale_disconnected(const std::string& event_id) = 0;
};

// 2. SeatGridPort (UC07 — Space-Based Zone-Partitioned Sales PUs)
struct HoldResult {
  bool ok = false;
  std::string error_code;
  std::string hold_id;
  std::string served_by_pu;
  bool failed_over = false;
  int64_t expires_at_ms = 0;
  std::vector<std::string> conflict_seats;
  std::vector<std::string> suggested_seats;
};

struct ZoneAvailability {
  std::string zone_id;
  std::string name;
  ZoneKind kind = ZoneKind::Seated;
  int64_t price = 0;
  int capacity = 0;
  int available = 0;
  int held = 0;
  int sold = 0;
  std::string served_by;
  bool failed_over = false;
};

class SeatGridPort {
 public:
  virtual ~SeatGridPort() = default;
  virtual void load_event(const Event& event) = 0;
  virtual void hydrate_sold_tickets(const std::vector<Ticket>& tickets) = 0;
  virtual std::vector<ZoneAvailability> get_event_availability(const std::string& event_id) const = 0;
  virtual HoldResult atomic_hold_seats(const std::string& event_id, const std::string& zone_id,
                                       const std::string& user_id, const std::vector<std::string>& seat_ids,
                                       int64_t ttl_sec) = 0;
  virtual HoldResult atomic_hold_standing(const std::string& event_id, const std::string& zone_id,
                                          const std::string& user_id, int quantity, int64_t ttl_sec) = 0;
  virtual bool extend_hold(const std::string& hold_id, int64_t extra_sec) = 0;
  virtual int count_user_active_holds(const std::string& event_id, const std::string& user_id) const = 0;
  virtual void confirm_hold(const std::string& hold_id) = 0;
  virtual void release_hold(const std::string& hold_id) = 0;
  virtual int expire_holds() = 0;
  virtual void kill_pu(const std::string& pu_id) = 0;
  virtual void revive_pu(const std::string& pu_id) = 0;
};

// 3. OrderRepositoryPort (ACID Persistence + UNIQUE/CHECK + Outbox)
struct PromoConsumeResult {
  bool ok = false;
  int64_t discount_value = 0;
};

struct CommitPaidResult {
  bool committed = false;
  std::string conflict_reason;
};

struct CheckinUpsertResult {
  bool is_first_scan = false;
  bool conflict = false;
  std::string first_gate_id;
  std::string conflict_detail;
};

class OrderRepositoryPort {
 public:
  virtual ~OrderRepositoryPort() = default;
  virtual void save_event(const Event& event) = 0;
  virtual std::optional<Event> get_event(const std::string& event_id) const = 0;
  virtual std::vector<Event> list_events() const = 0;
  virtual void update_event_status(const std::string& event_id, EventStatus status) = 0;
  virtual void reschedule_event(const std::string& event_id, int64_t new_start_ms) = 0;

  virtual void save_promo(const PromoCode& promo) = 0;
  virtual PromoConsumeResult try_consume_promo(const std::string& code, const std::string& event_id) = 0;

  virtual int count_user_active_tickets(const std::string& event_id, const std::string& user_id) const = 0;
  virtual void create_held_order(const Order& order) = 0;
  virtual std::optional<Order> get_order(const std::string& order_id) const = 0;
  virtual std::vector<Order> list_event_orders(const std::string& event_id) const = 0;
  virtual bool has_active_payment_pending(const std::string& user_id, const std::string& exclude_order_id,
                                          int64_t now_ms) const = 0;
  virtual bool cas_order_transition(const std::string& order_id, OrderStatus expected_from, OrderStatus next_to,
                                    int64_t updated_at_ms,
                                    std::optional<int64_t> payment_expires_at_ms = std::nullopt,
                                    std::optional<int64_t> discount_amount = std::nullopt,
                                    std::optional<int64_t> total_amount = std::nullopt,
                                    std::optional<std::string> promo_code = std::nullopt) = 0;
  virtual bool insert_payment_txn_idempotent(const PaymentTransaction& txn) = 0;
  virtual CommitPaidResult sync_commit_paid_and_tickets(const std::string& order_id,
                                                        const std::vector<Ticket>& tickets,
                                                        const OutboxEvent& outbox,
                                                        int64_t now_ms) = 0;
  virtual std::vector<Order> find_stale_payment_pending(int64_t now_ms) const = 0;

  virtual std::optional<Ticket> get_ticket(const std::string& ticket_id) const = 0;
  virtual std::vector<Ticket> list_event_tickets(const std::string& event_id) const = 0;
  virtual std::vector<Ticket> list_user_tickets(const std::string& user_id) const = 0;
  virtual void update_ticket_status(const std::string& ticket_id, TicketStatus status) = 0;
  virtual void replace_ticket_on_transfer(const std::string& old_ticket_id, const Ticket& new_ticket) = 0;

  virtual void create_transfer(const TicketTransfer& trf) = 0;
  virtual std::optional<TicketTransfer> get_transfer(const std::string& transfer_id) const = 0;
  virtual void update_transfer_status(const std::string& transfer_id, const std::string& status) = 0;
  virtual int cancel_pending_transfers_for_event(const std::string& event_id) = 0;

  virtual CheckinUpsertResult upsert_checkin_record(const CheckinRecord& rec) = 0;
  virtual std::vector<CheckinRecord> list_checkin_conflicts(const std::string& event_id) const = 0;

  virtual void enqueue_outbox(const OutboxEvent& evt) = 0;
  virtual std::vector<OutboxEvent> fetch_pending_outbox() const = 0;
  virtual void mark_outbox_dispatched(const std::string& outbox_id) = 0;
  virtual bool mark_event_processed_idempotent(const std::string& consumer, const std::string& event_id) = 0;
};

// 4. PaymentGatewayPort (VietQR/SePay, VNPay, Fake chaos adapter)
struct QrPaymentSession {
  std::string gateway;
  std::string order_id;
  int64_t amount_vnd = 0;
  std::string transfer_content;
  std::string qr_image_url;
};

struct VerifiedWebhook {
  bool valid = false;
  std::string order_id;
  std::string gateway_txn_id;
  int64_t amount_vnd = 0;
  std::string status; // "PAID" | "FAILED"
};

struct RefundResult {
  bool ok = false;
  std::string refund_id;
  std::string gateway_txn_id;
  int64_t amount_vnd = 0;
};

class PaymentGatewayPort {
 public:
  virtual ~PaymentGatewayPort() = default;
  virtual std::string name() const = 0;
  virtual QrPaymentSession create_qr_payment(const std::string& order_id, int64_t amount_vnd,
                                             const std::string& memo) = 0;
  virtual VerifiedWebhook verify_webhook(const std::map<std::string, std::string>& headers,
                                         const std::map<std::string, std::string>& body) = 0;
  virtual std::optional<VerifiedWebhook> query_transaction(const std::string& order_id) = 0;
  virtual RefundResult refund(const std::string& gateway_txn_id, int64_t amount_vnd,
                              const std::string& reason) = 0;
};

// 5. TicketSignerPort (RFC 8032 Ed25519 QR signing + HMAC-SHA256 admission tokens)
struct TicketClaims {
  std::string ticket_id;
  std::string event_id;
  std::string zone_id;
  std::string seat_label;
  int qr_version = 1;
};

struct TicketVerifyResult {
  bool valid = false;
  std::string reason;
  TicketClaims claims;
};

struct AdmissionTokenClaims {
  std::string jti;
  std::string user_id;
  std::string event_id;
  int64_t expires_at_ms = 0;
};

struct AdmissionVerifyResult {
  bool valid = false;
  std::string reason;
  AdmissionTokenClaims claims;
};

class TicketSignerPort {
 public:
  virtual ~TicketSignerPort() = default;
  virtual std::string public_key_pem() const = 0;
  virtual std::string sign_ticket(const TicketClaims& claims) const = 0;
  virtual TicketVerifyResult verify_ticket(const std::string& signed_payload,
                                           const std::string& override_pub_pem = "") const = 0;
  virtual std::string sign_admission_token(const AdmissionTokenClaims& claims) const = 0;
  virtual AdmissionVerifyResult verify_admission_token(const std::string& token, int64_t now_ms) const = 0;
};

// 6. EmailServicePort (SMTPS / Console / Audit Mailer)
struct MailResult {
  bool ok = false;
  std::string mode;
};

class EmailServicePort {
 public:
  virtual ~EmailServicePort() = default;
  virtual MailResult send_mail(const std::string& to, const std::string& subject, const std::string& text) = 0;
};

// 7. EventBusPort (Transactional Outbox + Idempotent Consumers — ADR-004)
class EventBusPort {
 public:
  virtual ~EventBusPort() = default;
  using Handler = std::function<void(const std::string& payload)>;
  virtual void subscribe(const std::string& topic, const std::string& consumer_name, Handler handler) = 0;
  virtual void publish(const std::string& topic, const std::string& payload) = 0;
  virtual int dispatch_pending_outbox() = 0;
};

} // namespace vtix::domain
