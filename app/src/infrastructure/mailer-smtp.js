'use strict';

const tls = require('node:tls');

/**
 * Minimal zero-dependency SMTPS (TLS port 465) client ready for Purelymail (smtp.purelymail.com:465).
 * When SMTP_USER & SMTP_PASS are not set, records emails in memory cleanly for local/test mode.
 */
class PurelymailSmtpMailer {
  constructor(cfg = {}) {
    this.host = cfg.host || process.env.SMTP_HOST || 'smtp.purelymail.com';
    this.port = Number(cfg.port || process.env.SMTP_PORT || 465);
    this.user = cfg.user || process.env.SMTP_USER || '';
    this.pass = cfg.pass || process.env.SMTP_PASS || '';
    const rawFrom = cfg.from || process.env.SMTP_FROM || '';
    const isPlaceholder = /yourname@|emailcuaban@/i.test(rawFrom);
    this.from = !rawFrom || isPlaceholder
      ? (this.user ? `VTix Events <${this.user}>` : 'VTix Events <no-reply@vtix.vn>')
      : rawFrom;
    this.sentLog = [];
  }

  isConfigured() {
    return Boolean(this.user && this.pass);
  }

  async sendMail({ to, subject, text }) {
    const entry = {
      to,
      subject,
      text,
      from: this.from,
      sentAt: Date.now(),
      deliveredVia: this.isConfigured() ? `smtps://${this.host}:${this.port}` : 'local_log',
    };
    this.sentLog.push(entry);

    if (!this.isConfigured() || !to || !to.includes('@')) {
      return { ok: true, mode: 'local_log' };
    }

    try {
      await this._sendViaSmtps({ to, subject, text });
      return { ok: true, mode: 'smtps' };
    } catch (err) {
      console.error('[Purelymail SMTP Error]', err.message);
      return { ok: false, mode: 'smtps', error: err.message };
    }
  }

  _sendViaSmtps({ to, subject, text }) {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host: this.host, port: this.port, servername: this.host }, () => {});
      socket.setTimeout(10_000);
      socket.setEncoding('utf8');

      let buffer = '';
      let waitResolve = null;

      const nextReply = () =>
        new Promise((res, rej) => {
          waitResolve = { res, rej };
        });

      socket.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\r\n');
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i];
          if (/^\d{3} /.test(line) && waitResolve) {
            const w = waitResolve;
            waitResolve = null;
            buffer = lines.slice(i + 1).join('\r\n');
            w.res(line);
            return;
          }
        }
      });

      socket.on('error', (err) => {
        if (waitResolve) waitResolve.rej(err);
        reject(err);
      });
      socket.on('timeout', () => {
        socket.destroy(new Error('SMTP timeout'));
      });

      const cmd = async (line, expectPrefix, label = null) => {
        socket.write(`${line}\r\n`);
        const reply = await nextReply();
        if (!reply.startsWith(expectPrefix)) {
          throw new Error(`SMTP unexpected reply to "${label || line.split(' ')[0]}": ${reply}`);
        }
        return reply;
      };

      (async () => {
        const greet = await nextReply();
        if (!greet.startsWith('220')) throw new Error(`SMTP greeting failed: ${greet}`);
        await cmd('EHLO vtix.local', '250');
        await cmd('AUTH LOGIN', '334');
        await cmd(Buffer.from(this.user).toString('base64'), '334', 'AUTH_USER');
        await cmd(Buffer.from(this.pass).toString('base64'), '235', 'AUTH_PASS');
        await cmd(`MAIL FROM:<${this.user}>`, '250');
        await cmd(`RCPT TO:<${to}>`, '250');
        await cmd('DATA', '354');

        const encodedSubj = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
        const safeText = String(text || '').replace(/^\./gm, '..');
        const message = [
          `From: ${this.from}`,
          `To: <${to}>`,
          `Subject: ${encodedSubj}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=UTF-8',
          '',
          safeText,
          '.',
        ].join('\r\n');
        await cmd(message, '250');
        await cmd('QUIT', '221');
        socket.end();
        resolve();
      })().catch((err) => {
        socket.destroy();
        reject(err);
      });
    });
  }
}

module.exports = { PurelymailSmtpMailer };
