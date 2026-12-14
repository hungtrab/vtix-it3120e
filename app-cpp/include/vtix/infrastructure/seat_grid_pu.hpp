#pragma once

#include <array>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "vtix/domain/ports.hpp"

namespace vtix::infra {

/**
 * Space-Based Zone-Partitioned Processing Unit Grid (SeatGridPort — ADR-003).
 * - PU-1 owns partition 0 (even zones) + standby mirror for partition 1.
 * - PU-2 owns partition 1 (odd zones)  + standby mirror for partition 0.
 * - Thread-safe under high-concurrency std::thread load; supports live PU-1 crash & failover (C12).
 */
class ZonePartitionedSeatGrid final : public domain::SeatGridPort {
 public:
  explicit ZonePartitionedSeatGrid(const domain::ClockPort& clock);

  void load_event(const domain::Event& event) override;
  void hydrate_sold_tickets(const std::vector<domain::Ticket>& tickets) override;
  std::vector<domain::ZoneAvailability> get_event_availability(const std::string& event_id) const override;

  domain::HoldResult atomic_hold_seats(const std::string& event_id, const std::string& zone_id,
                                       const std::string& user_id, const std::vector<std::string>& seat_ids,
                                       int64_t ttl_sec) override;
  domain::HoldResult atomic_hold_standing(const std::string& event_id, const std::string& zone_id,
                                          const std::string& user_id, int quantity, int64_t ttl_sec) override;
  bool extend_hold(const std::string& hold_id, int64_t extra_sec) override;
  int count_user_active_holds(const std::string& event_id, const std::string& user_id) const override;
  void confirm_hold(const std::string& hold_id) override;
  void release_hold(const std::string& hold_id) override;
  int expire_holds() override;

  void kill_pu(const std::string& pu_id) override;
  void revive_pu(const std::string& pu_id) override;

 private:
  struct HoldRecord {
    std::string hold_id;
    std::string event_id;
    std::string zone_id;
    std::string user_id;
    domain::ZoneKind kind = domain::ZoneKind::Seated;
    std::vector<std::string> seat_ids;
    int quantity = 0;
    int64_t expires_at_ms = 0;
  };

  struct ZoneState {
    std::string zone_id;
    std::string event_id;
    std::string name;
    domain::ZoneKind kind = domain::ZoneKind::Seated;
    int64_t price = 0;
    int capacity = 0;
    int held_count = 0;
    int sold_count = 0;
    std::unordered_map<std::string, domain::SeatStatus> seats;
    std::vector<std::string> seat_order;
  };

  struct ProcessingUnit {
    std::string id;
    bool alive = true;
    std::unordered_map<std::string, ZoneState> zones;
    std::unordered_map<std::string, HoldRecord> holds;
  };

  struct ZoneRoute {
    size_t primary_idx = 0;
    size_t standby_idx = 1;
    std::string event_id;
  };

  struct ActiveNodes {
    ProcessingUnit* active = nullptr;
    ProcessingUnit* mirror = nullptr;
    bool failed_over = false;
  };

  ActiveNodes resolve_nodes_locked(const std::string& zone_id);
  ActiveNodes resolve_nodes_const_locked(const std::string& zone_id) const;
  void expire_zone_holds_locked(ProcessingUnit& active, ProcessingUnit* mirror, const std::string& zone_id, int64_t now);
  void mirror_sync_locked(ProcessingUnit* mirror, const ZoneState& z, const HoldRecord* upsert_hold,
                          const std::string* delete_hold_id);

  const domain::ClockPort& clock_;
  mutable std::mutex mu_;
  std::array<ProcessingUnit, 2> pus_;
  std::unordered_map<std::string, ZoneRoute> routing_;
  std::unordered_map<std::string, std::vector<std::string>> event_zones_;
  std::unordered_map<std::string, std::string> hold_to_zone_;
};

} // namespace vtix::infra
