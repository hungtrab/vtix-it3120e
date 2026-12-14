#include "vtix/infrastructure/crypto_signer.hpp"

#include <openssl/bio.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/pem.h>
#include <openssl/rand.h>

#include <array>
#include <cstring>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <vector>

namespace vtix::infra {
namespace {

struct EvpPkeyDeleter {
  void operator()(EVP_PKEY* p) const { EVP_PKEY_free(p); }
};
struct EvpPkeyCtxDeleter {
  void operator()(EVP_PKEY_CTX* p) const { EVP_PKEY_CTX_free(p); }
};
struct EvpMdCtxDeleter {
  void operator()(EVP_MD_CTX* p) const { EVP_MD_CTX_free(p); }
};
struct BioDeleter {
  void operator()(BIO* p) const { BIO_free(p); }
};

using UniquePkey = std::unique_ptr<EVP_PKEY, EvpPkeyDeleter>;
using UniquePkeyCtx = std::unique_ptr<EVP_PKEY_CTX, EvpPkeyCtxDeleter>;
using UniqueMdCtx = std::unique_ptr<EVP_MD_CTX, EvpMdCtxDeleter>;
using UniqueBio = std::unique_ptr<BIO, BioDeleter>;

constexpr char B64_TABLE[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

std::string b64url_encode(const uint8_t* data, size_t len) {
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) v |= static_cast<uint32_t>(data[i + 2]);
    out.push_back(B64_TABLE[(v >> 18) & 0x3F]);
    out.push_back(B64_TABLE[(v >> 12) & 0x3F]);
    if (i + 1 < len) out.push_back(B64_TABLE[(v >> 6) & 0x3F]);
    if (i + 2 < len) out.push_back(B64_TABLE[v & 0x3F]);
  }
  return out;
}

std::string b64url_encode_str(const std::string& s) {
  return b64url_encode(reinterpret_cast<const uint8_t*>(s.data()), s.size());
}

bool b64url_decode(const std::string& in, std::vector<uint8_t>& out) {
  static const auto decode_char = [](unsigned char c) -> int {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-' || c == '+') return 62;
    if (c == '_' || c == '/') return 63;
    return -1;
  };
  out.clear();
  uint32_t buf = 0;
  int bits = 0;
  for (unsigned char c : in) {
    if (c == '=') break;
    int val = decode_char(c);
    if (val < 0) return false;
    buf = (buf << 6) | static_cast<uint32_t>(val);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push_back(static_cast<uint8_t>((buf >> bits) & 0xFF));
    }
  }
  // Strict canonical RFC 4648 §3.5 check: remaining padding bits must be zero
  if (bits > 0 && (buf & ((1u << bits) - 1u)) != 0) return false;
  return true;
}

std::vector<std::string> split_char(const std::string& s, char delim) {
  std::vector<std::string> parts;
  std::stringstream ss(s);
  std::string item;
  while (std::getline(ss, item, delim)) parts.push_back(item);
  return parts;
}

std::string hmac_sha256_b64url(const std::string& secret, const std::string& data) {
  std::array<uint8_t, EVP_MAX_MD_SIZE> mac{};
  unsigned int mac_len = 0;
  HMAC(EVP_sha256(), secret.data(), static_cast<int>(secret.size()),
       reinterpret_cast<const uint8_t*>(data.data()), data.size(), mac.data(), &mac_len);
  return b64url_encode(mac.data(), mac_len);
}

} // namespace

struct OpenSslEd25519Signer::Impl {
  UniquePkey keypair;
  std::string pub_pem;
  std::string hmac_secret;
};

OpenSslEd25519Signer::OpenSslEd25519Signer(std::string hmac_secret)
    : impl_(std::make_unique<Impl>()) {
  impl_->hmac_secret = std::move(hmac_secret);

  UniquePkeyCtx pctx(EVP_PKEY_CTX_new_id(EVP_PKEY_ED25519, nullptr));
  if (!pctx || EVP_PKEY_keygen_init(pctx.get()) <= 0) {
    throw std::runtime_error("Failed to initialize OpenSSL Ed25519 keygen");
  }
  EVP_PKEY* raw_key = nullptr;
  if (EVP_PKEY_keygen(pctx.get(), &raw_key) <= 0 || !raw_key) {
    throw std::runtime_error("Failed to generate Ed25519 keypair");
  }
  impl_->keypair.reset(raw_key);

  UniqueBio bio(BIO_new(BIO_s_mem()));
  if (!bio || PEM_write_bio_PUBKEY(bio.get(), impl_->keypair.get()) != 1) {
    throw std::runtime_error("Failed to export Ed25519 public key PEM");
  }
  char* mem_ptr = nullptr;
  const long mem_len = BIO_get_mem_data(bio.get(), &mem_ptr);
  impl_->pub_pem.assign(mem_ptr, static_cast<size_t>(mem_len));
}

OpenSslEd25519Signer::~OpenSslEd25519Signer() = default;

std::string OpenSslEd25519Signer::public_key_pem() const {
  return impl_->pub_pem;
}

std::string OpenSslEd25519Signer::sign_ticket(const domain::TicketClaims& c) const {
  // Compact pipe-delimited payload matching claim fields (ticketId|eventId|zoneId|seatLabel|qrVersion)
  const std::string raw = c.ticket_id + "|" + c.event_id + "|" + c.zone_id + "|" + c.seat_label + "|" +
                          std::to_string(c.qr_version);
  const std::string body = b64url_encode_str(raw);

  UniqueMdCtx md_ctx(EVP_MD_CTX_new());
  if (!md_ctx || EVP_DigestSignInit(md_ctx.get(), nullptr, nullptr, nullptr, impl_->keypair.get()) != 1) {
    throw std::runtime_error("Ed25519 DigestSignInit failed");
  }
  size_t sig_len = 64;
  std::array<uint8_t, 64> sig{};
  if (EVP_DigestSign(md_ctx.get(), sig.data(), &sig_len,
                     reinterpret_cast<const uint8_t*>(body.data()), body.size()) != 1) {
    throw std::runtime_error("Ed25519 DigestSign failed");
  }
  return "VTIX1." + body + "." + b64url_encode(sig.data(), sig_len);
}

domain::TicketVerifyResult OpenSslEd25519Signer::verify_ticket(const std::string& signed_payload,
                                                               const std::string& override_pub_pem) const {
  domain::TicketVerifyResult res;
  const auto parts = split_char(signed_payload, '.');
  if (parts.size() != 3 || parts[0] != "VTIX1") {
    res.reason = "Invalid QR format";
    return res;
  }

  std::vector<uint8_t> sig_bytes;
  if (!b64url_decode(parts[2], sig_bytes) || sig_bytes.size() != 64) {
    res.reason = "Malformed Ed25519 signature";
    return res;
  }

  UniquePkey custom_pub;
  EVP_PKEY* verify_key = impl_->keypair.get();
  if (!override_pub_pem.empty()) {
    UniqueBio bio(BIO_new_mem_buf(override_pub_pem.data(), static_cast<int>(override_pub_pem.size())));
    custom_pub.reset(PEM_read_bio_PUBKEY(bio.get(), nullptr, nullptr, nullptr));
    if (!custom_pub) {
      res.reason = "Invalid Ed25519 public key PEM";
      return res;
    }
    verify_key = custom_pub.get();
  }

  UniqueMdCtx md_ctx(EVP_MD_CTX_new());
  if (!md_ctx || EVP_DigestVerifyInit(md_ctx.get(), nullptr, nullptr, nullptr, verify_key) != 1) {
    res.reason = "Ed25519 verify init failed";
    return res;
  }
  const int ok = EVP_DigestVerify(md_ctx.get(), sig_bytes.data(), sig_bytes.size(),
                                  reinterpret_cast<const uint8_t*>(parts[1].data()), parts[1].size());
  if (ok != 1) {
    res.reason = "Invalid Ed25519 signature";
    return res;
  }

  std::vector<uint8_t> raw_bytes;
  if (!b64url_decode(parts[1], raw_bytes)) {
    res.reason = "Corrupted claims encoding";
    return res;
  }
  const std::string raw(raw_bytes.begin(), raw_bytes.end());
  const auto fields = split_char(raw, '|');
  if (fields.size() != 5) {
    res.reason = "Invalid claim structure";
    return res;
  }

  try {
    res.claims.ticket_id = fields[0];
    res.claims.event_id = fields[1];
    res.claims.zone_id = fields[2];
    res.claims.seat_label = fields[3];
    res.claims.qr_version = std::stoi(fields[4]);
    res.valid = true;
  } catch (...) {
    res.reason = "Invalid qrVersion field";
  }
  return res;
}

std::string OpenSslEd25519Signer::sign_admission_token(const domain::AdmissionTokenClaims& c) const {
  const std::string raw = c.jti + "|" + c.user_id + "|" + c.event_id + "|" + std::to_string(c.expires_at_ms);
  const std::string body = b64url_encode_str(raw);
  const std::string mac = hmac_sha256_b64url(impl_->hmac_secret, body);
  return "VTIXQ1." + body + "." + mac;
}

domain::AdmissionVerifyResult OpenSslEd25519Signer::verify_admission_token(const std::string& token,
                                                                           int64_t now_ms) const {
  domain::AdmissionVerifyResult res;
  const auto parts = split_char(token, '.');
  if (parts.size() != 3 || parts[0] != "VTIXQ1") {
    res.reason = "INVALID_TOKEN_FORMAT";
    return res;
  }
  const std::string expected = hmac_sha256_b64url(impl_->hmac_secret, parts[1]);
  if (expected.size() != parts[2].size() ||
      CRYPTO_memcmp(expected.data(), parts[2].data(), expected.size()) != 0) {
    res.reason = "INVALID_TOKEN_SIGNATURE";
    return res;
  }
  std::vector<uint8_t> raw_bytes;
  if (!b64url_decode(parts[1], raw_bytes)) {
    res.reason = "INVALID_TOKEN_BODY";
    return res;
  }
  const std::string raw(raw_bytes.begin(), raw_bytes.end());
  const auto fields = split_char(raw, '|');
  if (fields.size() != 4) {
    res.reason = "INVALID_TOKEN_CLAIMS";
    return res;
  }
  try {
    res.claims.jti = fields[0];
    res.claims.user_id = fields[1];
    res.claims.event_id = fields[2];
    res.claims.expires_at_ms = std::stoll(fields[3]);
    if (now_ms > res.claims.expires_at_ms) {
      res.reason = "TOKEN_EXPIRED";
      return res;
    }
    res.valid = true;
  } catch (...) {
    res.reason = "INVALID_TOKEN_EXP";
  }
  return res;
}

std::string OpenSslEd25519Signer::random_hex(size_t bytes) {
  std::vector<uint8_t> buf(bytes);
  RAND_bytes(buf.data(), static_cast<int>(buf.size()));
  std::ostringstream oss;
  oss << std::uppercase << std::hex << std::setfill('0');
  for (uint8_t b : buf) oss << std::setw(2) << static_cast<int>(b);
  return oss.str();
}

} // namespace vtix::infra
