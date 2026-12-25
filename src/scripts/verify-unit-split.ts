/**
 * Totals never mix pieces, cloth and weight, and an unpaid bill is never "Refunded" (25 Dec 2026). No database.
 *   npx tsx src/scripts/verify-unit-split.ts
 */
import { addTo, noSplit, plusSplit, splitWords } from '../lib/units';
import { paymentSummary } from '../services/payments/payment-rules';

let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : ` :: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const of = (...rows: [string, number][]) => rows.reduce((s, [u, n]) => addTo(s, u, n), noSplit());

check('a 25 m roll is 25.00 m, not 2,500 pieces', splitWords(of(['METRE', 2500])), '25.00 m');
check('pieces and cloth', splitWords(of(['PIECE', 3], ['METRE', 350])), '3 pieces and 3.50 m');
check('one piece', splitWords(of(['PIECE', 1])), '1 piece');
check('all three', splitWords(of(['PIECE', 1200], ['METRE', 25], ['KILOGRAM', 1500])), '1,200 pieces, 0.25 m and 1.500 kg');
check('nothing', splitWords(noSplit()), '0 pieces');
check('pairs, sets and packets count as pieces', of(['PAIR', 2], ['SET', 1], ['PACKET', 4]), { pieces: 7, metres: 0, kilograms: 0 });
check('opening + in - out, to the centimetre', plusSplit(plusSplit(of(['METRE', 10]), of(['METRE', 20])), of(['METRE', 30]), -1), noSplit());

const pay = (total: number, rows: [string, number][], off = 0) => { const s = paymentSummary(total * 100, rows.map(([kind, amount]) => ({ kind, amount })), off * 100); return [s.status, s.due]; };
check('nobody has paid, a piece came back for credit: not paid, all of it due', pay(1575, [['REFUND', 450]]), ['UNPAID', 1575]);
check('paid and all given back: Refunded', pay(1575, [['PAYMENT', 1575], ['REFUND', 1575]]), ['REFUNDED', 0]);
check('paid, part given back: Paid', pay(1575, [['PAYMENT', 1575], ['REFUND', 450]]), ['PAID', 0]);
check('part paid', pay(1000, [['PAYMENT', 400]]), ['PART_PAID', 600]);
check('nothing paid', pay(1000, []), ['UNPAID', 1000]);
check('nothing to pay', pay(0, []), ['PAID', 0]);

console.log(bad ? `\n${bad} FAILED` : '\nall ok');
process.exit(bad ? 1 : 0);
