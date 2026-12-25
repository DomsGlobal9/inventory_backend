/**
 * The Day Book PDF, made on the server for the nightly WhatsApp send.
 *
 * A COPY of frontend/src/components/DayBookPDF.jsx, element for element, with the same library
 * (@react-pdf/renderer) and the same styles, so the PDF an owner gets at 10 pm is the one they
 * would download from the Day Book page. It is a copy because the two live in separate repos and
 * no browser is open at night; change one, change the other. verify-whatsapp checks the two
 * agree on every figure's wording.
 *
 * Written with createElement rather than JSX (this backend has no JSX build) and loaded with a
 * real dynamic import: @react-pdf/renderer ships only as an ES module and this is CommonJS.
 *
 * One deliberate difference: "Generated" is printed in the shop's own time zone. In a browser the
 * computer's clock is the shop's; on the server it is UTC, and 10:00 pm would read 4:30 pm.
 */
import { formatQty, isMeasured } from '../../lib/units';
import React from 'react';

// TypeScript would compile `import()` to `require()`, which cannot load an ES module.
const loadEsm = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<any>;
let pdfLib: Promise<any> | null = null;
const lib = () => (pdfLib ??= loadEsm('@react-pdf/renderer'));

const h = React.createElement;

const money = (v: unknown) => `Rs. ${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Taken and paid back at the counter, one row per way of paying that was used. */
/*
 * ONLINE is here because the rows below are drawn by walking THIS list, not the takings: a method
 * missing from it is not printed at all. Money paid through the online shop would have vanished from
 * the Day Book PDF, with the totals still counting it -- a report that does not add up to itself.
 */
const METHOD_NAMES: Record<string, string> = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', POINTS: 'Loyalty points', CREDIT: 'Store credit', ONLINE: 'Online (Razorpay)', BANK_TRANSFER: 'Bank transfer', CHEQUE: 'Cheque', VOUCHER: 'Gift voucher' };
function moneyRows(d: any): string[][] {
  const taken = d.money?.taken ?? {}, back = d.money?.paidBack ?? {};
  return Object.keys(METHOD_NAMES).filter(m => taken[m] || back[m]).map(m => [
    METHOD_NAMES[m], taken[m] ? money(taken[m].amount) : '-', back[m] ? money(back[m].amount) : '-'
  ]);
}
const num = (v: unknown) => Number(v || 0).toLocaleString('en-IN');
// Pieces and lengths told apart, as on the Day Book screen (20 Nov 2026).
const hasLengths = (sp: any) => !!sp && ((sp.metres || 0) !== 0 || (sp.kilograms || 0) !== 0);
const qty = (units: unknown, sp: any) => !hasLengths(sp) ? num(units) : [
  sp.pieces ? `${num(sp.pieces)} ${Math.abs(sp.pieces) === 1 ? 'pc' : 'pcs'}` : null,
  sp.metres ? `${Number(sp.metres).toLocaleString('en-IN', { maximumFractionDigits: 2 })} m` : null,
  sp.kilograms ? `${Number(sp.kilograms).toLocaleString('en-IN', { maximumFractionDigits: 3 })} kg` : null
].filter(Boolean).join(' · ');
const signed = (v: unknown) => (Number(v) >= 0 ? '+' : '') + num(v);
const signedQty = (units: unknown, sp: any) => !hasLengths(sp) ? signed(units) : [
  sp.pieces ? `${signed(sp.pieces)} ${Math.abs(sp.pieces) === 1 ? 'pc' : 'pcs'}` : null,
  sp.metres ? `${sp.metres > 0 ? '+' : ''}${Number(sp.metres).toLocaleString('en-IN', { maximumFractionDigits: 2 })} m` : null,
  sp.kilograms ? `${sp.kilograms > 0 ? '+' : ''}${Number(sp.kilograms).toLocaleString('en-IN', { maximumFractionDigits: 3 })} kg` : null
].filter(Boolean).join(' · ');
/** One item's own amount: "2.50 m" for cloth, "3" for pieces. */
const itemQty = (units: number, soldBy: unknown) => isMeasured(soldBy) ? formatQty(units, soldBy) : num(units);

function buildStyles(StyleSheet: any) {
  return StyleSheet.create({
    page: { padding: 36, fontFamily: 'Helvetica', fontSize: 9, color: '#333' },

    header: { borderBottomWidth: 1, borderBottomColor: '#ddd', paddingBottom: 12, marginBottom: 16 },
    headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
    title: { fontSize: 20, fontFamily: 'Helvetica-Bold', color: '#111' },
    date: { fontSize: 11, color: '#444', marginTop: 4 },
    meta: { fontSize: 8, color: '#777', textAlign: 'right', lineHeight: 1.5 },
    running: {
      marginTop: 6, fontSize: 8, fontFamily: 'Helvetica-Bold', color: '#8a6d1f',
      backgroundColor: '#fbf3dc', paddingVertical: 3, paddingHorizontal: 6, borderRadius: 3,
      alignSelf: 'flex-start'
    },

    balanceBox: { borderWidth: 1, borderColor: '#e2e2e2', borderRadius: 4, padding: 12, marginBottom: 14 },
    balanceRow: { flexDirection: 'row', alignItems: 'flex-end' },
    figure: { flexGrow: 1, flexBasis: 0 },
    figLabel: { fontSize: 7, color: '#888', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 3 },
    figUnits: { fontSize: 14, fontFamily: 'Helvetica-Bold', color: '#111' },
    figValue: { fontSize: 8, color: '#666', marginTop: 2 },
    figNote: { fontSize: 7, color: '#999', marginTop: 1, fontStyle: 'italic' },
    operator: { fontSize: 13, color: '#aaa', paddingHorizontal: 6, paddingBottom: 6 },
    verdict: { marginTop: 10, paddingTop: 8, borderTopWidth: 1, borderTopColor: '#eee', fontSize: 8 },
    ok: { color: '#1a7f4b' },
    bad: { color: '#b3261e', fontFamily: 'Helvetica-Bold' },

    section: { marginBottom: 12 },
    sectionTitle: { fontSize: 10, fontFamily: 'Helvetica-Bold', color: '#111', marginBottom: 2 },
    sectionSub: { fontSize: 7.5, color: '#888', marginBottom: 6 },

    statRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 6 },
    stat: { width: '20%', marginBottom: 4 },
    statLabel: { fontSize: 7, color: '#888' },
    statValue: { fontSize: 10, fontFamily: 'Helvetica-Bold', color: '#111', marginTop: 2 },

    table: { borderWidth: 1, borderColor: '#eee', borderRadius: 3 },
    tr: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#f0f0f0' },
    trLast: { flexDirection: 'row' },
    th: {
      fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#666', textTransform: 'uppercase',
      letterSpacing: 0.4, padding: 5, backgroundColor: '#fafafa'
    },
    td: { fontSize: 8, padding: 5, color: '#333' },

    empty: { fontSize: 8, color: '#999', fontStyle: 'italic', paddingVertical: 6 },
    footer: {
      position: 'absolute', bottom: 20, left: 36, right: 36, fontSize: 7, color: '#aaa',
      borderTopWidth: 1, borderTopColor: '#eee', paddingTop: 6,
      flexDirection: 'row', justifyContent: 'space-between'
    }
  });
}

export type DayBookPdfInput = {
  day: any;
  heading: string;
  businessName: string;
  locationName?: string;
  generatedBy?: string;
  /** IANA zone the "Generated" time is printed in. */
  timeZone: string;
};

/** The Day Book as PDF bytes. */
export async function renderDayBookPdf(input: DayBookPdfInput): Promise<Buffer> {
  const { Document, Page, Text, View, StyleSheet, renderToBuffer } = await lib();
  const styles = buildStyles(StyleSheet);
  const d = input.day || {};
  // A range reads the same way as one day, in its own words, with a row for each day.
  const isRange = Boolean(d.range);
  const span = isRange ? 'these days' : 'this day';
  const period = isRange ? `${d.range.from} to ${d.range.to}` : (d.date || '');
  const shortDate = (key: string) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  const printedAt = new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: input.timeZone });

  const Table = ({ head, rows, widths, align = [] }: { head: string[]; rows: string[][]; widths: string[]; align?: string[] }) => {
    if (!rows?.length) return h(Text, { style: styles.empty }, 'Nothing to show.');
    return h(View, { style: styles.table },
      h(View, { style: styles.tr },
        ...head.map((th, i) => h(Text, { key: i, style: [styles.th, { width: widths[i], textAlign: align[i] || 'left' }] }, th))),
      ...rows.map((r, ri) => h(View, { key: ri, style: ri === rows.length - 1 ? styles.trLast : styles.tr, wrap: false },
        ...r.map((c, ci) => h(Text, { key: ci, style: [styles.td, { width: widths[ci], textAlign: align[ci] || 'left' }] }, c)))));
  };

  const Figure = ({ label, units, split, value, note, bold }: { label: string; units: unknown; split?: unknown; value: unknown; note?: string | null; bold?: boolean }) =>
    h(View, { style: styles.figure },
      h(Text, { style: styles.figLabel }, label),
      h(Text, { style: [styles.figUnits, bold ? { fontSize: 16 } : {}] }, qty(units, split)),
      h(Text, { style: styles.figValue }, money(value)),
      note ? h(Text, { style: styles.figNote }, note) : null);

  const Section = ({ title, subtitle }: { title: string; subtitle?: string }, ...children: any[]) =>
    h(View, { style: styles.section, wrap: false },
      h(Text, { style: styles.sectionTitle }, title),
      subtitle ? h(Text, { style: styles.sectionSub }, subtitle) : null,
      ...children);

  const stat = (label: string, value: string, width?: string) =>
    h(View, { style: width ? [styles.stat, { width }] : styles.stat },
      h(Text, { style: styles.statLabel }, label),
      h(Text, { style: styles.statValue }, value));

  const doc = h(Document, { title: `Day Book ${period}`, author: input.businessName || 'Inventory', subject: `${isRange ? 'Report' : 'End of day report'} for ${period}` },
    h(Page, { size: 'A4', style: styles.page },
      h(View, { style: styles.header },
        h(View, { style: styles.headerRow },
          h(View, null,
            h(Text, { style: styles.title }, 'Day Book'),
            h(Text, { style: styles.date }, input.heading || d.date)),
          h(View, null,
            h(Text, { style: styles.meta }, input.businessName || ''),
            h(Text, { style: styles.meta }, input.locationName ? `Location: ${input.locationName}` : 'All locations'),
            h(Text, { style: styles.meta }, `Business day in ${d.timezone || 'local time'}`))),
        d.inProgress ? h(Text, { style: styles.running }, isRange ? 'STILL RUNNING - the last day is not finished, figures will change' : 'STILL RUNNING - this day is not finished, figures will change') : null),

      d.opening && d.closing ? h(View, { style: styles.balanceBox },
        h(View, { style: styles.balanceRow },
          Figure({ label: 'Opening stock', units: d.opening.units, split: d.opening.split, value: d.opening.value, note: d.opening.source === 'derived' ? 'worked back from today' : null }),
          h(Text, { style: styles.operator }, '+'),
          Figure({ label: 'Came in', units: d.stockIn?.totalUnits, split: d.stockIn?.split, value: d.stockIn?.totalValue }),
          h(Text, { style: styles.operator }, '-'),
          Figure({ label: 'Went out', units: d.stockOut?.totalUnits, split: d.stockOut?.split, value: d.stockOut?.totalValue }),
          h(Text, { style: styles.operator }, '='),
          Figure({ label: 'Closing stock', units: d.closing.units, split: d.closing.split, value: d.closing.value, bold: true })),
        h(Text, { style: [styles.verdict, d.balanced === false ? styles.bad : styles.ok] },
          d.balanced === true ? `The books balance for ${span}.`
            : d.balanced === false ? 'These figures do not add up - treat them as unreliable and tell support.'
              : `No independent record exists for ${span}, so the totals are shown without a balance check.`)) : null,

      d.quiet ? h(Text, { style: styles.empty },
        `Nothing moved ${span}. No stock came in or went out${d.inProgress ? ' so far' : ''}, and nothing was dispatched.`) : null,

      (d.sales?.dispatchCount > 0 || d.sales?.returns?.count > 0) ? Section({ title: 'Sales dispatched', subtitle: 'Counted when the goods actually left, not when the order was written.' },
        h(View, { style: styles.statRow },
          stat('Dispatches', num(d.sales.dispatchCount)),
          stat(hasLengths(d.sales.dispatchedSplit) ? 'Sent' : 'Units sent', qty(d.sales.unitsDispatched, d.sales.dispatchedSplit)),
          stat('Billed', money(d.sales.revenue)),
          // Only where they exist, as on the screen: GST is not the shop's, and a return is not a sale.
          d.sales.gstCollected > 0 ? stat('GST in it', money(d.sales.gstCollected)) : null,
          d.sales.returns?.value > 0 ? stat('Returned', '-' + money(d.sales.returns.value)) : null,
          (d.sales.gstCollected > 0 || d.sales.returns?.value > 0) ? stat('Sales you keep', money(d.sales.netSales)) : null,
          stat('What it cost you', money(d.sales.netCost ?? d.sales.costOfGoods)),
          stat('Profit', money(d.sales.grossProfit))),
        // A month of dispatches is pages of rows; a range shows its days instead (below).
        isRange ? null : Table({
          head: ['Dispatch', 'Order', 'Customer', 'Units', 'Value'],
          widths: ['20%', '20%', '30%', '12%', '18%'],
          align: ['left', 'left', 'left', 'right', 'right'],
          rows: (d.sales.orders || []).map((o: any) => [o.dispatchNumber, o.orderNumber, o.customer || '-', qty(o.units, o.split), money(o.value)])
        })) : null,

      moneyRows(d).length > 0 ? Section({ title: 'Money at the counter', subtitle: `Cash in the drawer from these sales and returns: ${money(d.money.cashInDrawer)}` },
        Table({
          head: ['How', 'Taken', 'Paid back'],
          widths: ['40%', '30%', '30%'],
          align: ['left', 'right', 'right'],
          rows: moneyRows(d)
        })) : null,

      d.giftVouchers ? Section({ title: 'Gift vouchers', subtitle: 'Money owed back in goods. Not counted as sales or profit.' },
        Table({
          head: ['', 'Amount'],
          widths: ['70%', '30%'],
          align: ['left', 'right'],
          rows: [
            [`Sold (${d.giftVouchers.soldCount})${Object.keys(d.giftVouchers.soldBy).length ? ` · ${Object.entries(d.giftVouchers.soldBy).map(([m, v]: any) => `${METHOD_NAMES[m] ?? m} ${money(v)}`).join(', ')}` : ''}`, money(d.giftVouchers.sold)],
            ['Used on bills', money(d.giftVouchers.used)],
            ...(d.giftVouchers.returnedOnto ? [['Returned onto vouchers', money(d.giftVouchers.returnedOnto)]] : []),
            ['Still owed to customers, all vouchers', money(d.giftVouchers.owedNow)]
          ]
        })) : null,

      isRange && d.days?.length > 0 ? h(View, { style: styles.section },
        h(Text, { style: styles.sectionTitle }, 'Day by day'),
        h(Text, { style: styles.sectionSub }, 'Closing is the stock count at the end of that day. Sales are counted on the day the goods left.'),
        Table({
          head: ['Day', 'In', 'Out', 'Closing', 'Dispatches', 'Revenue', 'Profit'],
          widths: ['22%', '10%', '10%', '13%', '13%', '16%', '16%'],
          align: ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
          rows: d.days.map((r: any) => [
            shortDate(r.date), r.unitsIn ? `+${qty(r.unitsIn, r.splitIn)}` : '-', r.unitsOut ? `-${qty(r.unitsOut, r.splitOut)}` : '-',
            r.closingUnits === null ? '-' : qty(r.closingUnits, r.splitClosing),
            r.dispatchCount ? num(r.dispatchCount) : '-', r.dispatchCount ? money(r.revenue) : '-', r.dispatchCount ? money(r.grossProfit) : '-'
          ])
        })) : null,

      Section({ title: 'Stock that came in', subtitle: `${hasLengths(d.stockIn?.split) ? qty(0, d.stockIn.split) : `${num(d.stockIn?.totalUnits)} units`}, ${money(d.stockIn?.totalValue)}` },
        Table({ head: ['Reason', 'Units', 'Value'], widths: ['60%', '18%', '22%'], align: ['left', 'right', 'right'],
          rows: (d.stockIn?.lines || []).map((l: any) => [l.label || l.reason, qty(l.units, l.split), money(l.value)]) })),

      Section({ title: 'Stock that went out', subtitle: `${hasLengths(d.stockOut?.split) ? qty(0, d.stockOut.split) : `${num(d.stockOut?.totalUnits)} units`}, ${money(d.stockOut?.totalValue)}` },
        Table({ head: ['Reason', 'Units', 'Value'], widths: ['60%', '18%', '22%'], align: ['left', 'right', 'right'],
          rows: (d.stockOut?.lines || []).map((l: any) => [l.label || l.reason, qty(l.units, l.split), money(l.value)]) })),

      d.transfers?.unitsMoved > 0 ? Section({ title: 'Moved between your own locations', subtitle: 'Your total stock does not change - it just sits somewhere else.' },
        h(Text, { style: { fontSize: 9 } }, hasLengths(d.transfers.split) ? `${qty(0, d.transfers.split)} moved` : `${num(d.transfers.unitsMoved)} ${Number(d.transfers.unitsMoved) === 1 ? 'unit' : 'units'} moved`)) : null,

      d.byLocation?.length > 0 ? Section({ title: 'By location', subtitle: 'What changed where.' },
        Table({
          head: ['Location', 'In', 'Out', 'Net change', 'Transferred in', 'Transferred out'],
          widths: ['30%', '12%', '12%', '16%', '15%', '15%'],
          align: ['left', 'right', 'right', 'right', 'right', 'right'],
          rows: d.byLocation.map((l: any) => [
            `${l.name} (${l.code})`, `+${qty(l.unitsIn, l.splitIn)}`, `-${qty(l.unitsOut, l.splitOut)}`, signedQty(l.netChange, l.splitNet),
            l.transferIn ? `+${qty(l.transferIn, l.splitTransferIn)}` : '-', l.transferOut ? `-${qty(l.transferOut, l.splitTransferOut)}` : '-'
          ])
        })) : null,

      d.topMovers?.length > 0 ? Section({ title: 'Busiest items' },
        Table({ head: ['Item', 'SKU', 'In', 'Out'], widths: ['48%', '26%', '13%', '13%'], align: ['left', 'left', 'right', 'right'],
          rows: d.topMovers.map((m: any) => [m.title || '-', m.sku || '-', `+${itemQty(m.unitsIn, m.soldBy)}`, `-${itemQty(m.unitsOut, m.soldBy)}`]) })) : null,

      d.adjustments?.length > 0 ? Section({ title: 'Manual corrections', subtitle: 'Changes somebody made by hand, rather than from an order or a delivery.' },
        Table({ head: ['Item', 'Change', 'Reason', 'By'], widths: ['38%', '14%', '26%', '22%'], align: ['left', 'right', 'left', 'left'],
          rows: d.adjustments.slice(0, 40).map((a: any) => [`${a.title || ''} ${a.sku || ''}`.trim() || '-', `${a.units >= 0 ? '+' : ''}${itemQty(a.units, a.soldBy)}`, a.reason, a.by || '-']) }),
        d.adjustments.length > 40 ? h(Text, { style: styles.sectionSub }, `and ${num(d.adjustments.length - 40)} more - see them in the app`) : null) : null,

      d.alsoToday ? Section({ title: isRange ? 'Also in these days' : 'Also on this day' },
        h(View, { style: styles.statRow },
          stat('Purchase orders raised', num(d.alsoToday.purchaseOrdersRaised), '33%'),
          stat('Purchase orders received', num(d.alsoToday.purchaseOrdersReceived), '33%'),
          stat('New items added', num(d.alsoToday.newVariantsAdded), '33%'))) : null,

      h(View, { style: styles.footer, fixed: true },
        h(Text, null, `Generated ${printedAt}${input.generatedBy ? ` by ${input.generatedBy}` : ''}`),
        h(Text, { render: ({ pageNumber, totalPages }: { pageNumber: number; totalPages: number }) => `Page ${pageNumber} of ${totalPages}` }))));

  return renderToBuffer(doc);
}
