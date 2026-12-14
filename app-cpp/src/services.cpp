#include "vtix/application/services.hpp"

#include <algorithm>
#include <atomic>
#include <iomanip>
#include <sstream>

namespace vtix::app {
namespace {

std::atomic<uint64_t> g_id_seq{1};

std::string next_id(const std::string& prefix) {
  const uint64_t n = g_id_seq.fetch_add(1, std::memory_order_relaxed);
  std::ostringstream oss;
  oss << prefix << std::uppercase << std::hex << std::setw(8) << std::setfill('0') << n;
  return oss.str();
}

} // namespace

// ============================================================================
// UC06 — WaitingRoomService
// ============================================================================
domain::QueueEntry WaitingRoomService::enter_waiting_room(const std::string& event_id, const std::string& user_id,
                                                          const std::string& captcha_token) {
  if (captcha_token.empty()) {
    throw domain::DomainError("CAPTCHA_REQUIRED", "Captcha verification is required to enter waiting room", 400);
  }
  const auto ev = repo_.get_event(event_id);
  if (!ev.has_value()) throw domain::DomainError("EVENT_NOT_FOUND", "Event not found", 404);
  const bool is_pre_queue = clock_.now_ms() < ev->sale_open_time_ms;
  return queue_.join_queue(event_id, user_id, is_pre_queue);
}

bool WaitingRoomService::heartbeat(const std::string& event_id, const std::string& user_id) {
  return queue_.heartbeat(event_id, user_id);
}

void WaitingRoomService::open_sale_and_shuffle(const std::string& event_id, uint64_t seed) {
  queue_.shuffle_pre_queue(event_id, seed);
}

std::vector<domain::QueueEntry> WaitingRoomService::admit_batch(const std::string& event_id, int count) {
  return queue_.admit_next_batch(event_id, count);
}

int WaitingRoomService::prune_disconnected(const std::string& event_id) {
  return queue_.expire_stale_disconnected(event_id);
}

// ============================================================================
// UC07 + UC-I01 — SalesService
// ============================================================================
HoldSeatsResponse SalesService::hold_seats(const HoldSeatsCmd& cmd) {
  const int64_t now = clock_.now_ms();
  const auto ev = repo_.get_event(cmd.event_id);
  if (!ev.has_value()) throw domain::DomainError("EVENT_NOT_FOUND", "Event not found", 404);
  if (ev->status != domain::EventStatus::OnSale) {
    throw domain::DomainError("EVENT_NOT_ON_SALE", "Event is not currently on sale", 409);
  }

  // UC-I01: Verify user-bound HMAC admission token & consume one-time jti (BR-04, C05)
  if (cmd.require_token || !cmd.admission_token.empty()) {
    const auto tok = signer_.verify_admission_token(cmd.admission_token, now);
    if (!tok.valid) {
      throw domain::DomainError(tok.reason, "Invalid or expired admission token", 403);
    }
    if (tok.claims.user_id != cmd.user_id || tok.claims.event_id != cmd.event_id) {
      throw domain::DomainError("TOKEN_OWNER_MISMATCH", "Admission token does not belong to this user/event", 403);
    }
    if (!queue_.consume_token_once(tok.claims.jti, cmd.user_id)) {
      throw domain::DomainError("TOKEN_ALREADY_USED", "Admission token has already been used", 403);
    }
  }

  const domain::Zone* target_zone = nullptr;
  for (const auto& z : ev->zones) {
    if (z.id == cmd.zone_id) {
      target_zone = &z;
      break;
    }
  }
  if (!target_zone) throw domain::DomainError("ZONE_NOT_FOUND", "Zone not found", 404);

  const int req_qty = (target_zone->kind == domain::ZoneKind::Seated) ? static_cast<int>(cmd.seat_ids.size())
                                                                      : cmd.standing_qty;
  if (req_qty <= 0) throw domain::DomainError("INVALID_SELECTION", "Select at least 1 seat or standing ticket", 400);

  // BR-05 / C09: Combined cap = owned + currently held + requested <= max_tickets_per_user
  const int owned = repo_.count_user_active_tickets(cmd.event_id, cmd.user_id);
  const int held = grid_.count_user_active_holds(cmd.event_id, cmd.user_id);
  if (owned + held + req_qty > ev->max_tickets_per_user) {
    throw domain::DomainError("TICKET_LIMIT_EXCEEDED", "Per-account ticket cap exceeded", 409);
  }

  // Route to Space-Based Zone PU
  const domain::HoldResult hr =
      (target_zone->kind == domain::ZoneKind::Seated)
          ? grid_.atomic_hold_seats(cmd.event_id, cmd.zone_id, cmd.user_id, cmd.seat_ids,
                                    domain::Constants::BASE_HOLD_SEC)
          : grid_.atomic_hold_standing(cmd.event_id, cmd.zone_id, cmd.user_id, cmd.standing_qty,
                                       domain::Constants::BASE_HOLD_SEC);

  if (!hr.ok) {
    HoldSeatsResponse fail;
    fail.ok = false;
    fail.error_code = hr.error_code;
    fail.served_by_pu = hr.served_by_pu;
    fail.failed_over = hr.failed_over;
    fail.conflict_seats = hr.conflict_seats;
    fail.suggested_seats = hr.suggested_seats;
    return fail;
  }

  domain::Order order;
  order.id = next_id("ORD");
  order.event_id = cmd.event_id;
  order.user_id = cmd.user_id;
  order.hold_id = hr.hold_id;
  order.status = domain::OrderStatus::Held;
  order.subtotal_amount = target_zone->price * req_qty;
  order.total_amount = order.subtotal_amount;
  order.hold_expires_at_ms = hr.expires_at_ms;
  order.created_at_ms = now;
  order.updated_at_ms = now;

  if (target_zone->kind == domain::ZoneKind::Seated) {
    for (const auto& sid : cmd.seat_ids) {
      order.items.push_back({target_zone->id, sid, sid, target_zone->price});
    }
  } else {
    for (int i = 0; i < cmd.standing_qty; ++i) {
      order.items.push_back({target_zone->id, std::nullopt, target_zone->name + " (GA)", target_zone->price});
    }
  }

  repo_.create_held_order(order);

  HoldSeatsResponse resp;
  resp.ok = true;
  resp.order = std::move(order);
  resp.served_by_pu = hr.served_by_pu;
  resp.failed_over = hr.failed_over;
  return resp;
}

// ============================================================================
// UC08 — PaymentService
// ============================================================================
domain::QrPaymentSession PaymentService::start_qr_payment(const std::string& order_id, const std::string& user_id,
                                                          const std::string& promo_code) {
  const int64_t now = clock_.now_ms();
  const auto order = repo_.get_order(order_id);
  if (!order.has_value()) throw domain::DomainError("ORDER_NOT_FOUND", "Order not found", 404);
  if (order->user_id != user_id) throw domain::DomainError("FORBIDDEN", "Order belongs to another user", 403);
  if (order->status != domain::OrderStatus::Held) {
    throw domain::DomainError("INVALID_ORDER_STATE", "Order is not in Held state", 409);
  }
  if (order->hold_expires_at_ms <= now) {
    repo_.cas_order_transition(order->id, domain::OrderStatus::Held, domain::OrderStatus::Expired, now);
    grid_.release_hold(order->hold_id);
    throw domain::DomainError("HOLD_EXPIRED", "Seat hold has expired", 409);
  }

  // BR-07 / C13c: Anti-DoS max 1 active PaymentPending per account
  if (repo_.has_active_payment_pending(user_id, order->id, now)) {
    throw domain::DomainError("CONCURRENT_PAYMENT_PENDING", "Another order is already awaiting payment", 409);
  }

  // BR-10 / C17: Atomic promo deduction
  int64_t discount = 0;
  std::optional<std::string> applied_promo;
  if (!promo_code.empty()) {
    const auto p = repo_.try_consume_promo(promo_code, order->event_id);
    if (!p.ok) throw domain::DomainError("PROMO_INVALID", "Promo code is invalid or fully used", 409);
    discount = std::min(p.discount_value, std::max<int64_t>(0, order->total_amount - 1000));
    applied_promo = promo_code;
  }

  const int64_t new_total = order->total_amount - discount;
  const int64_t pay_exp = now + domain::Constants::PAYMENT_EXTEND_SEC * 1000;

  // Atomic CAS Held -> PaymentPending
  const bool cas_ok = repo_.cas_order_transition(order->id, domain::OrderStatus::Held,
                                                 domain::OrderStatus::PaymentPending, now, pay_exp, discount, new_total,
                                                 applied_promo);
  if (!cas_ok) throw domain::DomainError("CAS_CONFLICT", "Order state changed concurrently", 409);

  grid_.extend_hold(order->hold_id, domain::Constants::PAYMENT_EXTEND_SEC);
  return gateway_.create_qr_payment(order->id, new_total, "VTIX " + order->id);
}

void PaymentService::cancel_pending_order(const std::string& order_id, const std::string& user_id) {
  const int64_t now = clock_.now_ms();
  const auto order = repo_.get_order(order_id);
  if (!order.has_value()) throw domain::DomainError("ORDER_NOT_FOUND", "Order not found", 404);
  if (order->user_id != user_id) throw domain::DomainError("FORBIDDEN", "Order belongs to another user", 403);
  if (order->status != domain::OrderStatus::Held && order->status != domain::OrderStatus::PaymentPending) {
    throw domain::DomainError("INVALID_ORDER_STATE", "Order cannot be cancelled in current state", 409);
  }
  repo_.cas_order_transition(order->id, order->status, domain::OrderStatus::Expired, now);
  grid_.release_hold(order->hold_id);
}

WebhookOutcome PaymentService::handle_webhook(const std::map<std::string, std::string>& headers,
                                              const std::map<std::string, std::string>& body) {
  const auto wh = gateway_.verify_webhook(headers, body);
  if (!wh.valid) throw domain::DomainError("INVALID_WEBHOOK", "Invalid payment webhook signature/payload", 401);
  return process_verified_payment(wh);
}

WebhookOutcome PaymentService::process_verified_payment(const domain::VerifiedWebhook& wh) {
  const int64_t now = clock_.now_ms();
  const auto order = repo_.get_order(wh.order_id);
  if (!order.has_value()) throw domain::DomainError("ORDER_NOT_FOUND", "Order not found", 404);

  // BR-09 / C14: Idempotency via UNIQUE(order_id, gateway_txn_id)
  const bool inserted = repo_.insert_payment_txn_idempotent(
      {order->id, gateway_.name(), wh.gateway_txn_id, wh.amount_vnd, wh.status, now});
  if (!inserted) {
    return {"DUPLICATE_IGNORED", {}, {}};
  }

  // C16: Second distinct payment on already Confirmed order -> automatic refund
  if (order->status == domain::OrderStatus::Confirmed) {
    const auto rf = gateway_.refund(wh.gateway_txn_id, wh.amount_vnd, "Double payment auto-refund");
    return {"DOUBLE_PAYMENT_AUTO_REFUNDED", {}, rf};
  }

  // Build Ed25519-signed Tickets
  std::vector<domain::Ticket> tickets;
  tickets.reserve(order->items.size());
  for (const auto& item : order->items) {
    domain::Ticket tk;
    tk.id = next_id("TKT");
    tk.order_id = order->id;
    tk.event_id = order->event_id;
    tk.zone_id = item.zone_id;
    tk.seat_id = item.seat_id;
    tk.seat_label = item.seat_label;
    tk.owner_id = order->user_id;
    tk.face_value = item.unit_price;
    tk.qr_version = 1;
    tk.signed_payload = signer_.sign_ticket({tk.id, tk.event_id, tk.zone_id, tk.seat_label, tk.qr_version});
    tk.status = domain::TicketStatus::Active;
    tk.created_at_ms = now;
    tickets.push_back(std::move(tk));
  }

  const domain::OutboxEvent outbox{next_id("OUT"), "order.confirmed", order->id + ":" + order->user_id, false, now};
  const auto commit = repo_.sync_commit_paid_and_tickets(order->id, tickets, outbox, now);

  if (commit.committed) {
    grid_.confirm_hold(order->hold_id);
    // If this was a late C13a reclaim after hold already expired, ensure PU marks seats sold
    grid_.hydrate_sold_tickets(tickets);
    return {"CONFIRMED_AND_ISSUED", std::move(tickets), {}};
  }

  // C13b: Late callback after seats were already sold to another buyer -> automatic refund!
  repo_.cas_order_transition(order->id, order->status, domain::OrderStatus::RefundPending, now);
  const auto rf = gateway_.refund(wh.gateway_txn_id, wh.amount_vnd, "Late payment after seat sold out");
  repo_.cas_order_transition(order->id, domain::OrderStatus::RefundPending, domain::OrderStatus::Refunded, now);
  bus_.publish("order.auto_refunded", order->id + ":" + rf.refund_id);
  return {"LATE_CALLBACK_AUTO_REFUNDED", {}, rf};
}

// C15: Reconciler queries gateway for stale PaymentPending orders
int PaymentService::reconcile_pending_orders() {
  const int64_t now = clock_.now_ms();
  const auto stale = repo_.find_stale_payment_pending(now);
  int processed = 0;
  for (const auto& o : stale) {
    const auto q = gateway_.query_transaction(o.id);
    if (q.has_value() && q->valid && q->status == "PAID") {
      process_verified_payment(*q);
    } else {
      repo_.cas_order_transition(o.id, domain::OrderStatus::PaymentPending, domain::OrderStatus::Expired, now);
      grid_.release_hold(o.hold_id);
    }
    ++processed;
  }
  return processed;
}

// ============================================================================
// UC09 / UC10 / UC12 / UC14 — TicketService
// ============================================================================
domain::TicketTransfer TicketService::initiate_transfer(const std::string& ticket_id, const std::string& from_user_id,
                                                        const std::string& recipient_contact) {
  const int64_t now = clock_.now_ms();
  const auto tk = repo_.get_ticket(ticket_id);
  if (!tk.has_value()) throw domain::DomainError("TICKET_NOT_FOUND", "Ticket not found", 404);
  if (tk->owner_id != from_user_id) throw domain::DomainError("FORBIDDEN", "Not ticket owner", 403);
  if (tk->status != domain::TicketStatus::Active) {
    throw domain::DomainError("INVALID_TICKET_STATE", "Ticket is not active", 409);
  }
  const auto ev = repo_.get_event(tk->event_id);
  if (!ev.has_value()) throw domain::DomainError("EVENT_NOT_FOUND", "Event not found", 404);
  if (domain::is_frozen_for_event(ev->start_time_ms, now) || ev->status == domain::EventStatus::Frozen) {
    throw domain::DomainError("TRANSFER_FROZEN", "Transfers are locked within 24 hours of event start", 409);
  }

  domain::TicketTransfer trf;
  trf.id = next_id("TRF");
  trf.ticket_id = tk->id;
  trf.event_id = tk->event_id;
  trf.from_user_id = from_user_id;
  trf.recipient_contact = recipient_contact;
  trf.expires_at_ms = std::min(now + domain::Constants::TRANSFER_CLAIM_SEC * 1000,
                               ev->start_time_ms - domain::Constants::FREEZE_BEFORE_EVENT_SEC * 1000);
  trf.status = "Pending";

  repo_.update_ticket_status(tk->id, domain::TicketStatus::TransferPending);
  repo_.create_transfer(trf);
  return trf;
}

TransferAcceptResult TicketService::accept_transfer(const std::string& transfer_id,
                                                    const std::string& recipient_user_id) {
  const int64_t now = clock_.now_ms();
  const auto trf = repo_.get_transfer(transfer_id);
  if (!trf.has_value() || trf->status != "Pending") {
    throw domain::DomainError("TRANSFER_INVALID", "Transfer invite not found or no longer pending", 404);
  }
  const auto ev = repo_.get_event(trf->event_id);
  if (!ev.has_value() || domain::is_frozen_for_event(ev->start_time_ms, now) ||
      ev->status == domain::EventStatus::Frozen) {
    throw domain::DomainError("TRANSFER_FROZEN", "Transfer cutoff reached (T-24h)", 409);
  }
  const auto old_tk = repo_.get_ticket(trf->ticket_id);
  if (!old_tk.has_value()) throw domain::DomainError("TICKET_NOT_FOUND", "Original ticket missing", 404);

  // BR-12 / C20: Rotate qrVersion + 1 and sign fresh Ed25519 QR
  domain::Ticket new_tk = *old_tk;
  new_tk.id = next_id("TKT");
  new_tk.owner_id = recipient_user_id;
  new_tk.qr_version = old_tk->qr_version + 1;
  new_tk.signed_payload =
      signer_.sign_ticket({new_tk.id, new_tk.event_id, new_tk.zone_id, new_tk.seat_label, new_tk.qr_version});
  new_tk.status = domain::TicketStatus::Active;
  new_tk.created_at_ms = now;

  repo_.replace_ticket_on_transfer(old_tk->id, new_tk);
  repo_.update_transfer_status(trf->id, "Completed");
  return {old_tk->id, std::move(new_tk)};
}

int TicketService::freeze_event_for_gate_ops(const std::string& event_id) {
  repo_.update_event_status(event_id, domain::EventStatus::Frozen);
  return repo_.cancel_pending_transfers_for_event(event_id);
}

// BR-16 / C27: Event Cancellation Batch Refund Saga
CancelEventResult TicketService::cancel_event_and_batch_refund(const std::string& event_id) {
  const int64_t now = clock_.now_ms();
  CancelEventResult res;
  repo_.update_event_status(event_id, domain::EventStatus::Cancelled);
  res.cancelled_transfers = repo_.cancel_pending_transfers_for_event(event_id);

  for (const auto& tk : repo_.list_event_tickets(event_id)) {
    if (tk.status == domain::TicketStatus::Active || tk.status == domain::TicketStatus::TransferPending) {
      repo_.update_ticket_status(tk.id, domain::TicketStatus::Refunded);
      ++res.revoked_tickets;
    }
  }
  for (const auto& o : repo_.list_event_orders(event_id)) {
    if (o.status == domain::OrderStatus::Confirmed) {
      repo_.cas_order_transition(o.id, domain::OrderStatus::Confirmed, domain::OrderStatus::RefundPending, now);
      gateway_.refund("ORD-TXN-" + o.id, o.total_amount, "Event cancelled");
      repo_.cas_order_transition(o.id, domain::OrderStatus::RefundPending, domain::OrderStatus::Refunded, now);
      bus_.publish("event.order_refunded", o.id);
      ++res.refunded_orders;
    }
  }
  return res;
}

void TicketService::reschedule_event(const std::string& event_id, int64_t new_start_ms) {
  repo_.reschedule_event(event_id, new_start_ms);
}

bool TicketService::check_settlement_eligible(const std::string& event_id) const {
  const auto ev = repo_.get_event(event_id);
  if (!ev.has_value() || ev->status == domain::EventStatus::Cancelled) return false;
  return domain::is_settlement_eligible(ev->start_time_ms, clock_.now_ms());
}

// ============================================================================
// UC13 — CheckinService (Online + 100% Offline Ed25519 + C23 Conflict Sync)
// ============================================================================
GateSnapshot CheckinService::export_zone_snapshot(const std::string& event_id, const std::string& zone_id) const {
  GateSnapshot snap;
  snap.event_id = event_id;
  snap.public_key_pem = signer_.public_key_pem();
  for (const auto& tk : repo_.list_event_tickets(event_id)) {
    if (!zone_id.empty() && tk.zone_id != zone_id) continue;
    if (tk.status == domain::TicketStatus::Active || tk.status == domain::TicketStatus::CheckedIn) {
      snap.tickets.push_back({tk.id, tk.zone_id, tk.seat_label, tk.qr_version, tk.status});
    }
  }
  return snap;
}

ScanVerdict CheckinService::verify_offline_scan(const std::string& qr_payload, const GateSnapshot& snapshot,
                                                std::set<std::string>& local_scanned,
                                                const std::string& expected_zone_id) const {
  const auto sig = signer_.verify_ticket(qr_payload, snapshot.public_key_pem);
  if (!sig.valid) return {false, "FAKE_OR_TAMPERED_QR", sig.reason, "", ""};

  const auto& c = sig.claims;
  if (c.event_id != snapshot.event_id) {
    return {false, "WRONG_EVENT", "Ticket belongs to event " + c.event_id, c.ticket_id, c.seat_label};
  }
  if (!expected_zone_id.empty() && c.zone_id != expected_zone_id) {
    return {false, "WRONG_ZONE", "Ticket belongs to zone " + c.zone_id, c.ticket_id, c.seat_label};
  }

  const SnapshotEntry* entry = nullptr;
  for (const auto& e : snapshot.tickets) {
    if (e.ticket_id == c.ticket_id) {
      entry = &e;
      break;
    }
  }
  if (!entry) return {false, "TICKET_NOT_ACTIVE", "Ticket revoked or absent from frozen snapshot", c.ticket_id, ""};
  if (entry->qr_version != c.qr_version) {
    return {false, "OLD_QR_VERSION", "QR invalidated after ticket transfer", c.ticket_id, c.seat_label};
  }
  if (entry->status == domain::TicketStatus::CheckedIn || local_scanned.count(c.ticket_id) > 0) {
    return {false, "ALREADY_SCANNED", "Ticket already scanned at this gate", c.ticket_id, c.seat_label};
  }

  local_scanned.insert(c.ticket_id);
  return {true, "ADMIT_OFFLINE", "Verified offline via Ed25519", c.ticket_id, c.seat_label};
}

ScanVerdict CheckinService::scan_online(const std::string& qr_payload, const std::string& gate_id,
                                        const std::string& expected_event_id, const std::string& expected_zone_id) {
  const auto sig = signer_.verify_ticket(qr_payload);
  if (!sig.valid) return {false, "FAKE_OR_TAMPERED_QR", sig.reason, "", ""};

  const auto& c = sig.claims;
  if (!expected_event_id.empty() && c.event_id != expected_event_id) {
    return {false, "WRONG_EVENT", "Ticket belongs to event " + c.event_id, c.ticket_id, c.seat_label};
  }
  if (!expected_zone_id.empty() && c.zone_id != expected_zone_id) {
    return {false, "WRONG_ZONE", "Ticket belongs to zone " + c.zone_id, c.ticket_id, c.seat_label};
  }
  const auto tk = repo_.get_ticket(c.ticket_id);
  if (!tk.has_value()) return {false, "TICKET_NOT_FOUND", "Ticket not found", c.ticket_id, ""};
  if (tk->qr_version != c.qr_version || tk->status == domain::TicketStatus::Revoked) {
    return {false, "OLD_QR_VERSION", "QR invalidated after ticket transfer", c.ticket_id, c.seat_label};
  }
  if (tk->status == domain::TicketStatus::Refunded) {
    return {false, "TICKET_REFUNDED", "Ticket has been refunded", c.ticket_id, c.seat_label};
  }
  if (tk->status == domain::TicketStatus::CheckedIn) {
    return {false, "ALREADY_SCANNED", "Ticket already checked in", c.ticket_id, c.seat_label};
  }

  const auto res = repo_.upsert_checkin_record(
      {next_id("CHK"), c.ticket_id, c.event_id, c.zone_id, gate_id, clock_.now_ms(), false, false, ""});
  return {res.is_first_scan, res.is_first_scan ? "ADMIT_ONLINE" : "ALREADY_SCANNED",
          res.is_first_scan ? "Admitted online" : res.conflict_detail, c.ticket_id, c.seat_label};
}

ScanVerdict CheckinService::manual_checkin(const std::string& ticket_id, const std::string& gate_id,
                                           const std::string& expected_event_id) {
  const auto tk = repo_.get_ticket(ticket_id);
  if (!tk.has_value()) return {false, "TICKET_NOT_FOUND", "Ticket not found", ticket_id, ""};
  if (!expected_event_id.empty() && tk->event_id != expected_event_id) {
    return {false, "WRONG_EVENT", "Ticket belongs to event " + tk->event_id, tk->id, tk->seat_label};
  }
  if (tk->status == domain::TicketStatus::CheckedIn) {
    return {false, "ALREADY_SCANNED", "Ticket already checked in", tk->id, tk->seat_label};
  }
  if (tk->status != domain::TicketStatus::Active) {
    return {false, "TICKET_NOT_ACTIVE", "Ticket status is " + domain::to_string(tk->status), tk->id, tk->seat_label};
  }
  const auto res = repo_.upsert_checkin_record(
      {next_id("CHK"), tk->id, tk->event_id, tk->zone_id, gate_id, clock_.now_ms(), false, false, ""});
  return {res.is_first_scan, res.is_first_scan ? "ADMIT_MANUAL" : "ALREADY_SCANNED",
          res.is_first_scan ? "Admitted manually" : res.conflict_detail, tk->id, tk->seat_label};
}

SyncReport CheckinService::sync_offline_batch(const std::string& gate_id,
                                              const std::vector<domain::CheckinRecord>& records) {
  SyncReport rep;
  for (auto r : records) {
    if (r.id.empty()) r.id = next_id("CHK");
    if (r.gate_id.empty()) r.gate_id = gate_id;
    if (r.scanned_at_ms == 0) r.scanned_at_ms = clock_.now_ms();
    r.offline_flag = true;
    const auto outcome = repo_.upsert_checkin_record(r);
    ++rep.synced;
    if (outcome.conflict) {
      ++rep.conflict_count;
      rep.conflict_details.push_back(outcome.conflict_detail);
    }
  }
  return rep;
}

} // namespace vtix::app
