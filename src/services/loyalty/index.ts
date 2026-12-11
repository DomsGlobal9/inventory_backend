/**
 * Loyalty points. The counter sale and returns call settleSale / settleReturn inside their own
 * transactions; everything else is the shop's screens and the daily job.
 */
export {
  getSettings, settingsForScreen, saveSettings, post, forCounter, checkSale, settleSale, settleSentOut, undoSentOut, settleReturn, previewReturn, shareOfBill, customerPoints, adjust,
  lapseQuietPoints, giveBirthdayPoints, afterSaleText, lapseDate, DEFAULT_BIRTHDAY_TEXT, DEFAULT_ANNIVERSARY_TEXT
} from './loyalty.service';
export type { LoyaltySettingsView, Actor, SaleCheck } from './loyalty.service';
export * from './rules';
