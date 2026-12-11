/**
 * What a shop reads about shipping (11 Dec 2026, the owner: "all payloads and responses user friendly, every flow", "keep the
 * wording professional"): every sentence Logistics or a courier may answer comes out plain and professional, and ours are
 * too. No server, no database.
 */
import fs from 'node:fs';
import path from 'node:path';
import { courierName, friendly } from '../services/logistics/words';

let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)}`); };
const O = 'OTHERWISE';

console.log('1. WHAT OTHERS SAY, IN OUR WORDS');
const says: [string, RegExp][] = [
  ['No courier took this parcel: Delivery pincode is not serviceable; Delivery pincode is not serviceable', /^Delivery is not available for this PIN code\. Please verify/],
  ['Pincode is non-serviceable for selected courier', /^Delivery is not available/],
  ['No courier delivers to 744101.', /for PIN code 744101/],
  ['No courier offers cash on delivery to 744101.', /^Cash on delivery is not available for PIN code 744101/],
  ['The payment could not be verified (its signature does not match)', /^This payment could not be verified/],
  ['Asked the courier to deliver again on 2026-12-14', /^Redelivery scheduled for 14 Dec$/],
  ['Changed to prepaid: the courier collects no cash', /^Marked as already paid/],
  ['Asked the courier to send it back: Does not want it', /^Return requested: Does not want it$/],
  ['Add ₹41.36 or more to your shipping wallet to send this parcel.', /^Insufficient wallet balance\. Please add at least ₹41\.36/],
  ['Sending this parcel now costs ₹82.60 (it was ₹61.36). Accept the new price to send it.', /^The courier rate has changed from ₹61\.36 to ₹82\.60/],
  ["ScaleEzy is setting up courier pickups for Main Store. You don't need to do anything.", /^Courier pickup is being set up/],
  ['The couriers are not answering right now. Try again in a little while.', /^Courier services are not responding/],
  ['Invalid mobile number length', /phone number/],
  ['billing_address is invalid, length must be at least 3 characters', /address/],
  ['The courier did not accept it: HSN code required', /HSN/]
];
for (const [raw, want] of says) check(raw.slice(0, 70), want.test(friendly(raw, O)), friendly(raw, O));

console.log('2. A MACHINE\'S WORDS ARE NEVER SHOWN');
for (const raw of ['{"message":"The given data was invalid.","status_code":422}', 'KeyError: waybill', 'iThink returned no label file', 'HTTP 500 from the courier partner', 'order_id already exists', 'See https://app.example.com/x', 'ERR_NO_AWB', 'refnum missing', 'Error 403', '', null, 42, 'x'.repeat(400)]) {
  check(`never shown: ${String(raw).slice(0, 50) || '(nothing)'}`, friendly(raw, O) === O, friendly(raw, O));
}

console.log('2b. A STORE IS NOT A CUSTOMER');
for (const [raw, want] of [['The address is too long for a courier label. Use 150 characters or fewer, without the PIN code.', /up to 150 characters/], ['The mobile number is not valid.', /^The mobile number is not valid\.$/], ['This address is incorrect: the building is missing.', /^This address is incorrect/], ['PIN code 999999 was not found. Check it.', /^PIN code 999999 was not found\. Please verify/], ['The new address needs a correction: the street is missing. Couriers collect from the old address until then.', /needs a correction/]] as [string, RegExp][]) {
  const said = friendly(raw, O, 'store'); check(`store: ${raw.slice(0, 50)}`, want.test(said) && !/cancel the parcel|on the order/i.test(said), said);
}

console.log('3. COURIERS\' NAMES');
for (const [raw, want] of [['Delhivery Surface_0.5 Kg', 'Delhivery Surface'], ['DTDC SURFACE 1kg', 'DTDC Surface'], ['Xpressbees  surface', 'Xpressbees Surface'], ['Blue Dart Air', 'Blue Dart Air'], ['Shiprocket Delhivery Air', 'Delhivery Air'], ['Ekart Logistics Surface (500 gm)', 'Ekart Logistics Surface'], ['', 'Courier'], [null, 'Courier'], ['iThink', 'Courier']] as [string | null, string][]) {
  check(`courier "${raw}" is "${want}"`, courierName(raw) === want, courierName(raw));
}

console.log('4. OUR OWN SENTENCES');
const here = path.join(__dirname, '../services/logistics');
const chatty = /\b(don't|can't|won't|didn't|ring the|tell ScaleEzy|ask ScaleEzy|goes by|comes by|by itself|just now|put right|press )\b/i;
const code = ['words.ts', 'shipping.ts', 'parcels.ts', 'api.ts'].flatMap(f => fs.readFileSync(path.join(here, f), 'utf8').split('\n')).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).map(l => l.replace(/\s\/\/ .*$/, '')).join('\n');
const ours = [...code.matchAll(/'([A-Z][^'\n]{24,})'|`([A-Z][^`\n]{24,})`/g)].map(m => m[1] ?? m[2]);
check(`${ours.length} sentences read`, ours.length > 45, ours.length);
const wrong = ours.filter(t => chatty.test(t));
check('none of ours is chatty', !wrong.length, wrong);

console.log(`\n${good} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
