import type { Request, Response, NextFunction } from 'express';
import net from 'net';

/**
 * The person's own address behind Cloudflare (20 Dec 2026).
 *
 * The live site is Cloudflare -> Render -> this server. `trust proxy 1` takes the address Render saw, which is a
 * Cloudflare edge (172.68.x, 104.22.x...): the security log (CERT-In, 180 days) said every sign-in came from Cloudflare,
 * and the rate limits counted everyone behind one edge as one caller. Cloudflare puts the visitor's address in
 * CF-Connecting-IP. It is believed ONLY when the request really came from a Cloudflare address -- anyone calling the
 * server's own onrender.com address could write that header themselves.
 *
 * On the owner's own server (Cloudflare tunnel -> nginx -> here) nginx REPLACES X-Forwarded-For with CF-Connecting-IP, so
 * `trust proxy 1` already gives the visitor and nothing is needed here. nginx must keep replacing it: appending
 * ($proxy_add_x_forwarded_for) would make every visitor the tunnel. Both ways: scripts/verify-visitor-address.ts.
 *
 * Ranges: https://www.cloudflare.com/ips-v4 and /ips-v6 (published list, changes rarely).
 */
const V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const V6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

const v4Num = (ip: string) => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
const V4_RANGES = V4.map((c) => { const [base, bits] = c.split('/'); const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0; return { net: v4Num(base) & mask, mask }; });

function v6Bits(ip: string): bigint | null {
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const parts = b === null ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
  if (parts.length !== 8) return null;
  return parts.reduce((n, h) => (n << 16n) + BigInt(parseInt(h || '0', 16)), 0n);
}
const V6_RANGES = V6.map((c) => { const [base, bits] = c.split('/'); const n = Number(bits); const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - n)) - 1n); return { net: (v6Bits(base) ?? 0n) & mask, mask }; });

export function isCloudflare(ipRaw: string | undefined | null): boolean {
  if (!ipRaw) return false;
  const ip = ipRaw.startsWith('::ffff:') ? ipRaw.slice(7) : ipRaw;
  if (net.isIPv4(ip)) { const n = v4Num(ip); return V4_RANGES.some((r) => (n & r.mask) === r.net); }
  if (net.isIPv6(ip)) { const n = v6Bits(ip); return n !== null && V6_RANGES.some((r) => (n & r.mask) === r.net); }
  return false;
}

/** Sets req.ip to the visitor's address when the request came through Cloudflare. Mount right after `trust proxy`. */
export function realClientIp(req: Request, _res: Response, next: NextFunction) {
  const hop = req.ip;
  const said = req.headers['cf-connecting-ip'];
  const visitor = typeof said === 'string' ? said.trim() : '';
  if (visitor && net.isIP(visitor) && isCloudflare(hop)) {
    Object.defineProperty(req, 'ip', { value: visitor, configurable: true, enumerable: true });
  }
  next();
}
