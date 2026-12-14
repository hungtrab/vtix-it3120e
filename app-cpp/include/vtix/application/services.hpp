#pragma once

#include <map>
#include <set>
#include <string>
#include <vector>

#include "vtix/domain/models.hpp"
#include "vtix/domain/ports.hpp"

// ============================================================================
// Pure Application Layer — ZERO Infrastructure / OpenSSL / DB Includes!
// Every service depends strictly on domain::models and domain::ports (I = 0.00)
// ============================================================================

namespace vtix::app {

// --- UC06: Virtual Waiting Room ---
class WaitingRoomService {
 public:
  WaitingRoomService(domain::QueueStorePort& queue, domain::OrderRepositoryPort& repo, const domain::ClockPort& clock)
      : queue_(queue), repo_(repo), clock_(clock) {}

  domain::QueueEntry enter_waiting_room(const std::string& event_id, const std::string& user_id,
                                        const std::string& captcha_token);
  bool heartbeat(const std::string& event_id, const std::string& user_id);
  void open_sale_and_shuffle(const std::string& event_id, uint64_t seed);
  std::vector<domain::QueueEntry> admit_batch(const std::string& event_id, int count);
  int prune_disconnected(const std::string& event_id);

 private:
  domain::QueueStorePort& queue_;
  domain::OrderRepositoryPort& repo_;
  const domain::ClockPort& clock_;
};

// --- UC07 + UC-I01: Select & Hold Seats ---
struct HoldSeatsCmd {
  std::string event_id;
  std::string zone_id;
  std::string user_id;
  std::vector<std::string> seat_ids;
  int standing_qty = 0;
  std::string admission_token;
  bool require_token = false;
};

struct HoldSeatsResponse {
  bool ok = false;
  std::string error_code;
  domain::Order order;
  std::string served_by_pu;
  bool failed_over = false;
  std::vector<std::string> conflict_seats;
  std::vector<std::string> suggested_seats;
};

class SalesService {
 public:
  SalesService(domain::QueueStorePort& queue, domain::SeatGridPort& grid, domain::OrderRepositoryPort& repo,
               const domain::TicketSignerPort& signer, const domain::ClockPort& clock)
      : queue_(queue), grid_(grid), repo_(repo), signer_(signer), clock_(clock) {}

  HoldSeatsResponse hold_seats(const HoldSeatsCmd& cmd);

 private:
  domain::QueueStorePort& queue_;
  domain::SeatGridPort& grid_;
  domain::OrderRepositoryPort& repo_;
  const domain::TicketSignerPort& signer_;
  const domain::ClockPort& clock_;
};

// --- UC08: Payment, Idempotency, C13 Late Recovery & C15 Reconciler ---
struct WebhookOutcome {
  std::string outcome; // "CONFIRMED_AND_ISSUED" | "DUPLICATE_IGNORED" | "DOUBLE_PAYMENT_AUTO_REFUNDED" | "LATE_CALLBACK_AUTO_REFUNDED"
  std::vector<domain::Ticket> tickets;
  domain::RefundResult refund;
};

class PaymentService {
 public:
  PaymentService(domain::OrderRepositoryPort& repo, domain::SeatGridPort& grid, domain::PaymentGatewayPort& gateway,
                 const domain::TicketSignerPort& signer, domain::EventBusPort& bus, const domain::ClockPort& clock)
      : repo_(repo), grid_(grid), gateway_(gateway), signer_(signer), bus_(bus), clock_(clock) {}

  domain::QrPaymentSession start_qr_payment(const std::string& order_id, const std::string& user_id,
                                            const std::string& promo_code = "");
  void cancel_pending_order(const std::string& order_id, const std::string& user_id);
  WebhookOutcome handle_webhook(const std::map<std::string, std::string>& headers,
                                const std::map<std::string, std::string>& body);
  int reconcile_pending_orders();

 private:
  WebhookOutcome process_verified_payment(const domain::VerifiedWebhook& wh);

  domain::OrderRepositoryPort& repo_;
  domain::SeatGridPort& grid_;
  domain::PaymentGatewayPort& gateway_;
  const domain::TicketSignerPort& signer_;
  domain::EventBusPort& bus_;
  const domain::ClockPort& clock_;
};

// --- UC09 / UC10 / UC12 / UC14: Tickets, Transfer, Freeze, Cancel Saga & T+7 Settlement ---
struct TransferAcceptResult {
  std::string revoked_ticket_id;
  domain::Ticket new_ticket;
};

struct CancelEventResult {
  int cancelled_transfers = 0;
  int refunded_orders = 0;
  int revoked_tickets = 0;
};

class TicketService {
 public:
  TicketService(domain::OrderRepositoryPort& repo, const domain::TicketSignerPort& signer,
                domain::PaymentGatewayPort& gateway, domain::EventBusPort& bus, const domain::ClockPort& clock)
      : repo_(repo), signer_(signer), gateway_(gateway), bus_(bus), clock_(clock) {}

  domain::TicketTransfer initiate_transfer(const std::string& ticket_id, const std::string& from_user_id,
                                           const std::string& recipient_contact);
  TransferAcceptResult accept_transfer(const std::string& transfer_id, const std::string& recipient_user_id);
  int freeze_event_for_gate_ops(const std::string& event_id);
  CancelEventResult cancel_event_and_batch_refund(const std::string& event_id);
  void reschedule_event(const std::string& event_id, int64_t new_start_ms);
  bool check_settlement_eligible(const std::string& event_id) const;

 private:
  domain::OrderRepositoryPort& repo_;
  const domain::TicketSignerPort& signer_;
  domain::PaymentGatewayPort& gateway_;
  domain::EventBusPort& bus_;
  const domain::ClockPort& clock_;
};

// --- UC13: Online & 100% Offline Ed25519 Gate Check-in + C23 Conflict Sync ---
struct SnapshotEntry {
  std::string ticket_id;
  std::string zone_id;
  std::string seat_label;
  int qr_version = 1;
  domain::TicketStatus status = domain::TicketStatus::Active;
};

struct GateSnapshot {
  std::string event_id;
  std::string public_key_pem;
  std::vector<SnapshotEntry> tickets;
};

struct ScanVerdict {
  bool admit = false;
  std::string code;
  std::string reason;
  std::string ticket_id;
  std::string seat_label;
};

struct SyncReport {
  int synced = 0;
  int conflict_count = 0;
  std::vector<std::string> conflict_details;
};

class CheckinService {
 public:
  CheckinService(domain::OrderRepositoryPort& repo, const domain::TicketSignerPort& signer,
                 const domain::ClockPort& clock)
      : repo_(repo), signer_(signer), clock_(clock) {}

  GateSnapshot export_zone_snapshot(const std::string& event_id, const std::string& zone_id = "") const;

  // 100% offline CAP-AP check (ZERO repository / network calls)
  ScanVerdict verify_offline_scan(const std::string& qr_payload, const GateSnapshot& snapshot,
                                  std::set<std::string>& local_scanned, const std::string& expected_zone_id = "") const;

  ScanVerdict scan_online(const std::string& qr_payload, const std::string& gate_id,
                          const std::string& expected_event_id = "", const std::string& expected_zone_id = "");
  ScanVerdict manual_checkin(const std::string& ticket_id, const std::string& gate_id,
                             const std::string& expected_event_id = "");
  SyncReport sync_offline_batch(const std::string& gate_id, const std::vector<domain::CheckinRecord>& records);

 private:
  domain::OrderRepositoryPort& repo_;
  const domain::TicketSignerPort& signer_;
  const domain::ClockPort& clock_;
};

} // namespace vtix::app
