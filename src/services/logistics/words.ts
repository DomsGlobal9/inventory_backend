/**
 * What Logistics and the couriers say, in professional words a shop can read and act on (11 Dec 2026, the owner: "all
 * payloads and responses should be user friendly, every flow", "keep those wording professional"). Couriers answer in their own language ("Delivery pincode is not
 * serviceable"), and it changes without telling us, so this never trusts it: a sentence we know is said our way, one that
 * looks like a machine's is replaced by `otherwise`, and only a plain sentence passes as it is.
 */
/** A rupee amount from Logistics as a shop owner writes it: ₹300.00 -> ₹300 (paise kept when there are any). */
const rs = (v: string) => v.replace(/\.00$/, '');
const KNOWN: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
  // The courier the shop picked said no: nothing was charged, and another one is picked. Its reason, when it is one we know.
  [/This courier did not take the parcel:[^.]*(pin\s?code|servic)/i, 'This courier does not deliver to this PIN code. Nothing was charged. Please select another courier.'],
  [/This courier did not take the parcel:[^.]*(phone|mobile)/i, 'This courier could not accept the phone number. Nothing was charged. Please verify the number, or select another courier.'],
  [/This courier did not take the parcel/i, 'This courier could not accept the parcel. Nothing was charged. Please select another courier.'],
  [/courier cannot collect from your store/i, 'This courier no longer collects from your store. Please select another courier.'],
  [/(not|could not) (be )?book(ed)? this parcel within a day\. Nothing was charged/i, 'This parcel could not be booked within a day. Nothing was charged. Please select a courier again.'],
  [/prices are too old/i, 'These prices have expired. Please review the updated prices and book again.'],
  [/not waiting for a courier any more/i, 'This parcel is already booked or cancelled.'],
  [/Add (₹[\d,.]+) or more to your shipping wallet[^.]*book/i, m => `Insufficient wallet balance. Please add at least ${m[1]} to book this courier.`],
  [/No courier offers cash on delivery to (\d{6})/i, m => `Cash on delivery is not available for PIN code ${m[1]}. Please collect the payment online and try again.`],
  [/No courier delivers to (\d{6})/i, m => `Delivery is not available for PIN code ${m[1]}. Please verify the PIN code with the customer.`],
  [/pin\s?code[^.]*(not|un|non)[\s-]*servic|not servic|unservic|non[\s-]*servic/i, 'Delivery is not available for this PIN code. Please verify it with the customer. To correct it, cancel the parcel, update the address on the order and pack it again.'],
  [/(invalid|incorrect|wrong|missing|length)[^.]*(phone|mobile)|(phone|mobile)[^.]*(invalid|incorrect|not valid|digit)/i, 'The courier could not accept the phone number. Please cancel the parcel, update the number on the order and pack it again.'],
  [/(invalid|incorrect|missing|length)[^.]*address|address[^.]*(invalid|too long|too short|length|character)/i, 'The courier could not accept the address. Please cancel the parcel, update the address on the order and pack it again.'],
  [/(invalid|missing|required)[^.]*hsn|hsn[^.]*(invalid|missing|required)/i, 'A valid HSN code is required. Please update it on the product and try again.'],
  [/weight[^.]*(exceed|above|more than|limit)|(exceed|over)[^.]*weight/i, 'This parcel exceeds the courier weight limit. Please split it into two parcels.'],
  [/signature|belongs to another recharge/i, 'This payment could not be verified. If the amount was debited, it will be added to your wallet automatically within a few minutes.'],
  [/No such recharge/i, 'This payment was not found.'],
  [/No such parcel/i, 'This parcel was not found.'],
  [/is an online payment/i, 'This is an online payment. It will be added to your wallet automatically, so no details are needed here.'],
  [/entered already|counts once/i, 'This transaction reference has already been submitted.'],
  [/collects booked parcels without a request/i, 'This courier schedules pickups automatically. If the pickup is missed, please contact ScaleEzy.'],
  [/cannot stop collecting cash/i, 'Cash collection can no longer be changed for this parcel. Please contact ScaleEzy.'],
  [/has this parcel already/i, 'This parcel has already been collected and cannot be cancelled. If delivery is refused, it will be returned to your store.'],
  [/label is enough/i, 'A manifest is not required for this courier. The label is enough.'],
  [/weight dispute of this shop is still open/i, 'A weight dispute is still under review. Please resolve it first.'],
  [/Add (₹[\d,.]+) or more to your shipping wallet/i, m => `Insufficient wallet balance. Please add at least ${m[1]} to book this parcel.`],
  [/wallet has enough now/i, 'Balance received. This parcel is being booked.'],
  [/now costs (₹[\d,.]+)(?: \(it was (₹[\d,.]+)\))?/i, m => `The courier rate has changed${m[2] ? ` from ${m[2]}` : ''} to ${m[1]}. Please accept the new price to book this parcel.`],
  [/setting up courier pickups/i, 'Courier pickup is being set up for this store by ScaleEzy. No action is needed from you.'],
  [/Checking with the courier whether/i, 'Confirming the booking with the courier. No action is needed from you.'],
  [/Booking is delayed/i, 'Courier booking is delayed. ScaleEzy is working on it. No action is needed from you.'],
  [/couriers are not answering/i, 'Courier services are not responding right now. Please try again shortly.'],
  [/could not book this parcel within a day/i, 'This parcel could not be booked within a day, so the reserved amount has been released. You can cancel it, or keep it and it will be booked when possible.'],
  [/Cash on delivery is not open yet/i, 'Cash on delivery is not available yet. Please collect the payment online, then cancel this parcel and pack it again.'],
  [/can collect up to (₹[\d,]+(?:\.\d+)?) for one parcel; this one is (₹[\d,]+(?:\.\d+)?)/i, m => `Cash on delivery is limited to ${rs(m[1])} per parcel, and this order is ${rs(m[2])}. Please collect the payment online.`],
  [/still being tested/i, 'Courier booking is not active for your store yet. ScaleEzy will inform you once it is ready.'],
  [/needs the customer's email/i, 'A customer email is required for this courier. Please add it to the customer and pack the order again.'],
  [/smallest recharge is (₹[\d,]+(?:\.\d+)?)/i, m => `The minimum amount is ${rs(m[1])}.`],
  [/no new price to accept/i, 'There is no new price to accept for this parcel.'],
  [/not waiting to be booked again/i, 'This parcel is not waiting for a booking.'],
  [/Only a parcel whose delivery failed/i, 'This option is available only after a failed delivery.'],
  [/failed deliveries are handled by ScaleEzy/i, 'Redelivery for this courier is arranged by ScaleEzy. Please contact ScaleEzy.'],
  [/being booked right now/i, 'This parcel is being booked. Please try again in a minute.'],
  [/paid already: the courier collects nothing/i, 'This parcel is already marked as paid.'],
  [/Only a booked parcel that has not been collected/i, 'Pickup can be requested only before the parcel is collected.'],
  [/charge was disputed already/i, 'This charge has already been disputed.'],
  [/parcels? (is|are) not finished yet/i, 'Some parcels are still in progress. Logistics can be switched off once they are delivered, returned or cancelled.'],
  [/No courier took this parcel: *$/i, 'No courier could accept this parcel. Please verify the address and phone number, then try again.'],
  [/Changed to prepaid/i, 'Marked as already paid. No cash will be collected'],
  [/Unpacked before it was booked|^Not sent$/i, 'Cancelled before courier booking'],
  [/deliver again on (\d{4})-(\d{2})-(\d{2})/i, m => `Redelivery scheduled for ${Number(m[3])} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1]}`],
  [/Asked the courier to send it back:?\s*(.*)/i, m => `Return requested${m[1] ? `: ${m[1]}` : ''}`],
  [/Delivery address changed/i, 'Delivery address updated']
];
/** About a shop's own STORE. Kept apart: "the address is too long" here is the store's, not a customer's. */
const STORE: typeof KNOWN = [
  [/PIN code (\d{6}) was not found/i, m => `PIN code ${m[1]} was not found. Please verify it.`],
  [/Type the full address/i, 'Please enter the full address: building, street and area.'],
  [/Type a 10-digit mobile/i, 'Please enter a valid 10-digit mobile number.'],
  [/address is too long for a courier/i, 'The address is too long for a courier label. Please use up to 150 characters, without the PIN code.'],
  [/^The new address is being set up/i, 'The new address is being registered. Couriers collect from the previous address until then.'],
  [/setting up courier pickups/i, 'Courier pickup is being set up for this store by ScaleEzy. No action is needed from you.'],
];
/** A machine's sentence: code, a field's name, a web address, or one of the two partners. */
const RAW = /[{}<>\\|]|https?:|[a-z]_[a-z]|\b[A-Z]{2,}_[A-Z]|\b(4\d\d|5\d\d)\b(?! ?(kg|g|cm|rupees))|\b(null|undefined|NaN|exception|traceback|json|payload|api|http|token|server|status code|refnum|waybill)\b|shiprocket|ithink|the courier partner/i;

export function friendly(text: unknown, otherwise: string, about?: 'store'): string;
export function friendly(text: unknown, otherwise?: null, about?: 'store'): string | null;
export function friendly(text: unknown, otherwise: string | null = null, about?: 'store'): string | null {
  const said = typeof text === 'string' ? text.trim() : '';
  if (!said) return otherwise;
  for (const [known, ours] of about === 'store' ? STORE : KNOWN) { const m = said.match(known); if (m) return typeof ours === 'string' ? ours : ours(m); }
  // Amounts are fine ("Add ₹41.36"), so a number is only a code when nothing else marks it as money.
  return RAW.test(said.replace(/₹\s?[\d,.]+/g, '')) || said.length > 260 ? otherwise : said;
}

/** "Delhivery Surface_0.5 Kg", "DTDC SURFACE 1kg", "Xpressbees  surface": the name a person knows, once, tidy. */
export function courierName(raw: unknown): string {
  const t = String(raw ?? '').replace(/_/g, ' ').replace(/\b(shiprocket|ithink(\s*logistics)?)\b/gi, '').replace(/\(?\b\d+(\.\d+)?\s*(kgs?|gms?|g)\b\)?/gi, '').replace(/\s+/g, ' ').replace(/[\s-]+$/, '').trim();
  if (!t) return 'Courier';
  return t.split(' ').map(w => (w.length > 4 && w === w.toUpperCase() ? w[0] + w.slice(1).toLowerCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}
