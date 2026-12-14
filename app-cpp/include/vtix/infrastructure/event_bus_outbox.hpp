#pragma once

#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "vtix/domain/ports.hpp"
#include "vtix/infrastructure/crypto_signer.hpp"

namespace vtix::infra {

/**
 * Transactional Outbox EventBusPort adapter (ADR-004, C18).
 * Guarantees at-least-once delivery with idempotent consumer deduplication via processed_events.
 */
class OutboxEventBus final : public domain::EventBusPort {
 public:
  OutboxEventBus(domain::OrderRepositoryPort& repo, const domain::ClockPort& clock)
      : repo_(repo), clock_(clock) {}

  void subscribe(const std::string& topic, const std::string& consumer_name, Handler handler) override {
    std::lock_guard<std::mutex> lock(mu_);
    subs_[topic].push_back({consumer_name, std::move(handler)});
  }

  void publish(const std::string& topic, const std::string& payload) override {
    repo_.enqueue_outbox({"OUT-" + OpenSslEd25519Signer::random_hex(4), topic, payload, false, clock_.now_ms()});
  }

  int dispatch_pending_outbox() override {
    const auto pending = repo_.fetch_pending_outbox();
    int dispatched = 0;
    for (const auto& evt : pending) {
      std::vector<Sub> matching;
      {
        std::lock_guard<std::mutex> lock(mu_);
        auto it = subs_.find(evt.topic);
        if (it != subs_.end()) matching = it->second;
      }
      for (const auto& sub : matching) {
        if (repo_.mark_event_processed_idempotent(sub.consumer, evt.id)) {
          sub.handler(evt.payload);
        }
      }
      repo_.mark_outbox_dispatched(evt.id);
      ++dispatched;
    }
    return dispatched;
  }

 private:
  struct Sub {
    std::string consumer;
    Handler handler;
  };

  domain::OrderRepositoryPort& repo_;
  const domain::ClockPort& clock_;
  mutable std::mutex mu_;
  std::unordered_map<std::string, std::vector<Sub>> subs_;
};

} // namespace vtix::infra
