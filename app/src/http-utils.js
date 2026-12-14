'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DomainError } = require('./domain/models');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
});

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new DomainError('PAYLOAD_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new DomainError('INVALID_JSON', 'Malformed JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, rootDir, urlPath) {
  const cleanPath = urlPath === '/' ? '/index.html' : urlPath;
  const resolved = path.resolve(rootDir, `.${cleanPath}`);
  if (!resolved.startsWith(path.resolve(rootDir))) {
    sendJson(res, 403, { error: 'FORBIDDEN' });
    return true;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const data = fs.readFileSync(resolved);
  const isImmutableAsset = cleanPath.startsWith('/images/') || cleanPath.startsWith('/vendor/');
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': isImmutableAsset ? 'public, max-age=86400, immutable' : 'no-cache',
  });
  res.end(data);
  return true;
}

function handleError(res, err) {
  if (err instanceof DomainError) {
    const statusMap = {
      FORBIDDEN: 403,
      EVENT_NOT_FOUND: 404,
      ORDER_NOT_FOUND: 404,
      TICKET_NOT_FOUND: 404,
      ZONE_NOT_FOUND: 404,
      SEAT_CONFLICT: 409,
      CAS_CONFLICT: 409,
      CONCURRENT_PAYMENT_PENDING: 409,
      EMAIL_EXISTS: 409,
      INVALID_CREDENTIALS: 401,
      WEBHOOK_REJECTED: 401,
    };
    sendJson(res, statusMap[err.code] || 400, {
      error: err.code,
      message: err.message,
      details: err.details,
    });
    return;
  }
  console.error('[VTix HTTP Error]', err);
  sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err.message });
}

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

module.exports = { sendJson, readJsonBody, serveStaticFile, handleError, parseCookie };
