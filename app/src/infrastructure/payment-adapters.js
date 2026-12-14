'use strict';

const crypto = require('node:crypto');

/**
 * 3 Swappable PaymentGatewayPort Adapters (diagrams/14-design-class-ports.puml):
 * 1. VietQRSePayAdapter  -> Real-money VietQR / VNPay-QR bank transfer + SePay/PayOS webhook
 * 2. VNPayAdapter        -> Authentic VNPay HMAC-SHA512 checkout URL + IPN verification
 * 3. FakePaymentAdapter  -> Chaos/edge-case test simulator (approve/reject/late/dup/lost)
 */

class VietQRSePayAdapter {
  constructor(cfg = {}) {
    this.bankCode = cfg.bankCode || process.env.VIETQR_BANK_CODE || 'MB';
    this.accountNo = cfg.accountNo || process.env.VIETQR_ACCOUNT_NO || '0123456789';
    this.accountName = cfg.accountName || process.env.VIETQR_ACCOUNT_NAME || 'VTIX EVENT DEMO';
    this.webhookApiKey = cfg.webhookApiKey || process.env.SEPAY_WEBHOOK_API_KEY || 'vtix-sepay-dev-key';
    this.refunds = [];
    this.knownTxns = new Map();
  }

  getName() {
    return 'vietqr_sepay';
  }

  createQrPayment({ orderId, amountVnd, memo }) {
    const transferContent = memo || `VTIX ${orderId.replace(/[^A-Z0-9]/gi, '')}`;
    const qrImageUrl =
      `https://img.vietqr.io/image/${encodeURIComponent(this.bankCode)}-${encodeURIComponent(this.accountNo)}-compact2.png` +
      `?amount=${encodeURIComponent(amountVnd)}` +
      `&addInfo=${encodeURIComponent(transferContent)}` +
      `&accountName=${encodeURIComponent(this.accountName)}`;

    return {
      gateway: this.getName(),
      mode: 'REAL_MONEY_VIETQR',
      orderId,
      amountVnd,
      bankCode: this.bankCode,
      accountNo: this.accountNo,
      accountName: this.accountName,
      transferContent,
      qrImageUrl,
      instructions:
        'Mở ứng dụng Ngân hàng bất kỳ → Quét mã VietQR → Chuyển đúng số tiền và nội dung. Vé điện tử sẽ được gửi tự động trong vài giây.',
    };
  }

  /**
   * Compatible with SePay webhook payload:
   * Header: Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>
   * Body: { id, transferAmount, content, referenceCode, transferType: 'in' }
   */
  verifyWebhook(headers = {}, body = {}) {
    const auth = String(headers['authorization'] || headers['Authorization'] || '').trim();
    const expected = `apikey ${this.webhookApiKey}`;
    if (this.webhookApiKey && auth.toLowerCase() !== expected.toLowerCase()) {
      return { valid: false, reason: 'INVALID_SEPAY_APIKEY' };
    }
    if (body.transferType && body.transferType !== 'in') {
      return { valid: false, reason: 'NOT_INCOMING_TRANSFER' };
    }
    const content = String(body.content || body.description || '');
    // Match exact VTix orderId (ORD + 8 hex chars) even if a bank concatenates extra suffix text
    const match = content.match(/ORD[0-9A-F]{8}/i) || content.match(/ORD[A-Z0-9-]+/i);
    if (!match && !body.orderId) {
      return { valid: false, reason: 'ORDER_ID_NOT_FOUND_IN_MEMO' };
    }
    const orderId = (body.orderId || match[0]).toUpperCase();
    const gatewayTxnId = String(body.referenceCode || body.id || `SEPAY-${Date.now()}`);
    const amountVnd = Number(body.transferAmount || body.amount || 0);
    const verified = {
      valid: true,
      orderId,
      gatewayTxnId,
      amountVnd,
      status: 'PAID',
    };
    this.knownTxns.set(orderId, verified);
    return verified;
  }

  queryTransaction(orderId) {
    return this.knownTxns.get(orderId) || { status: 'PENDING', orderId };
  }

  refund({ gatewayTxnId, orderId, amountVnd, reason }) {
    const rec = {
      refundId: `RFD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      gateway: this.getName(),
      gatewayTxnId,
      orderId,
      amountVnd,
      reason,
      status: 'REFUND_QUEUED_BANK_TRANSFER',
    };
    this.refunds.push(rec);
    return rec;
  }
}

class VNPayAdapter {
  constructor(cfg = {}) {
    this.tmnCode = cfg.tmnCode || process.env.VNPAY_TMN_CODE || 'DEMO_TMN';
    this.hashSecret = cfg.hashSecret || process.env.VNPAY_HASH_SECRET || 'DEMO_VNPAY_SECRET_KEY';
    this.paymentUrl =
      cfg.paymentUrl || process.env.VNPAY_URL || 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
    this.returnUrl = cfg.returnUrl || process.env.VNPAY_RETURN_URL || 'http://localhost:3000/vnpay-return';
    this.knownTxns = new Map();
    this.refunds = [];
  }

  getName() {
    return 'vnpay';
  }

  _signParams(params) {
    const sortedKeys = Object.keys(params).sort();
    const signData = sortedKeys
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]).replace(/%20/g, '+')}`)
      .join('&');
    const secureHash = crypto.createHmac('sha512', this.hashSecret).update(signData, 'utf8').digest('hex');
    return { signData, secureHash };
  }

  createQrPayment({ orderId, amountVnd, memo, clientIp = '127.0.0.1', nowMs = Date.now() }) {
    const d = new Date(nowMs + 7 * 3600 * 1000); // ICT GMT+7
    const pad = (n) => String(n).padStart(2, '0');
    const createDate =
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;

    const params = {
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: this.tmnCode,
      vnp_Locale: 'vn',
      vnp_CurrCode: 'VND',
      vnp_TxnRef: orderId,
      vnp_OrderInfo: memo || `VTix payment ${orderId}`,
      vnp_OrderType: 'other',
      vnp_Amount: String(Math.round(amountVnd * 100)),
      vnp_ReturnUrl: this.returnUrl,
      vnp_IpAddr: clientIp,
      vnp_CreateDate: createDate,
    };
    const { signData, secureHash } = this._signParams(params);
    const payUrl = `${this.paymentUrl}?${signData}&vnp_SecureHash=${secureHash}`;
    return {
      gateway: this.getName(),
      mode: 'VNPAY_SIGNED_URL',
      orderId,
      amountVnd,
      payUrl,
      qrImageUrl: null,
      instructions: 'Chuyển hướng tới cổng thanh toán VNPay để quét mã QR hoặc thanh toán qua thẻ ngân hàng.',
    };
  }

  verifyWebhook(_headers, queryParams = {}) {
    const copy = { ...queryParams };
    const providedHash = copy.vnp_SecureHash;
    delete copy.vnp_SecureHash;
    delete copy.vnp_SecureHashType;
    const { secureHash } = this._signParams(copy);
    if (!providedHash || providedHash.toLowerCase() !== secureHash.toLowerCase()) {
      return { valid: false, reason: 'INVALID_VNPAY_SIGNATURE' };
    }
    const paid = copy.vnp_ResponseCode === '00';
    const verified = {
      valid: true,
      orderId: copy.vnp_TxnRef,
      gatewayTxnId: copy.vnp_TransactionNo || `VNP-${Date.now()}`,
      amountVnd: Math.round(Number(copy.vnp_Amount || 0) / 100),
      status: paid ? 'PAID' : 'FAILED',
    };
    if (paid) this.knownTxns.set(verified.orderId, verified);
    return verified;
  }

  queryTransaction(orderId) {
    return this.knownTxns.get(orderId) || { status: 'PENDING', orderId };
  }

  refund({ gatewayTxnId, orderId, amountVnd, reason }) {
    const rec = {
      refundId: `RFD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      gateway: this.getName(),
      gatewayTxnId,
      orderId,
      amountVnd,
      reason,
      status: 'REFUNDED',
    };
    this.refunds.push(rec);
    return rec;
  }
}

class FakePaymentAdapter {
  constructor() {
    this.mode = 'APPROVE'; // APPROVE | REJECT | LATE | DUPLICATE | LOST
    this.knownTxns = new Map();
    this.refunds = [];
  }

  getName() {
    return 'fake';
  }

  setMode(mode) {
    this.mode = mode;
  }

  createQrPayment({ orderId, amountVnd, memo }) {
    return {
      gateway: this.getName(),
      mode: `FAKE_${this.mode}`,
      orderId,
      amountVnd,
      transferContent: memo || `VTIX ${orderId}`,
      qrImageUrl: null,
      instructions: 'Thanh toán nhanh qua cổng Sandbox để xác nhận đơn hàng ngay lập tức.',
    };
  }

  recordGatewayPaid(orderId, amountVnd, gatewayTxnId = `FAKE-${crypto.randomBytes(4).toString('hex')}`) {
    const rec = { valid: true, orderId, gatewayTxnId, amountVnd, status: 'PAID' };
    this.knownTxns.set(orderId, rec);
    return rec;
  }

  verifyWebhook(_headers, body = {}) {
    if (!body.orderId) return { valid: false, reason: 'MISSING_ORDER_ID' };
    const rec = {
      valid: true,
      orderId: body.orderId,
      gatewayTxnId: body.gatewayTxnId || `FAKE-${crypto.randomBytes(4).toString('hex')}`,
      amountVnd: Number(body.amountVnd || 0),
      status: body.status || 'PAID',
    };
    if (rec.status === 'PAID') this.knownTxns.set(rec.orderId, rec);
    return rec;
  }

  queryTransaction(orderId) {
    return this.knownTxns.get(orderId) || { status: 'PENDING', orderId };
  }

  refund({ gatewayTxnId, orderId, amountVnd, reason }) {
    const rec = {
      refundId: `RFD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      gateway: this.getName(),
      gatewayTxnId,
      orderId,
      amountVnd,
      reason,
      status: 'REFUNDED',
    };
    this.refunds.push(rec);
    return rec;
  }
}

module.exports = { VietQRSePayAdapter, VNPayAdapter, FakePaymentAdapter };
