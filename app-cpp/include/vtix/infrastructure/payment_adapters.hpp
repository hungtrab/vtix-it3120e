#pragma once

#include <cctype>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "vtix/domain/ports.hpp"
#include "vtix/infrastructure/crypto_signer.hpp"

namespace vtix::infra {

/**
 * VietQR + SePay PaymentGatewayPort adapter (mirrors VietQRSePayAdapter in Node.js).
 */
class VietQRSePayAdapter final : public domain::PaymentGatewayPort {
 public:
  VietQRSePayAdapter(std::string bank_id = "VCB", std::string account_no = "1031523919",
                     std::string account_name = "VTIX EVENT", std::string api_key = "vtix-sepay-dev-key")
      : bank_id_(std::move(bank_id)),
        account_no_(std::move(account_no)),
        account_name_(std::move(account_name)),
        api_key_(std::move(api_key)) {}

  std::string name() const override { return "vietqr_sepay"; }

  domain::QrPaymentSession create_qr_payment(const std::string& order_id, int64_t amount_vnd,
                                             const std::string& memo) override {
    const std::string content = memo.empty() ? ("VTIX " + order_id) : memo;
    const std::string url = "https://img.vietqr.io/image/" + bank_id_ + "-" + account_no_ +
                            "-compact2.png?amount=" + std::to_string(amount_vnd) + "&addInfo=" + content;
    return {name(), order_id, amount_vnd, content, url};
  }

  domain::VerifiedWebhook verify_webhook(const std::map<std::string, std::string>& headers,
                                         const std::map<std::string, std::string>& body) override {
    domain::VerifiedWebhook out;
    auto auth_it = headers.find("authorization");
    if (auth_it == headers.end() || auth_it->second != ("Apikey " + api_key_)) {
      return out;
    }
    auto content_it = body.find("content");
    if (content_it == body.end()) return out;

    // Match case-insensitive "ORD" + 8 hex digits without heavy <regex>
    const std::string& text = content_it->second;
    std::string matched_order;
    for (size_t i = 0; i + 11 <= text.size(); ++i) {
      if ((text[i] == 'O' || text[i] == 'o') && (text[i + 1] == 'R' || text[i + 1] == 'r') &&
          (text[i + 2] == 'D' || text[i + 2] == 'd')) {
        bool ok = true;
        for (size_t j = 3; j < 11; ++j) {
          if (!std::isxdigit(static_cast<unsigned char>(text[i + j]))) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matched_order = text.substr(i, 11);
          for (char& ch : matched_order) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
          break;
        }
      }
    }
    if (matched_order.empty()) return out;

    out.valid = true;
    out.order_id = matched_order;
    out.gateway_txn_id = body.count("referenceCode") ? body.at("referenceCode") : ("SEPAY-" + OpenSslEd25519Signer::random_hex(4));
    out.amount_vnd = body.count("transferAmount") ? std::stoll(body.at("transferAmount")) : 0;
    out.status = "PAID";
    return out;
  }

  std::optional<domain::VerifiedWebhook> query_transaction(const std::string&) override { return std::nullopt; }

  domain::RefundResult refund(const std::string& gateway_txn_id, int64_t amount_vnd, const std::string&) override {
    std::lock_guard<std::mutex> lock(mu_);
    domain::RefundResult r{true, "RF-" + OpenSslEd25519Signer::random_hex(4), gateway_txn_id, amount_vnd};
    refunds_.push_back(r);
    return r;
  }

 private:
  std::string bank_id_;
  std::string account_no_;
  std::string account_name_;
  std::string api_key_;
  std::mutex mu_;
  std::vector<domain::RefundResult> refunds_;
};

/**
 * Deterministic Chaos / Automated Test PaymentGatewayPort adapter (C13-C16).
 */
class FakePaymentAdapter final : public domain::PaymentGatewayPort {
 public:
  std::string name() const override { return "fake"; }

  domain::QrPaymentSession create_qr_payment(const std::string& order_id, int64_t amount_vnd,
                                             const std::string& memo) override {
    return {name(), order_id, amount_vnd, memo, "https://fake-qr.local/" + order_id};
  }

  void record_settled_for_reconciler(const std::string& order_id, const std::string& txn_id, int64_t amount_vnd) {
    std::lock_guard<std::mutex> lock(mu_);
    settled_[order_id] = {true, order_id, txn_id, amount_vnd, "PAID"};
  }

  domain::VerifiedWebhook verify_webhook(const std::map<std::string, std::string>&,
                                         const std::map<std::string, std::string>& body) override {
    domain::VerifiedWebhook out;
    if (!body.count("orderId") || !body.count("gatewayTxnId")) return out;
    out.valid = true;
    out.order_id = body.at("orderId");
    out.gateway_txn_id = body.at("gatewayTxnId");
    out.amount_vnd = body.count("amount") ? std::stoll(body.at("amount")) : 0;
    out.status = body.count("status") ? body.at("status") : "PAID";
    return out;
  }

  std::optional<domain::VerifiedWebhook> query_transaction(const std::string& order_id) override {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = settled_.find(order_id);
    if (it == settled_.end()) return std::nullopt;
    return it->second;
  }

  domain::RefundResult refund(const std::string& gateway_txn_id, int64_t amount_vnd, const std::string&) override {
    std::lock_guard<std::mutex> lock(mu_);
    domain::RefundResult r{true, "RF-" + OpenSslEd25519Signer::random_hex(4), gateway_txn_id, amount_vnd};
    refunds_.push_back(r);
    return r;
  }

  size_t refund_count() const {
    std::lock_guard<std::mutex> lock(mu_);
    return refunds_.size();
  }

 private:
  mutable std::mutex mu_;
  std::unordered_map<std::string, domain::VerifiedWebhook> settled_;
  std::vector<domain::RefundResult> refunds_;
};

} // namespace vtix::infra
