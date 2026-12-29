import { createHash, createHmac } from 'node:crypto';
import { env } from '../config/env';

/**
 * Garage: the owner's own file storage on the Dell server (30 Dec 2026). It speaks Amazon S3's language, and Inventory
 * needs four words of it (save, read, look, delete), so they are signed here instead of adding Amazon's package and the
 * forty behind it. The same file as ScaleEzy CRM's, plus reading.
 *
 * Only our servers can reach it (Docker network server-storage). Everybody else reads a photo at MEDIA_PUBLIC_URL,
 * which is read only. Use lib/mediaStorage.ts, not this file: it knows where each photo is.
 */
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
/** As S3 wants a path: every part encoded, the slashes left alone. */
const encoded = (key: string) => key.split('/').map(p => encodeURIComponent(p).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

/** The Authorization header of one request (AWS Signature Version 4). `headers` are all signed; names in small letters. */
export function signature(method: string, path: string, headers: Record<string, string>, who: { id: string; secret: string; region: string }): string {
  const names = Object.keys(headers).sort();
  const at = headers['x-amz-date'];
  const scope = `${at.slice(0, 8)}/${who.region}/s3/aws4_request`;
  const request = [method, path, '', ...names.map(n => `${n}:${headers[n].trim()}`), '', names.join(';'), headers['x-amz-content-sha256']].join('\n');
  const key = [who.region, 's3', 'aws4_request'].reduce<Buffer>((k, part) => hmac(k, part), hmac(`AWS4${who.secret}`, at.slice(0, 8)));
  const signed = hmac(key, ['AWS4-HMAC-SHA256', at, scope, sha256(request)].join('\n')).toString('hex');
  return `AWS4-HMAC-SHA256 Credential=${who.id}/${scope},SignedHeaders=${names.join(';')},Signature=${signed}`;
}

/** Null when the file is not there; any other refusal is an error. */
async function call(method: 'PUT' | 'GET' | 'HEAD' | 'DELETE', key: string, body: Buffer = Buffer.alloc(0), more: Record<string, string> = {}): Promise<{ body: Buffer; size: number } | null> {
  if (!key || key.split('/').some(part => part === '' || part === '.' || part === '..')) throw new Error('not a file name');
  const base = new URL(env.S3_ENDPOINT!);
  const path = `/${env.S3_BUCKET}/${encoded(key)}`;
  const signed: Record<string, string> = {
    ...more, host: base.host, 'x-amz-content-sha256': sha256(body), 'x-amz-date': new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
  };
  const authorization = signature(method, path, signed, { id: env.S3_ACCESS_KEY_ID!, secret: env.S3_SECRET_ACCESS_KEY!, region: env.S3_REGION! });
  const { host: _host, ...headers } = signed; // fetch sends the host itself
  const ask = () => fetch(`${base.origin}${path}`, {
    method, headers: { ...headers, authorization }, body: method === 'PUT' ? new Uint8Array(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(30_000)
  });
  // Once more when the connection broke (one kept open and closed at the other end just then): all four words may be
  // said twice without harm.
  const res = await ask().catch(e => { if (e?.name === 'TimeoutError') throw e; return ask(); });
  const said = Buffer.from(await res.arrayBuffer());
  if (res.status === 404 && method !== 'PUT') return null;
  if (!res.ok) throw new Error(`storage answered ${res.status} ${said.toString('utf8').slice(0, 200)}`);
  return { body: said, size: Number(res.headers.get('content-length') ?? said.length) };
}

/** Are the storage's settings there? They may be, while new photos still go to Supabase. */
export const hasGarage = () => !!(env.MEDIA_PUBLIC_URL && env.S3_ENDPOINT && env.S3_REGION && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY);
export const garageUrl = (key: string) => `${env.MEDIA_PUBLIC_URL}/${encoded(key)}`;
export const putObject = async (key: string, body: Buffer, contentType: string, cacheControl: string) => {
  await call('PUT', key, body, { 'content-type': contentType, 'cache-control': cacheControl });
};
export const readObject = async (key: string) => (await call('GET', key))?.body ?? null;
/** The file's size in bytes, or null when it is not there. */
export const sizeOfObject = async (key: string) => (await call('HEAD', key))?.size ?? null;
/** A file that is not there is not an error. */
export const removeObject = async (key: string) => { await call('DELETE', key); };
