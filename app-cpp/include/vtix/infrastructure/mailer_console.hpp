#pragma once

#include <mutex>
#include <string>
#include <vector>

#include "vtix/domain/ports.hpp"

namespace vtix::infra {

struct SentMail {
  std::string to;
  std::string subject;
  std::string text;
};

class InMemoryEmailAdapter final : public domain::EmailServicePort {
 public:
  domain::MailResult send_mail(const std::string& to, const std::string& subject, const std::string& text) override {
    std::lock_guard<std::mutex> lock(mu_);
    sent_.push_back({to, subject, text});
    return {true, "in_memory_log"};
  }

  size_t sent_count() const {
    std::lock_guard<std::mutex> lock(mu_);
    return sent_.size();
  }

 private:
  mutable std::mutex mu_;
  std::vector<SentMail> sent_;
};

} // namespace vtix::infra
