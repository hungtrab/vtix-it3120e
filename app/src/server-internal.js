'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { EventStatus, ZoneKind, DomainError } = require('./domain/models');
const { buildSeats } = require('./infrastructure/seed');
const { sendJson, readJsonBody, serveStaticFile, handleError, parseCookie } = require('./http-utils');

/**
 * ISOLATED INTERNAL SERVER (Default Port 3001) — Strict RBAC Split:
 *   1. /gate       + /internal/gate/* -> GateStaff ONLY (QR camera, offline snapshot, manual check-in, sync)
 *   2. /organizer  + /internal/org/*  + /internal/ops/* -> Organizer / PlatformAdmin ONLY
 *      (Create Event, Promos, Revenue/Attendee Reports, PU Failover, T-24h Freeze, Batch Refund)
 *
 * Customers (`role: 'Customer'`) are rejected with 403 Forbidden.
 * GateStaff calling Organizer/Ops endpoints are rejected with 403 Forbidden (ROLE_DENIED).
 */
function createInternalServer(
  app,
  {
    staticDir = path.join(__dirname, '..', 'internal-web'),
    staffKey = process.env.VTIX_STAFF_KEY || 'vtix-staff-internal-2026',
  } = {}
) {
  function resolveInternalActor(req, url) {
    // 1. Session cookie or Bearer token (Argon2id authenticated internal user)
    const authHdr = req.headers.authorization || '';
    const bearer = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : null;
    const cookieTok = parseCookie(req.headers.cookie, 'vtix_internal_session');
    const session = app.services.auth.getSession(bearer || cookieTok);
    if (session?.user) {
      return { via: 'session', token: session.token, user: session.user };
    }
    // 2. Machine-to-machine / automated test fallback via X-Staff-Key (acts as PlatformAdmin)
    const providedKey = req.headers['x-staff-key'] || url.searchParams.get('staffKey');
    if (providedKey && providedKey === staffKey) {
      return {
        via: 'staff_key',
        token: null,
        user: { id: 'staff-key', email: 'ops@vtix.vn', fullName: 'Internal Ops Key', role: 'PlatformAdmin' },
      };
    }
    return null;
  }

  function requireRole(res, actor, allowedRoles) {
    if (!actor) {
      sendJson(res, 401, {
        error: 'INTERNAL_AUTH_REQUIRED',
        message: 'Vui lòng đăng nhập tài khoản nội bộ (GateStaff hoặc Organizer)',
      });
      return false;
    }
    if (!allowedRoles.includes(actor.user.role)) {
      sendJson(res, 403, {
        error: 'ROLE_DENIED',
        message: `Vai trò "${actor.user.role}" không có quyền truy cập chức năng này (yêu cầu: ${allowedRoles.join(' / ')})`,
      });
      return false;
    }
    return true;
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const p = url.pathname;
      const m = req.method;

      if (m === 'GET' && p === '/internal/health') {
        return sendJson(res, 200, {
          service: 'vtix-internal-rbac-edge',
          isolated: true,
          portals: ['/gate', '/organizer'],
          status: 'ok',
        });
      }

      // ---------- INTERNAL AUTH (Argon2id, blocks Customer role!) ----------
      if (m === 'POST' && p === '/internal/auth/login') {
        const body = await readJsonBody(req);
        const out = await app.services.auth.login({ email: body.email, password: body.password });
        const allowedPortalRoles = body.expectedRole
          ? [body.expectedRole, 'PlatformAdmin']
          : ['GateStaff', 'Organizer', 'PlatformAdmin'];

        if (!allowedPortalRoles.includes(out.user.role)) {
          app.services.auth.logout(out.token);
          return sendJson(res, 403, {
            error: 'ROLE_DENIED',
            message: `Tài khoản "${out.user.email}" có vai trò ${out.user.role}, không được phép vào cổng ${body.expectedRole || 'nội bộ'}!`,
          });
        }

        const payload = JSON.stringify({ user: out.user, token: out.token, expiresAt: out.expiresAt });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': `vtix_internal_session=${encodeURIComponent(out.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`,
        });
        return res.end(payload);
      }

      if (m === 'GET' && p === '/internal/auth/me') {
        const actor = resolveInternalActor(req, url);
        return sendJson(res, 200, {
          authenticated: Boolean(actor),
          user: actor?.user || null,
        });
      }

      if (m === 'POST' && p === '/internal/auth/logout') {
        const actor = resolveInternalActor(req, url);
        if (actor?.token) app.services.auth.logout(actor.token);
        const payload = JSON.stringify({ ok: true });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': 'vtix_internal_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        });
        return res.end(payload);
      }

      const actor = resolveInternalActor(req, url);

      // ---------- GATE STAFF ENDPOINTS (/internal/gate/*) ----------
      if (m === 'GET' && p === '/internal/gate/events') {
        if (!requireRole(res, actor, ['GateStaff', 'PlatformAdmin'])) return;
        // Least privilege: return ONLY event id/title/venue/zones — NO revenue, NO financials!
        const events = app.repo.listEvents().map((e) => ({
          id: e.id,
          title: e.title,
          titleEn: e.titleEn || '',
          venueName: e.venueName,
          venueNameEn: e.venueNameEn || '',
          startTime: e.startTime,
          status: e.status,
          zones: e.zones.map((z) => ({ id: z.id, name: z.name, kind: z.kind })),
        }));
        return sendJson(res, 200, { events });
      }

      if (m === 'GET' && p === '/internal/gate/snapshot') {
        if (!requireRole(res, actor, ['GateStaff', 'PlatformAdmin'])) return;
        const eventId = url.searchParams.get('eventId');
        const zoneId = url.searchParams.get('zoneId') || null;
        const snap = app.services.checkin.exportZoneSnapshot(eventId, zoneId);
        return sendJson(res, 200, snap);
      }

      if (m === 'POST' && p === '/internal/gate/scan') {
        if (!requireRole(res, actor, ['GateStaff', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const verdict = app.services.checkin.scanOnline({
          qrPayload: body.qrPayload,
          gateId: body.gateId || 'GATE-A',
          expectedEventId: body.eventId || null,
          expectedZoneId: body.zoneId || null,
        });
        return sendJson(res, 200, verdict);
      }

      if (m === 'POST' && p === '/internal/gate/manual-checkin') {
        if (!requireRole(res, actor, ['GateStaff', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const verdict = app.services.checkin.manualCheckin({
          ticketId: body.ticketId,
          gateId: body.gateId || 'GATE-MANUAL',
          expectedEventId: body.eventId || null,
        });
        return sendJson(res, 200, verdict);
      }

      if (m === 'POST' && p === '/internal/gate/sync') {
        if (!requireRole(res, actor, ['GateStaff', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const report = app.services.checkin.syncOfflineBatch({
          gateId: body.gateId || 'GATE-OFFLINE',
          records: body.records || [],
        });
        return sendJson(res, 200, report);
      }

      if (m === 'GET' && p === '/internal/gate/conflicts') {
        if (!requireRole(res, actor, ['GateStaff', 'Organizer', 'PlatformAdmin'])) return;
        const eventId = url.searchParams.get('eventId') || null;
        return sendJson(res, 200, { conflicts: app.services.checkin.listConflicts(eventId) });
      }

      // ---------- ORGANIZER & OPS ENDPOINTS (/internal/org/* & /internal/ops/*) ----------
      // GateStaff is strictly DENIED (403 ROLE_DENIED)!
      if (m === 'GET' && (p === '/internal/org/overview' || p === '/internal/events')) {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        return sendJson(res, 200, {
          events: app.repo.listEvents(),
          cluster: app.grid.getClusterHealth(),
          storage: app.repo.getStorageStats(),
          conflicts: app.services.checkin.listConflicts(),
          notifications: app.notifications.slice(-20),
        });
      }

      // UC01 + UC02: Create & publish new event (immediately loaded into Sales PUs + visible on :3000!)
      if (m === 'POST' && p === '/internal/org/events') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const title = String(body.title || '').trim();
        const venueName = String(body.venueName || '').trim();
        if (!title || !venueName) {
          throw new DomainError('INVALID_EVENT', 'Cần nhập tên sự kiện và địa điểm');
        }
        const eventId = `EVT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const now = app.clock.now();
        const startTime = body.startTime ? new Date(body.startTime).getTime() : now + 7 * 24 * 3600 * 1000;
        const seatedPrice = Math.max(1000, Number(body.seatedPrice || 50000));
        const standingPrice = Math.max(1000, Number(body.standingPrice || 20000));
        const seatedRows = Math.max(1, Math.min(8, Number(body.seatedRows || 3)));
        const seatedCols = Math.max(2, Math.min(12, Number(body.seatedCols || 6)));
        const standingCap = Math.max(0, Number(body.standingCap || 40));

        const zones = [
          {
            id: `Z-${eventId.slice(-4)}-A`,
            name: body.seatedZoneName || 'VIP Seated A',
            kind: ZoneKind.SEATED,
            price: seatedPrice,
            capacity: seatedRows * seatedCols,
            seats: buildSeats(eventId.slice(-2), seatedRows, seatedCols),
          },
        ];
        if (standingCap > 0) {
          zones.push({
            id: `Z-${eventId.slice(-4)}-B`,
            name: body.standingZoneName || 'General Standing B',
            kind: ZoneKind.STANDING,
            price: standingPrice,
            capacity: standingCap,
            seats: [],
          });
        }

        const ev = {
          id: eventId,
          title,
          subtitle: String(body.subtitle || 'Sự kiện mới tạo từ VTix Organizer Center').trim(),
          category: body.category || 'Nhạc sống',
          description: String(body.description || title).trim(),
          venueName,
          bannerUrl:
            body.bannerUrl || 'linear-gradient(135deg, #065f46 0%, #1e1b4b 55%, #090d16 100%)',
          startTime,
          saleOpenTime: now - 10_000,
          layoutVersion: 1,
          maxTicketsPerUser: Math.max(1, Math.min(8, Number(body.maxTicketsPerUser || 4))),
          status: EventStatus.ON_SALE,
          zones,
        };
        app.repo.saveEvent(ev);
        app.grid.loadEvent(ev);
        return sendJson(res, 201, { event: ev });
      }

      // UC03: Create Promo / Voucher code
      if (m === 'POST' && p === '/internal/org/promos') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const code = String(body.code || '').trim().toUpperCase();
        const eventId = String(body.eventId || '').trim();
        const discountValue = Number(body.discountValue || 0);
        const maxUses = Number(body.maxUses || 1);
        if (!code || !eventId || discountValue <= 0 || maxUses <= 0) {
          throw new DomainError('INVALID_PROMO', 'Thông tin mã giảm giá không hợp lệ');
        }
        app.repo.savePromo({ code, eventId, discountValue, maxUses, usedCount: 0 });
        return sendJson(res, 201, { promo: { code, eventId, discountValue, maxUses } });
      }

      // UC14: Live Revenue, Settlement (T+7) & Attendee Report
      const reportMatch = p.match(/^\/internal\/org\/events\/([^/]+)\/report$/);
      if (m === 'GET' && reportMatch) {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const eventId = decodeURIComponent(reportMatch[1]);
        const report = app.repo.getEventRevenueReport(eventId);
        const settlement = app.services.tickets.isSettlementEligible(eventId);
        return sendJson(res, 200, { ...report, settlement });
      }

      // Ops Controls: C12 PU Failover, C15 Reconciler, T-24h Freeze, C27 Cancel Batch Refund, Clock Fast-Forward
      if (m === 'POST' && p === '/internal/ops/pu/kill') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        return sendJson(res, 200, { cluster: app.grid.killPU(body.puId) });
      }

      if (m === 'POST' && p === '/internal/ops/pu/revive') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        return sendJson(res, 200, { cluster: app.grid.revivePU(body.puId) });
      }

      if (m === 'POST' && p === '/internal/ops/reconcile') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const results = app.services.payment.reconcilePendingOrders(body.gateway || 'fake');
        await app.bus.dispatchPendingOutbox();
        return sendJson(res, 200, { results });
      }

      if (m === 'POST' && p === '/internal/ops/freeze') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const resFreeze = app.services.tickets.freezeEventForGateOps(body.eventId);
        return sendJson(res, 200, resFreeze);
      }

      if (m === 'POST' && p === '/internal/ops/cancel-event') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const out = app.services.tickets.cancelEventAndBatchRefund(body.eventId);
        await app.bus.dispatchPendingOutbox();
        return sendJson(res, 200, out);
      }

      if (m === 'POST' && p === '/internal/ops/clock/advance') {
        if (!requireRole(res, actor, ['Organizer', 'PlatformAdmin'])) return;
        const body = await readJsonBody(req);
        const now = app.clock.advanceSeconds(Number(body.seconds || 0));
        app.services.sales.expireStaleHolds();
        return sendJson(res, 200, { now });
      }

      // Clean portal routes: /gate -> gate.html, /organizer -> organizer.html, / -> index.html
      if (m === 'GET') {
        const mappedPath =
          p === '/gate' || p === '/gate/'
            ? '/gate.html'
            : p === '/organizer' || p === '/organizer/'
              ? '/organizer.html'
              : p;
        if (serveStaticFile(req, res, staticDir, mappedPath)) return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `No internal route ${m} ${p}` });
    } catch (err) {
      handleError(res, err);
    }
  });
}

module.exports = { createInternalServer };
