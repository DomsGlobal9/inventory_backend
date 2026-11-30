/**
 * Suppliers on credit -- sale or return (PLAN-supplier-credit.md, 30 Nov 2026). Its own service: Inventory's screens
 * (routes/supplier-credit.routes.ts) and the boutique app (routes/internal-boutique.routes.ts) both call it. Import
 * from here, never the files inside.
 */
export { onStockMovement } from './ledger';
export type { Movement } from './ledger';
export { receive, addLines, extend, cancel, recordLoss, pay, settle, refuseIfOnCredit } from './deliveries';
export type { ReceiveInput, SettleInput, PaymentInput } from './deliveries';
export {
  getDelivery, listDeliveries, salesOf, customerPurchases, statementOf, supplierCredit, shopSummary, setTerms, changesAfter, sweepDue
} from './reads';
export { STATUS_WORDS, TERMS_WORDS, termsFrom } from './rules';
export type { Actor } from './rules';
