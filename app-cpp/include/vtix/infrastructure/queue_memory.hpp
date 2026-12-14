#pragma once

#include <algorithm>
#include <mutex>
#include <random>
#include <unordered_map>
#include <unordered_set>

#include "vtix/domain/ports.hpp"
#include "vtix/infrastructure/crypto_signer.hpp"

namespace vtix::infra {

/**
 * Thread-safe Virtual Waiting Room adapter (QueueStorePort).
 * Enforces BR-01 (Fisher-Yates pre-queue shuffle), BR-02 (1 slot per userId),
 * BR-03 (5-min disconnect grace window), and BR-04 (single-use HMAC token jti).
 */
class InMemoryQueueAdapter final : public domain::QueueStorePort {
 public:
  InMemoryQueueAdapter(const domain::ClockPort& clock, const domain::TicketSignerPort& signer)
      : clock_(clock), signer_(signer) {}

  domain::QueueEntry join_queue(const std::string& event_id, const std::string& user_id, bool is_pre_queue) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto& q = queues_[event_id];
    const int64_t now = clock_.now_ms();

    // BR-02 / C02: Deduplicate multiple browser tabs to 1 slot per (eventId, userId)
    auto it = q.by_user.find(user_id);
    if (it != q.by_user.end() && it->second.status != domain::QueueStatus::Expired) {
      it->second.last_seen_ms = now;
      return it->second;
    }

    domain::QueueEntry entry;
    entry.event_id = event_id;
    entry.user_id = user_id;
    entry.last_seen_ms = now;
    entry.status = is_pre_queue ? domain::QueueStatus::PreQueue : domain::QueueStatus::Queued;
    entry.rank = static_cast<int>(q.order.size()) + 1;
    q.order.push_back(user_id);
    q.by_user[user_id] = entry;
    return entry;
  }

  bool heartbeat(const std::string& event_id, const std::string& user_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto qit = queues_.find(event_id);
    if (qit == queues_.end()) return false;
    auto uit = qit->second.by_user.find(user_id);
    if (uit == qit->second.by_user.end() || uit->second.status == domain::QueueStatus::Expired) return false;
    uit->second.last_seen_ms = clock_.now_ms();
    return true;
  }

  // BR-01 / C01: Fair Fisher-Yates randomization at sale open
  void shuffle_pre_queue(const std::string& event_id, uint64_t seed) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto qit = queues_.find(event_id);
    if (qit == queues_.end()) return;
    auto& q = qit->second;

    std::mt19937_64 rng(seed);
    for (size_t i = q.order.size(); i > 1; --i) {
      std::uniform_int_distribution<size_t> dist(0, i - 1);
      std::swap(q.order[i - 1], q.order[dist(rng)]);
    }
    int rank = 1;
    for (const auto& uid : q.order) {
      auto& e = q.by_user[uid];
      if (e.status == domain::QueueStatus::PreQueue) e.status = domain::QueueStatus::Queued;
      e.rank = rank++;
    }
  }

  std::vector<domain::QueueEntry> admit_next_batch(const std::string& event_id, int count) override {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<domain::QueueEntry> admitted;
    auto qit = queues_.find(event_id);
    if (qit == queues_.end()) return admitted;

    const int64_t now = clock_.now_ms();
    auto& q = qit->second;
    for (const auto& uid : q.order) {
      if (static_cast<int>(admitted.size()) >= count) break;
      auto& e = q.by_user[uid];
      if (e.status != domain::QueueStatus::Queued) continue;

      if (now - e.last_seen_ms > domain::Constants::QUEUE_GRACE_SEC * 1000) {
        e.status = domain::QueueStatus::Expired;
        continue;
      }

      e.status = domain::QueueStatus::Admitted;
      e.token_jti = "JTI-" + OpenSslEd25519Signer::random_hex(6);
      e.admission_token = signer_.sign_admission_token({
          e.token_jti,
          e.user_id,
          e.event_id,
          now + domain::Constants::ADMISSION_TOKEN_SEC * 1000,
      });
      admitted.push_back(e);
    }
    return admitted;
  }

  std::optional<domain::QueueEntry> get_status(const std::string& event_id, const std::string& user_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto qit = queues_.find(event_id);
    if (qit == queues_.end()) return std::nullopt;
    auto uit = qit->second.by_user.find(user_id);
    if (uit == qit->second.by_user.end()) return std::nullopt;
    return uit->second;
  }

  // BR-04 / C05: Single-use jti anti-replay
  bool consume_token_once(const std::string& jti, const std::string& user_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    const std::string key = jti + ":" + user_id;
    if (consumed_jtis_.count(key) > 0) return false;
    consumed_jtis_.insert(key);
    return true;
  }

  // BR-03 / C04: Expire disconnected users after 5-minute grace window
  int expire_stale_disconnected(const std::string& event_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto qit = queues_.find(event_id);
    if (qit == queues_.end()) return 0;
    const int64_t now = clock_.now_ms();
    int expired = 0;
    for (auto& [uid, e] : qit->second.by_user) {
      if ((e.status == domain::QueueStatus::PreQueue || e.status == domain::QueueStatus::Queued) &&
          (now - e.last_seen_ms > domain::Constants::QUEUE_GRACE_SEC * 1000)) {
        e.status = domain::QueueStatus::Expired;
        ++expired;
      }
    }
    return expired;
  }

 private:
  struct EventQueue {
    std::vector<std::string> order;
    std::unordered_map<std::string, domain::QueueEntry> by_user;
  };

  const domain::ClockPort& clock_;
  const domain::TicketSignerPort& signer_;
  mutable std::mutex mu_;
  std::unordered_map<std::string, EventQueue> queues_;
  std::unordered_set<std::string> consumed_jtis_;
};

} // namespace vtix::infra
