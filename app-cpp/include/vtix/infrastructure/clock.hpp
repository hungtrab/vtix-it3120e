#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>

#include "vtix/domain/ports.hpp"

namespace vtix::infra {

class SystemClock final : public domain::ClockPort {
 public:
  explicit SystemClock(int64_t initial_offset_ms = 0) : offset_ms_(initial_offset_ms) {}

  int64_t now_ms() const override {
    using namespace std::chrono;
    const auto base = duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
    return base + offset_ms_.load(std::memory_order_relaxed);
  }

  void advance_seconds(int64_t sec) {
    offset_ms_.fetch_add(sec * 1000, std::memory_order_relaxed);
  }

 private:
  std::atomic<int64_t> offset_ms_;
};

} // namespace vtix::infra
