# VTix — Hướng dẫn chạy Local, Deploy Cloud (Oracle Cloud / GCP / Homecoming) & Thanh toán QR Thật

## 1. Chạy nhanh trên máy local (0 cài đặt npm, Node >= 22.13)

```bash
cd app
node src/main.js
```

* **Website khách hàng (Public — kiểu Ticketbox):** `http://localhost:3000`
* **Website soát vé nội bộ (Internal Staff Only — Camera QR + Offline):** `http://localhost:3001`
  * Staff Key mặc định: `vtix-staff-internal-2026`
* **Chạy kiểm thử tự động (26 tests):** `node --test app/test/*.test.js`
* **Chạy Load Test 2.000 người tranh 100 ghế:** `node app/load_test.js --users 2000 --seats 100`

---

## 2. Kích hoạt Thanh toán VietQR / VNPay-QR TRỪ TIỀN THẬT (2.000đ/vé)

1. Tạo tài khoản miễn phí tại **[sepay.vn](https://sepay.vn)** (hoặc PayOS) và liên kết tài khoản ngân hàng cá nhân (MB, ACB, TPBank, Vietcombank...).
2. Cấu hình **Webhook** trên SePay trỏ về server VTix Public:
   * URL: `https://<your-public-domain>/api/webhooks/sepay`
   * Kiểu xác thực: `API Key` → đặt trùng biến `SEPAY_WEBHOOK_API_KEY`.
3. Điền biến môi trường trước khi chạy (hoặc tạo file `app/.env`):

```env
VTIX_PAYMENT_GATEWAY=vietqr_sepay
VIETQR_BANK_CODE=MB
VIETQR_ACCOUNT_NO=<SO_TAI_KHOAN_CUA_BAN>
VIETQR_ACCOUNT_NAME=<TEN_CHU_TAI_KHOAN>
SEPAY_WEBHOOK_API_KEY=<API_KEY_DAT_TREN_SEPAY>
VTIX_STAFF_KEY=<MAT_KHAU_NHAN_VIEN_CONG>
# Purelymail SMTP (gửi email chào mừng & xác nhận vé QR thật!)
SMTP_HOST=smtp.purelymail.com
SMTP_PORT=465
SMTP_USER=<EMAIL_PURELYMAIL_CUA_BAN>
SMTP_PASS=<APP_PASSWORD_PURELYMAIL>
SMTP_FROM="VTix Events <<EMAIL_PURELYMAIL_CUA_BAN>>"
```

4. Mở web khách (`:3000`) → chọn sự kiện **VTix Live Showcase 2026 (2.000đ)** → chọn ghế → **Tạo mã QR thanh toán** → dùng app Ngân hàng / quét VNPay-QR chuyển **2.000đ thật** → sau 2–5 giây SePay gửi webhook về, VTix tự động xuất **vé QR ký Ed25519 thật**!
5. Dùng điện thoại nhân viên mở **Website nội bộ (`:3001` qua HTTPS)** → bật **Camera quét QR thật** → giơ camera quét màn hình vé của khách!

> **Lưu ý camera điện thoại:** Trình duyệt di động chỉ cho phép bật camera (`getUserMedia`) khi trang web chạy qua **HTTPS** (hoặc `localhost`). Khi deploy lên Oracle Cloud / GCP / Tailscale Funnel có HTTPS là quét camera thật mượt ngay.

---

## 3. Deploy lên Oracle Cloud (ARM64 Ampere A1) hoặc GCP Singapore (AMD64) hoặc Homecoming

```bash
cd app
cp .env.example .env   # hoặc tạo .env như mục 2
docker compose up -d --build
```

* **Cách ly mạng Public vs Internal:**
  * Public Customer Site nghe ở `0.0.0.0:18080` → gắn reverse proxy Caddy/Nginx/Cloudflare HTTPS public cho khách + SePay webhook.
  * Internal Gate Scanner mặc định chỉ bind `127.0.0.1:18081` → chỉ mở qua **Tailscale / VPN** hoặc subdomain nội bộ có mật khẩu/mTLS cho nhân viên cổng!
