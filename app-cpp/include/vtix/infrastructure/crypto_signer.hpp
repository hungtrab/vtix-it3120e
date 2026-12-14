#pragma once

#include <memory>
#include <string>

#include "vtix/domain/ports.hpp"

namespace vtix::infra {

/**
 * Real RFC 8032 Ed25519 Ticket QR Signer + HMAC-SHA256 Admission Token Signer
 * backed by OpenSSL EVP API (zero custom crypto).
 * Emits the exact same `VTIX1.<b64url_claims>.<b64url_ed25519_sig>` format as Node.js!
 */
class OpenSslEd25519Signer final : public domain::TicketSignerPort {
 public:
  explicit OpenSslEd25519Signer(std::string hmac_secret = "vtix-cpp-hmac-secret-2026");
  ~OpenSslEd25519Signer() override;

  OpenSslEd25519Signer(const OpenSslEd25519Signer&) = delete;
  OpenSslEd25519Signer& operator=(const OpenSslEd25519Signer&) = delete;

  std::string public_key_pem() const override;
  std::string sign_ticket(const domain::TicketClaims& claims) const override;
  domain::TicketVerifyResult verify_ticket(const std::string& signed_payload,
                                           const std::string& override_pub_pem = "") const override;
  std::string sign_admission_token(const domain::AdmissionTokenClaims& claims) const override;
  domain::AdmissionVerifyResult verify_admission_token(const std::string& token, int64_t now_ms) const override;

  static std::string random_hex(size_t bytes);

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

} // namespace vtix::infra
