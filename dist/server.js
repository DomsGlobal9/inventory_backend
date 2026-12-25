'use strict';
// Inventory moved to the Dell server. This passes every request on, unchanged and as a stream (webhook
// signatures and live screens depend on that), and says who the visitor is and which name they opened.
const http = require('http'), https = require('https'), crypto = require('crypto');

const TARGET = new URL(process.env.FORWARD_TO || 'https://inventory-api.domsglobal.co');
const PORT = Number(process.env.PORT) || 4006;
if (!process.env.INTERNAL_SERVICE_KEY) { console.error('INTERNAL_SERVICE_KEY is missing: the server would not believe who the visitors are.'); process.exit(1); }
const DOOR_KEY = crypto.createHash('sha256').update('render-forwarder:' + process.env.INTERNAL_SERVICE_KEY).digest('hex').slice(0, 40);

const out = TARGET.protocol === 'https:' ? https : http;
const agent = new out.Agent({ keepAlive: true, maxSockets: 512, maxFreeSockets: 64, timeout: 0 });
// Belong to one connection, or are written by us or by Cloudflare again.
const DROP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded',
  'x-real-ip', 'true-client-ip', 'cdn-loop', 'x-forwarder-key', 'x-visitor-ip', 'x-visitor-host']);
const keep = (raw) => { const h = {}; for (let i = 0; i < raw.length; i += 2) { const n = raw[i].toLowerCase(); if (DROP.has(n) || n.startsWith('cf-') || n.startsWith('render-') || n.startsWith('rndr-')) continue; (h[n] = h[n] || []).push(raw[i + 1]); } for (const n in h) if (h[n].length === 1) h[n] = h[n][0]; else if (n === 'cookie') h[n] = h[n].join('; '); return h; };
const visitor = (req) => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();

const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  // Render's own health check comes without Cloudflare: it asks about this program, not about Inventory.
  if (path === '/__forwarder' || ((path === '/health' || path === '/') && !req.headers['cf-connecting-ip'])) {
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"forwarder":true}');
  }
  const headers = keep(req.rawHeaders);
  headers.host = TARGET.host;
  headers['x-forwarder-key'] = DOOR_KEY;
  headers['x-visitor-ip'] = visitor(req);
  headers['x-visitor-host'] = String(req.headers.host || '').split(':')[0].toLowerCase();
  // A body sent in pieces has no length, so it must go on in pieces.
  if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';

  const up = out.request({ protocol: TARGET.protocol, hostname: TARGET.hostname, port: TARGET.port || undefined, method: req.method, path: req.url, headers, agent });
  up.on('response', (r) => {
    const h = {};
    for (let i = 0; i < r.rawHeaders.length; i += 2) { const n = r.rawHeaders[i], l = n.toLowerCase(); if (DROP.has(l) || l.startsWith('cf-') || l === 'server' || l === 'alt-svc' || l === 'nel' || l === 'report-to') continue; if (h[n] === undefined) h[n] = r.rawHeaders[i + 1]; else h[n] = [].concat(h[n], r.rawHeaders[i + 1]); }
    res.writeHead(r.statusCode, r.statusMessage, h);
    res.flushHeaders();
    r.pipe(res);
    r.on('error', () => res.destroy());
  });
  // Never sent twice: a sale or a payment message could then count twice. The caller decides.
  up.on('error', (e) => {
    if (res.headersSent) return res.destroy();
    console.error(`[forwarder] ${req.method} ${path}: ${e.code || e.message}`);
    res.writeHead(502, { 'Content-Type': 'application/json', 'Retry-After': '30' });
    res.end('{"success":false,"message":"Inventory is not reachable for a moment. Please try again."}');
  });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.on('error', () => up.destroy());
  req.pipe(up);
});
server.requestTimeout = 0;            // long photo uploads and live screens
server.keepAliveTimeout = 120_000;    // longer than Render's own, so it never picks a line that is just closing
server.headersTimeout = 125_000;
server.listen(PORT, () => console.log(`[forwarder] port ${PORT} -> ${TARGET.origin}`));
process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections(); setTimeout(() => process.exit(0), 20_000).unref(); });
