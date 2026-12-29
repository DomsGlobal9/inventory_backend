/**
 * What a phone can be told about. `channel` is the Android notification channel the app makes; `hours` are the shop's own
 * hours outside which it waits for the morning; `minutes` is how long it is still worth saying.
 *
 * A notice shows on a locked phone lying on a counter: it never carries a customer's name or phone number.
 */
export type Kind = {
  app: 'inventory' | 'crm'; label: string; about: string; channel: 'orders' | 'customers' | 'stock' | 'account';
  hours: [from: number, to: number] | null; minutes: number; always?: true;
};

export const KINDS = {
  orders: { app: 'inventory', label: 'Online orders', about: 'A new order in your online shop, or one that was cancelled', channel: 'orders', hours: [7, 23], minutes: 24 * 60 },
  payments: { app: 'inventory', label: 'Payments to check', about: 'A UPI payment to check, or an online payment with a problem', channel: 'orders', hours: [7, 23], minutes: 24 * 60 },
  waiting: { app: 'inventory', label: 'Customers waiting', about: 'A customer has been waiting at the store with nobody helping them', channel: 'customers', hours: null, minutes: 20 },
  stock: { app: 'inventory', label: 'Low stock', about: 'Products that are running low or out of stock', channel: 'stock', hours: [9, 21], minutes: 24 * 60 },
  checks: { app: 'inventory', label: 'Things to check', about: 'Counts that do not match, and connections that need attention', channel: 'stock', hours: [9, 21], minutes: 24 * 60 },
  support: { app: 'inventory', label: 'Replies from ScaleEzy', about: 'ScaleEzy answered your support request', channel: 'account', hours: [7, 23], minutes: 24 * 60 },
  signins: { app: 'inventory', label: 'New sign-ins', about: 'Your account was signed in on another device', channel: 'account', hours: null, minutes: 24 * 60, always: true },
  crm_door: { app: 'crm', label: 'Customers at the door', about: 'A customer has checked in at your store', channel: 'customers', hours: null, minutes: 20 },
  crm_followups: { app: 'crm', label: 'Follow-ups', about: 'Follow-ups to do today, and new ones given to you', channel: 'customers', hours: [8, 21], minutes: 24 * 60 },
  crm_reviews: { app: 'crm', label: 'Low ratings', about: 'A customer gave a low rating and needs a call', channel: 'customers', hours: [8, 21], minutes: 24 * 60 }
} as const satisfies Record<string, Kind>;
export type KindName = keyof typeof KINDS;
export const kindOf = (k: string): Kind | undefined => (Object.hasOwn(KINDS, k) ? KINDS[k as KindName] : undefined);

/** When it may be sent: now, or when the shop's morning starts. */
export function whenToSend(hours: Kind['hours'], timeZone: string, now: Date): Date {
  if (!hours) return now;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, Number(p.value)]));
  const at = parts.hour * 60 + parts.minute, [from, to] = [hours[0] * 60, hours[1] * 60];
  if (at >= from && at < to) return now;
  return new Date(now.getTime() + ((from - at + 24 * 60) % (24 * 60)) * 60_000);
}
