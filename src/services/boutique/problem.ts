/**
 * A refusal in words with its HTTP status, for every boutique service. On its own (3 Dec 2026, engineering audit M2)
 * so barcodes.ts can use it without loading boutique/index, which loads barcodes.ts: an import loop.
 */
export const problem = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode, message });
