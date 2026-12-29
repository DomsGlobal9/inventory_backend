/**
 * ScaleEzy's push service (the push_notify repo): it knows Google and Apple, we only tell it which phones and what to say.
 * Off until both settings are there.
 */
import { env } from '../../config/env';

export const isOn = () => !!(env.PUSH_GATEWAY_URL && env.PUSH_GATEWAY_SECRET_KEY);

export type Answer = { status: number; body: any };

/** Never throws: status 0 when the service did not answer. */
export async function ask(method: 'POST' | 'DELETE', path: string, body?: unknown, onceKey?: string): Promise<Answer> {
  try {
    const r = await fetch(`${env.PUSH_GATEWAY_URL!.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { 'X-API-Key': env.PUSH_GATEWAY_SECRET_KEY!, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(onceKey ? { 'Idempotency-Key': onceKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (e) {
    return { status: 0, body: { error: String((e as Error)?.message ?? e).slice(0, 200) } };
  }
}
