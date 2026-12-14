'use strict';

const http = require('node:http');
const path = require('node:path');
const { sendJson, readJsonBody, serveStaticFile, handleError, parseCookie } = require('./http-utils');
const { TokenBucketRateLimiter } = require('./infrastructure/rate-limiter');

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || '127.0.0.1';
}

function sendRateLimited(res, ruleName, retryAfterSec) {
  const body = JSON.stringify({
    error: 'RATE_LIMITED',
    rule: ruleName,
    message: `Quá nhiều yêu cầu (${ruleName}). Vui lòng thử lại sau ${retryAfterSec} giây.`,
    retryAfterSec,
  });
  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Retry-After': String(retryAfterSec),
    'X-RateLimit-Remaining': '0',
  });
  res.end(body);
}

function getAuthSession(app, req) {
  const authHdr = req.headers.authorization || '';
  const bearer = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : null;
  const cookieTok = parseCookie(req.headers.cookie, 'vtix_session');
  return app.services.auth.getSession(bearer || cookieTok);
}

/**
 * PUBLIC CUSTOMER SERVER (Default Port 3000).
 * Serves Ticketbox-style Public Web UI + Customer API + Auth (UC15) + Payment Webhooks ONLY.
 * Strictly exposes ZERO internal gate check-in, snapshot, or cluster-control routes.
 */
function createPublicServer(
  app,
  {
    staticDir = path.join(__dirname, '..', 'public-web'),
    enableRateLimit = process.env.VTIX_DISABLE_RATE_LIMIT !== '1',
    rateLimiter = new TokenBucketRateLimiter({ clock: app.clock }),
  } = {}
) {
  function enforceLimit(res, key, ruleName, opts) {
    if (!enableRateLimit) return true;
    const verdict = rateLimiter.consume(key, opts);
    if (!verdict.allowed) {
      sendRateLimited(res, ruleName, verdict.retryAfterSec);
      return false;
    }
    res.setHeader('X-RateLimit-Remaining', String(verdict.remaining));
    return true;
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const p = url.pathname;
      const m = req.method;
      const clientIp = getClientIp(req);
      const session = getAuthSession(app, req);

      if (m === 'GET' && p === '/api/health') {
        return sendJson(res, 200, {
          service: 'vtix-public-customer-edge',
          status: 'ok',
          defaultGateway: app.services.payment.defaultGateway,
          now: app.clock.now(),
        });
      }

      // UC15: Email + Password Registration & Login (Argon2id + Purelymail/Gmail SMTP + HttpOnly Cookie)
      // Strict IP rate limit (5 req/min, burst 10) prevents brute-force & Argon2id CPU DoS
      if (m === 'POST' && p === '/api/auth/register') {
        if (!enforceLimit(res, `auth:${clientIp}`, 'auth_ip', { capacity: 10, refillPerSec: 5 / 60 })) return;
        const body = await readJsonBody(req);
        const out = await app.services.auth.register({
          email: body.email,
          password: body.password,
          fullName: body.fullName || '',
          phone: body.phone || '',
        });
        const payload = JSON.stringify({ user: out.user, token: out.token, expiresAt: out.expiresAt });
        res.writeHead(201, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': `vtix_session=${encodeURIComponent(out.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`,
        });
        return res.end(payload);
      }

      if (m === 'POST' && p === '/api/auth/login') {
        if (!enforceLimit(res, `auth:${clientIp}`, 'auth_ip', { capacity: 10, refillPerSec: 5 / 60 })) return;
        const body = await readJsonBody(req);
        const out = await app.services.auth.login({
          email: body.email,
          password: body.password,
        });
        const payload = JSON.stringify({ user: out.user, token: out.token, expiresAt: out.expiresAt });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': `vtix_session=${encodeURIComponent(out.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`,
        });
        return res.end(payload);
      }

      if (m === 'GET' && p === '/api/auth/me') {
        return sendJson(res, 200, { authenticated: Boolean(session), user: session?.user || null });
      }

      if (m === 'POST' && p === '/api/auth/logout') {
        if (session) app.services.auth.logout(session.token);
        const payload = JSON.stringify({ ok: true });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': 'vtix_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        });
        return res.end(payload);
      }

      // UC04: Browse & search events (supports ?q=... & ?category=...)
      if (m === 'GET' && p === '/api/events') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const cat = (url.searchParams.get('category') || '').trim();
        let events = app.repo.listEvents().map((ev) => ({
          ...ev,
          zones: app.grid.getEventAvailability(ev.id).map(({ seats, ...summary }) => summary),
        }));
        if (cat && cat !== 'Tất cả' && cat !== 'All') events = events.filter((e) => e.category === cat);
        if (q) {
          events = events.filter((e) =>
            [e.title, e.titleEn, e.venueName, e.venueNameEn, e.subtitle, e.subtitleEn]
              .some((v) => String(v || '').toLowerCase().includes(q))
          );
        }
        return sendJson(res, 200, { events });
      }

      // UC05: Live event & seat availability
      const availMatch = p.match(/^\/api\/events\/([^/]+)\/availability$/);
      if (m === 'GET' && availMatch) {
        const data = app.services.sales.getEventAvailability(decodeURIComponent(availMatch[1]));
        return sendJson(res, 200, data);
      }

      // UC06: Virtual Waiting Room
      if (m === 'POST' && p === '/api/queue/enter') {
        const body = await readJsonBody(req);
        app.services.waitingRoom.enter(body.eventId, body.userId, {
          captchaToken: body.captchaToken ?? 'turnstile-ok',
        });
        // Auto-admit in demo when queue is small so single user doesn't get stuck waiting
        if (body.autoAdmit !== false) {
          app.services.waitingRoom.admitBatch(body.eventId, 20);
        }
        return sendJson(res, 200, app.services.waitingRoom.status(body.eventId, body.userId));
      }

      if (m === 'GET' && p === '/api/queue/status') {
        const eventId = url.searchParams.get('eventId');
        const userId = url.searchParams.get('userId');
        app.services.waitingRoom.heartbeat(eventId, userId);
        return sendJson(res, 200, app.services.waitingRoom.status(eventId, userId));
      }

      // UC07: Select & Hold Seats (uses authenticated session user if logged in)
      // Per-user rate limit (5 req/s, burst 10) blocks single-account auto-click scripts
      if (m === 'POST' && p === '/api/sales/hold') {
        const body = await readJsonBody(req);
        const actorUserId = session?.user?.id || body.userId;
        if (!enforceLimit(res, `hold:${actorUserId || clientIp}`, 'sales_hold_user', { capacity: 10, refillPerSec: 5 })) return;
        const resHold = app.services.sales.holdSeats({
          eventId: body.eventId,
          zoneId: body.zoneId,
          userId: actorUserId,
          seatIds: body.seatIds || [],
          quantity: body.quantity || 0,
          admissionToken: body.admissionToken || null,
          requireToken: Boolean(body.requireToken),
        });
        return sendJson(res, 201, resHold);
      }

      // UC08: Initiate Real QR Payment (VietQR/SePay, VNPay, or Fake)
      if (m === 'POST' && p === '/api/payments/start') {
        const body = await readJsonBody(req);
        const actorUserId = session?.user?.id || body.userId;
        if (!enforceLimit(res, `pay:${actorUserId || clientIp}`, 'payment_start_user', { capacity: 8, refillPerSec: 3 })) return;
        const out = app.services.payment.startQrPayment({
          orderId: body.orderId,
          userId: actorUserId,
          promoCode: body.promoCode || null,
          gatewayName: body.gateway || app.services.payment.defaultGateway,
          clientIp,
        });
        return sendJson(res, 200, out);
      }

      const orderMatch = p.match(/^\/api\/orders\/([^/]+)$/);
      if (m === 'GET' && orderMatch) {
        const order = app.repo.getOrder(decodeURIComponent(orderMatch[1]));
        if (!order) return sendJson(res, 404, { error: 'ORDER_NOT_FOUND' });
        const tickets = app.repo.listUserTickets(order.userId).filter((t) => t.orderId === order.id);
        return sendJson(res, 200, { order, tickets });
      }

      const cancelOrdMatch = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
      if (m === 'POST' && cancelOrdMatch) {
        const body = await readJsonBody(req);
        const actorUserId = session?.user?.id || body.userId;
        const out = app.services.payment.cancelPendingOrder({
          orderId: decodeURIComponent(cancelOrdMatch[1]),
          userId: actorUserId,
        });
        return sendJson(res, 200, out);
      }

      // Payment Webhooks (Real SePay VietQR, VNPay IPN, and Test Fake)
      if (m === 'POST' && p === '/api/webhooks/sepay') {
        const body = await readJsonBody(req);
        const out = app.services.payment.handleWebhook({
          gatewayName: 'vietqr_sepay',
          headers: req.headers,
          body,
        });
        await app.bus.dispatchPendingOutbox();
        return sendJson(res, 200, { success: true, ...out });
      }

      if (m === 'GET' && p === '/api/webhooks/vnpay-ipn') {
        const queryObj = Object.fromEntries(url.searchParams.entries());
        const out = app.services.payment.handleWebhook({
          gatewayName: 'vnpay',
          headers: req.headers,
          body: queryObj,
        });
        await app.bus.dispatchPendingOutbox();
        return sendJson(res, 200, { RspCode: '00', Message: 'Confirm Success', ...out });
      }

      if (m === 'POST' && p === '/api/webhooks/fake') {
        const body = await readJsonBody(req);
        const out = app.services.payment.handleWebhook({
          gatewayName: 'fake',
          headers: req.headers,
          body,
        });
        await app.bus.dispatchPendingOutbox();
        return sendJson(res, 200, out);
      }

      // UC09: My Tickets & Orders
      const userTicketsMatch = p.match(/^\/api\/users\/([^/]+)\/tickets$/);
      if (m === 'GET' && userTicketsMatch) {
        const requestedId = decodeURIComponent(userTicketsMatch[1]);
        if (session && session.user.id !== requestedId) {
          return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Cannot access another account' });
        }
        const userId = session ? session.user.id : requestedId;
        return sendJson(res, 200, {
          userId,
          tickets: app.services.tickets.listUserTickets(userId),
          orders: app.repo.listUserOrders(userId),
        });
      }

      // UC10: Transfer Ticket
      const trfMatch = p.match(/^\/api\/tickets\/([^/]+)\/transfer$/);
      if (m === 'POST' && trfMatch) {
        const body = await readJsonBody(req);
        const transfer = app.services.tickets.initiateTransfer({
          ticketId: decodeURIComponent(trfMatch[1]),
          fromUserId: session ? session.user.id : body.userId,
          recipientPhone: body.recipientPhone,
        });
        return sendJson(res, 201, { transfer });
      }

      const accMatch = p.match(/^\/api\/transfers\/([^/]+)\/accept$/);
      if (m === 'POST' && accMatch) {
        const body = await readJsonBody(req);
        const result = app.services.tickets.acceptTransfer({
          transferId: decodeURIComponent(accMatch[1]),
          recipientUserId: body.recipientUserId || session?.user?.id,
        });
        return sendJson(res, 200, result);
      }

      // Static Public Customer Web UI
      if (m === 'GET' && serveStaticFile(req, res, staticDir, p)) {
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `No public route ${m} ${p}` });
    } catch (err) {
      handleError(res, err);
    }
  });
}

module.exports = { createPublicServer };
