'use strict';

const crypto = require('node:crypto');
const argon2 = require('argon2');
const { DomainError } = require('../domain/models');

const ARGON2_OPTS = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB (OWASP recommended Argon2id baseline, fast on laptop & ARM64)
  timeCost: 2,
  parallelism: 1,
});

/**
 * UC15 — Email + Password Registration & Login with Argon2id hashing + Purelymail SMTP welcome.
 * Uses normalized lowercase email as canonical userId.
 */
class AuthService {
  constructor({ repo, mailer, clock }) {
    this.repo = repo;
    this.mailer = mailer;
    this.clock = clock;
  }

  _normalizeEmail(raw) {
    const email = String(raw || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new DomainError('INVALID_EMAIL', 'Địa chỉ email không hợp lệ (vd: ten@gmail.com)');
    }
    return email;
  }

  async hashPassword(plain) {
    return argon2.hash(String(plain), ARGON2_OPTS);
  }

  async register({ email, password, fullName = '', phone = '' }) {
    const normalized = this._normalizeEmail(email);
    const pwd = String(password || '');
    if (pwd.length < 6) {
      throw new DomainError('WEAK_PASSWORD', 'Mật khẩu tối thiểu 6 ký tự (vd: 123456)');
    }

    const existing = this.repo.getUserByEmail(normalized);
    if (existing) {
      throw new DomainError('EMAIL_EXISTS', 'Email này đã được đăng ký. Vui lòng đăng nhập');
    }

    const now = this.clock.now();
    const passwordHash = await this.hashPassword(pwd);
    const user = this.repo.createUser({
      id: normalized,
      email: normalized,
      passwordHash,
      fullName: fullName.trim() || normalized.split('@')[0],
      phone: phone.trim(),
      role: 'Customer',
      nowMs: now,
    });

    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = now + 7 * 24 * 3600 * 1000;
    this.repo.createSession({ token, userId: user.id, email: user.email, expiresAt, nowMs: now });

    // Non-blocking Welcome email via Purelymail SMTP (when configured)
    this.mailer
      ?.sendMail({
        to: user.email,
        subject: '[VTix] Chào mừng bạn đến với VTix!',
        text: `Xin chào ${user.fullName},\n\nTài khoản VTix (${user.email}) đã được tạo thành công.\nBạn có thể đặt vé và nhận vé điện tử ngay bây giờ!`,
      })
      .catch(() => {});

    return { token, expiresAt, user: this._publicUser(user) };
  }

  async login({ email, password }) {
    const normalized = this._normalizeEmail(email);
    const pwd = String(password || '');
    const user = this.repo.getUserByEmail(normalized);
    if (!user || !user.passwordHash) {
      throw new DomainError('INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng');
    }

    const valid = await argon2.verify(user.passwordHash, pwd);
    if (!valid) {
      throw new DomainError('INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng');
    }

    const now = this.clock.now();
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = now + 7 * 24 * 3600 * 1000;
    this.repo.createSession({ token, userId: user.id, email: user.email, expiresAt, nowMs: now });

    return { token, expiresAt, user: this._publicUser(user) };
  }

  getSession(token) {
    const s = this.repo.getSession(token, this.clock.now());
    return s ? { ...s, user: this._publicUser(s.user) } : null;
  }

  logout(token) {
    this.repo.deleteSession(token);
  }

  _publicUser(u) {
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      phone: u.phone,
      role: u.role,
    };
  }
}

module.exports = { AuthService, ARGON2_OPTS };
