'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * RFC 8032 Ed25519 ticket signer + HMAC-SHA256 admission tokens + AES-256-GCM gate snapshots.
 * Persists Ed25519 keypair to disk when keyFilePath is provided so issued QR tickets remain
 * valid across container/server restarts.
 */
class Ed25519CryptoSigner {
  constructor({ hmacSecret, snapshotSecret, keyPair, keyFilePath = null } = {}) {
    this.hmacSecret = hmacSecret || process.env.VTIX_HMAC_SECRET || 'vtix-dev-hmac-secret-change-me';
    const rawKey = snapshotSecret || process.env.VTIX_SNAPSHOT_SECRET || 'vtix-dev-aes-secret-change-me';
    this.aesKey = crypto.createHash('sha256').update(rawKey).digest();

    if (keyPair?.publicKey && keyPair?.privateKey) {
      this.publicKey = keyPair.publicKey;
      this.privateKey = keyPair.privateKey;
    } else if (keyFilePath && fs.existsSync(keyFilePath)) {
      const saved = JSON.parse(fs.readFileSync(keyFilePath, 'utf8'));
      this.publicKey = crypto.createPublicKey(saved.publicKeyPem);
      this.privateKey = crypto.createPrivateKey(saved.privateKeyPem);
    } else {
      const generated = crypto.generateKeyPairSync('ed25519');
      this.publicKey = generated.publicKey;
      this.privateKey = generated.privateKey;
      if (keyFilePath) {
        fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
        fs.writeFileSync(
          keyFilePath,
          JSON.stringify({
            publicKeyPem: this.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
            privateKeyPem: this.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          }),
          { mode: 0o600 }
        );
      }
    }
    this.publicKeyPem = this.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }

  getPublicKeyPem() {
    return this.publicKeyPem;
  }

  /**
   * Compact signed QR payload: "VTIX1.<base64url(json)>.<base64url(ed25519Sig)>"
   * Small enough to render as a crisp, fast-scanning QR code on any phone screen.
   */
  signTicket({ ticketId, eventId, zoneId, seatLabel, qrVersion, ownerHint }) {
    const claims = {
      t: ticketId,
      e: eventId,
      z: zoneId,
      s: seatLabel,
      v: qrVersion,
      o: ownerHint || '',
    };
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto.sign(null, Buffer.from(body), this.privateKey).toString('base64url');
    return `VTIX1.${body}.${sig}`;
  }

  verifyTicket(signedPayload, publicKeyPem = this.publicKeyPem) {
    if (typeof signedPayload !== 'string') return { valid: false, reason: 'INVALID_FORMAT' };
    const parts = signedPayload.split('.');
    if (parts.length !== 3 || parts[0] !== 'VTIX1') {
      return { valid: false, reason: 'INVALID_FORMAT' };
    }
    const [, body, sigB64] = parts;
    try {
      const pubKey = crypto.createPublicKey(publicKeyPem);
      const ok = crypto.verify(null, Buffer.from(body), pubKey, Buffer.from(sigB64, 'base64url'));
      if (!ok) return { valid: false, reason: 'BAD_SIGNATURE' };
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return {
        valid: true,
        claims: {
          ticketId: claims.t,
          eventId: claims.e,
          zoneId: claims.z,
          seatLabel: claims.s,
          qrVersion: claims.v,
          ownerHint: claims.o,
        },
      };
    } catch {
      return { valid: false, reason: 'CORRUPT_PAYLOAD' };
    }
  }

  signAdmissionToken({ jti, eventId, userId, expMs }) {
    const body = Buffer.from(JSON.stringify({ jti, eventId, userId, expMs })).toString('base64url');
    const sig = crypto.createHmac('sha256', this.hmacSecret).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  verifyAdmissionToken(token, expectedUserId, expectedEventId, nowMs) {
    if (typeof token !== 'string' || !token.includes('.')) {
      return { valid: false, reason: 'MALFORMED_TOKEN' };
    }
    const [body, sig] = token.split('.');
    const expectedSig = crypto.createHmac('sha256', this.hmacSecret).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (claims.expMs < nowMs) return { valid: false, reason: 'TOKEN_EXPIRED' };
      if (expectedUserId && claims.userId !== expectedUserId) return { valid: false, reason: 'TOKEN_OWNER_MISMATCH' };
      if (expectedEventId && claims.eventId !== expectedEventId) return { valid: false, reason: 'TOKEN_EVENT_MISMATCH' };
      return { valid: true, claims };
    } catch {
      return { valid: false, reason: 'CORRUPT_TOKEN' };
    }
  }

  encryptSnapshot(dataObj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.aesKey, iv);
    const plaintext = Buffer.from(JSON.stringify(dataObj), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'AES-256-GCM',
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      data: ciphertext.toString('base64url'),
    };
  }

  decryptSnapshot(envelope) {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.aesKey,
      Buffer.from(envelope.iv, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64url')),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8'));
  }
}

module.exports = { Ed25519CryptoSigner };
