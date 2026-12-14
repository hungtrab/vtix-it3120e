#include "vtix/infrastructure/seat_grid_pu.hpp"

#include <algorithm>
#include <stdexcept>

#include "vtix/infrastructure/crypto_signer.hpp"

namespace vtix::infra {

ZonePartitionedSeatGrid::ZonePartitionedSeatGrid(const domain::ClockPort& clock)
    : clock_(clock), pus_{ProcessingUnit{"PU-1", true, {}, {}}, ProcessingUnit{"PU-2", true, {}, {}}} {}

ZonePartitionedSeatGrid::ActiveNodes ZonePartitionedSeatGrid::resolve_nodes_locked(const std::string& zone_id) {
  auto it = routing_.find(zone_id);
  if (it == routing_.end()) throw domain::DomainError("UNKNOWN_ZONE", "Zone not found: " + zone_id, 404);
  auto& primary = pus_[it->second.primary_idx];
  auto& standby = pus_[it->second.standby_idx];
  if (primary.alive) return {&primary, standby.alive ? &standby : nullptr, false};
  if (standby.alive) return {&standby, nullptr, true};
  throw domain::DomainError("ALL_PUS_DOWN", "No healthy Sales PU available", 503);
}

ZonePartitionedSeatGrid::ActiveNodes ZonePartitionedSeatGrid::resolve_nodes_const_locked(
    const std::string& zone_id) const {
  auto it = routing_.find(zone_id);
  if (it == routing_.end()) throw domain::DomainError("UNKNOWN_ZONE", "Zone not found: " + zone_id, 404);
  const auto& primary = pus_[it->second.primary_idx];
  const auto& standby = pus_[it->second.standby_idx];
  if (primary.alive) {
    return {const_cast<ProcessingUnit*>(&primary),
            standby.alive ? const_cast<ProcessingUnit*>(&standby) : nullptr, false};
  }
  if (standby.alive) return {const_cast<ProcessingUnit*>(&standby), nullptr, true};
  throw domain::DomainError("ALL_PUS_DOWN", "No healthy Sales PU available", 503);
}

void ZonePartitionedSeatGrid::mirror_sync_locked(ProcessingUnit* mirror, const ZoneState& z,
                                                 const HoldRecord* upsert_hold, const std::string* delete_hold_id) {
  if (!mirror || !mirror->alive) return;
  mirror->zones[z.zone_id] = z;
  if (upsert_hold) mirror->holds[upsert_hold->hold_id] = *upsert_hold;
  if (delete_hold_id) mirror->holds.erase(*delete_hold_id);
}

void ZonePartitionedSeatGrid::load_event(const domain::Event& event) {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<std::string> z_ids;
  for (size_t idx = 0; idx < event.zones.size(); ++idx) {
    const auto& z = event.zones[idx];
    const size_t primary_idx = idx % 2;
    const size_t standby_idx = 1 - primary_idx;

    ZoneState zs;
    zs.zone_id = z.id;
    zs.event_id = event.id;
    zs.name = z.name;
    zs.kind = z.kind;
    zs.price = z.price;
    zs.capacity = z.capacity;
    zs.sold_count = z.sold_count;
    for (const auto& s : z.seats) {
      zs.seats[s.id] = s.status;
      zs.seat_order.push_back(s.id);
    }

    pus_[primary_idx].zones[z.id] = zs;
    pus_[standby_idx].zones[z.id] = zs;
    routing_[z.id] = {primary_idx, standby_idx, event.id};
    z_ids.push_back(z.id);
  }
  event_zones_[event.id] = std::move(z_ids);
}

void ZonePartitionedSeatGrid::hydrate_sold_tickets(const std::vector<domain::Ticket>& tickets) {
  std::lock_guard<std::mutex> lock(mu_);
  for (const auto& tk : tickets) {
    if (tk.status != domain::TicketStatus::Active && tk.status != domain::TicketStatus::CheckedIn &&
        tk.status != domain::TicketStatus::TransferPending) {
      continue;
    }
    auto rit = routing_.find(tk.zone_id);
    if (rit == routing_.end()) continue;
    for (auto& pu : pus_) {
      auto zit = pu.zones.find(tk.zone_id);
      if (zit == pu.zones.end()) continue;
      auto& z = zit->second;
      if (z.kind == domain::ZoneKind::Seated && tk.seat_id.has_value()) {
        auto sit = z.seats.find(*tk.seat_id);
        if (sit != z.seats.end() && sit->second != domain::SeatStatus::Sold) {
          sit->second = domain::SeatStatus::Sold;
          ++z.sold_count;
        }
      } else if (z.kind == domain::ZoneKind::Standing) {
        z.sold_count = std::min(z.capacity, z.sold_count + 1);
      }
    }
  }
}

void ZonePartitionedSeatGrid::expire_zone_holds_locked(ProcessingUnit& active, ProcessingUnit* mirror,
                                                       const std::string& zone_id, int64_t now) {
  auto zit = active.zones.find(zone_id);
  if (zit == active.zones.end()) return;
  auto& z = zit->second;

  std::vector<std::string> expired_ids;
  for (const auto& [hid, h] : active.holds) {
    if (h.zone_id == zone_id && h.expires_at_ms <= now) {
      expired_ids.push_back(hid);
    }
  }
  for (const auto& hid : expired_ids) {
    const auto h = active.holds[hid];
    if (h.kind == domain::ZoneKind::Seated) {
      for (const auto& sid : h.seat_ids) {
        auto sit = z.seats.find(sid);
        if (sit != z.seats.end() && sit->second == domain::SeatStatus::Held) {
          sit->second = domain::SeatStatus::Free;
        }
      }
      z.held_count = std::max(0, z.held_count - static_cast<int>(h.seat_ids.size()));
    } else {
      z.held_count = std::max(0, z.held_count - h.quantity);
    }
    active.holds.erase(hid);
    hold_to_zone_.erase(hid);
    mirror_sync_locked(mirror, z, nullptr, &hid);
  }
}

std::vector<domain::ZoneAvailability> ZonePartitionedSeatGrid::get_event_availability(
    const std::string& event_id) const {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<domain::ZoneAvailability> out;
  auto eit = event_zones_.find(event_id);
  if (eit == event_zones_.end()) return out;

  for (const auto& z_id : eit->second) {
    const auto nodes = resolve_nodes_const_locked(z_id);
    const auto& z = nodes.active->zones.at(z_id);
    domain::ZoneAvailability av;
    av.zone_id = z.zone_id;
    av.name = z.name;
    av.kind = z.kind;
    av.price = z.price;
    av.capacity = z.capacity;
    av.held = z.held_count;
    av.sold = z.sold_count;
    av.available = std::max(0, z.capacity - z.sold_count - z.held_count);
    av.served_by = nodes.active->id;
    av.failed_over = nodes.failed_over;
    out.push_back(std::move(av));
  }
  return out;
}

domain::HoldResult ZonePartitionedSeatGrid::atomic_hold_seats(const std::string& event_id, const std::string& zone_id,
                                                              const std::string& user_id,
                                                              const std::vector<std::string>& seat_ids,
                                                              int64_t ttl_sec) {
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t now = clock_.now_ms();
  auto nodes = resolve_nodes_locked(zone_id);
  expire_zone_holds_locked(*nodes.active, nodes.mirror, zone_id, now);

  auto& z = nodes.active->zones.at(zone_id);
  if (z.kind != domain::ZoneKind::Seated) {
    return {false, "ZONE_NOT_SEATED", "", nodes.active->id, nodes.failed_over, 0, {}, {}};
  }

  // C08: All-or-nothing conflict check (zero partial locks)
  std::vector<std::string> conflicts;
  for (const auto& sid : seat_ids) {
    auto sit = z.seats.find(sid);
    if (sit == z.seats.end() || sit->second != domain::SeatStatus::Free) {
      conflicts.push_back(sid);
    }
  }
  if (!conflicts.empty()) {
    std::vector<std::string> suggestions;
    for (const auto& sid : z.seat_order) {
      if (z.seats.at(sid) == domain::SeatStatus::Free) {
        suggestions.push_back(sid);
        if (suggestions.size() >= seat_ids.size() + 2) break;
      }
    }
    return {false, "SEAT_CONFLICT", "", nodes.active->id, nodes.failed_over, 0, conflicts, suggestions};
  }

  // Atomic lock in primary PU + mirror to standby PU
  for (const auto& sid : seat_ids) z.seats[sid] = domain::SeatStatus::Held;
  z.held_count += static_cast<int>(seat_ids.size());

  HoldRecord h;
  h.hold_id = "HLD-" + OpenSslEd25519Signer::random_hex(6);
  h.event_id = event_id;
  h.zone_id = zone_id;
  h.user_id = user_id;
  h.kind = domain::ZoneKind::Seated;
  h.seat_ids = seat_ids;
  h.quantity = static_cast<int>(seat_ids.size());
  h.expires_at_ms = now + ttl_sec * 1000;

  nodes.active->holds[h.hold_id] = h;
  hold_to_zone_[h.hold_id] = zone_id;
  mirror_sync_locked(nodes.mirror, z, &h, nullptr);

  return {true, "", h.hold_id, nodes.active->id, nodes.failed_over, h.expires_at_ms, {}, {}};
}

domain::HoldResult ZonePartitionedSeatGrid::atomic_hold_standing(const std::string& event_id,
                                                                 const std::string& zone_id,
                                                                 const std::string& user_id, int quantity,
                                                                 int64_t ttl_sec) {
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t now = clock_.now_ms();
  auto nodes = resolve_nodes_locked(zone_id);
  expire_zone_holds_locked(*nodes.active, nodes.mirror, zone_id, now);

  auto& z = nodes.active->zones.at(zone_id);
  if (z.kind != domain::ZoneKind::Standing) {
    return {false, "ZONE_NOT_STANDING", "", nodes.active->id, nodes.failed_over, 0, {}, {}};
  }
  const int remaining = z.capacity - z.sold_count - z.held_count;
  if (quantity <= 0 || quantity > remaining) {
    return {false, "STANDING_SOLD_OUT", "", nodes.active->id, nodes.failed_over, 0, {}, {}};
  }

  z.held_count += quantity;
  HoldRecord h;
  h.hold_id = "HLD-" + OpenSslEd25519Signer::random_hex(6);
  h.event_id = event_id;
  h.zone_id = zone_id;
  h.user_id = user_id;
  h.kind = domain::ZoneKind::Standing;
  h.quantity = quantity;
  h.expires_at_ms = now + ttl_sec * 1000;

  nodes.active->holds[h.hold_id] = h;
  hold_to_zone_[h.hold_id] = zone_id;
  mirror_sync_locked(nodes.mirror, z, &h, nullptr);

  return {true, "", h.hold_id, nodes.active->id, nodes.failed_over, h.expires_at_ms, {}, {}};
}

bool ZonePartitionedSeatGrid::extend_hold(const std::string& hold_id, int64_t extra_sec) {
  std::lock_guard<std::mutex> lock(mu_);
  auto hzit = hold_to_zone_.find(hold_id);
  if (hzit == hold_to_zone_.end()) return false;
  auto nodes = resolve_nodes_locked(hzit->second);
  auto hit = nodes.active->holds.find(hold_id);
  if (hit == nodes.active->holds.end()) return false;
  hit->second.expires_at_ms = clock_.now_ms() + extra_sec * 1000;
  mirror_sync_locked(nodes.mirror, nodes.active->zones.at(hzit->second), &hit->second, nullptr);
  return true;
}

int ZonePartitionedSeatGrid::count_user_active_holds(const std::string& event_id, const std::string& user_id) const {
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t now = clock_.now_ms();
  int total = 0;
  auto eit = event_zones_.find(event_id);
  if (eit == event_zones_.end()) return 0;
  for (const auto& z_id : eit->second) {
    const auto nodes = resolve_nodes_const_locked(z_id);
    for (const auto& [hid, h] : nodes.active->holds) {
      if (h.zone_id == z_id && h.user_id == user_id && h.expires_at_ms > now) {
        total += h.quantity;
      }
    }
  }
  return total;
}

void ZonePartitionedSeatGrid::confirm_hold(const std::string& hold_id) {
  std::lock_guard<std::mutex> lock(mu_);
  auto hzit = hold_to_zone_.find(hold_id);
  if (hzit == hold_to_zone_.end()) return;
  const std::string zone_id = hzit->second;
  auto nodes = resolve_nodes_locked(zone_id);
  auto hit = nodes.active->holds.find(hold_id);
  if (hit == nodes.active->holds.end()) return;

  const auto h = hit->second;
  auto& z = nodes.active->zones.at(zone_id);
  if (h.kind == domain::ZoneKind::Seated) {
    for (const auto& sid : h.seat_ids) z.seats[sid] = domain::SeatStatus::Sold;
    z.held_count = std::max(0, z.held_count - h.quantity);
    z.sold_count += h.quantity;
  } else {
    z.held_count = std::max(0, z.held_count - h.quantity);
    z.sold_count += h.quantity;
  }
  nodes.active->holds.erase(hold_id);
  hold_to_zone_.erase(hold_id);
  mirror_sync_locked(nodes.mirror, z, nullptr, &hold_id);
}

void ZonePartitionedSeatGrid::release_hold(const std::string& hold_id) {
  std::lock_guard<std::mutex> lock(mu_);
  auto hzit = hold_to_zone_.find(hold_id);
  if (hzit == hold_to_zone_.end()) return;
  const std::string zone_id = hzit->second;
  auto nodes = resolve_nodes_locked(zone_id);
  auto hit = nodes.active->holds.find(hold_id);
  if (hit == nodes.active->holds.end()) return;

  const auto h = hit->second;
  auto& z = nodes.active->zones.at(zone_id);
  if (h.kind == domain::ZoneKind::Seated) {
    for (const auto& sid : h.seat_ids) {
      if (z.seats[sid] == domain::SeatStatus::Held) z.seats[sid] = domain::SeatStatus::Free;
    }
  }
  z.held_count = std::max(0, z.held_count - h.quantity);
  nodes.active->holds.erase(hold_id);
  hold_to_zone_.erase(hold_id);
  mirror_sync_locked(nodes.mirror, z, nullptr, &hold_id);
}

int ZonePartitionedSeatGrid::expire_holds() {
  std::lock_guard<std::mutex> lock(mu_);
  const int64_t now = clock_.now_ms();
  const size_t before = hold_to_zone_.size();
  for (const auto& [zone_id, route] : routing_) {
    auto nodes = resolve_nodes_locked(zone_id);
    expire_zone_holds_locked(*nodes.active, nodes.mirror, zone_id, now);
  }
  return static_cast<int>(before - hold_to_zone_.size());
}

void ZonePartitionedSeatGrid::kill_pu(const std::string& pu_id) {
  std::lock_guard<std::mutex> lock(mu_);
  for (auto& pu : pus_) {
    if (pu.id == pu_id) pu.alive = false;
  }
}

void ZonePartitionedSeatGrid::revive_pu(const std::string& pu_id) {
  std::lock_guard<std::mutex> lock(mu_);
  ProcessingUnit* target = nullptr;
  ProcessingUnit* peer = nullptr;
  for (auto& pu : pus_) {
    if (pu.id == pu_id) target = &pu;
    else peer = &pu;
  }
  if (!target) return;
  if (peer && peer->alive) {
    target->zones = peer->zones;
    target->holds = peer->holds;
  }
  target->alive = true;
}

} // namespace vtix::infra
