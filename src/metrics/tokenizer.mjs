/**
 * Vendored `cl100k_base` reference tokenizer (lazy-loaded, zero npm install deps).
 * Measures exact reference token savings up to 10M chars in detached workers
 * (and up to 1M chars synchronously for inline callers).
 */

import { createRequire } from 'node:module';

export const MAX_SYNC_TOKENIZER_CHARS = 1_000_000;
export const MAX_TOKENIZER_CHARS = 10_000_000;
const requireLocal = createRequire(import.meta.url);
let countCl100k = null;

export function countTokensMetrics(rawText, cleanedText, { maxChars = MAX_TOKENIZER_CHARS } = {}) {
  if (typeof rawText !== 'string' || typeof cleanedText !== 'string') {
    return { tokenizer: null, tokenStatus: 'unavailable', rawTokens: null, outTokens: null, savedTokens: null };
  }
  if (rawText === cleanedText) {
    return { tokenizer: null, tokenStatus: 'unchanged', rawTokens: null, outTokens: null, savedTokens: null };
  }
  if (Math.max(rawText.length, cleanedText.length) > maxChars) {
    return { tokenizer: null, tokenStatus: 'over_limit', rawTokens: null, outTokens: null, savedTokens: null };
  }
  try {
    if (!countCl100k) {
      ({ countTokens: countCl100k } = requireLocal('./vendor/gpt-tokenizer/cjs/encoding/cl100k_base.js'));
    }
    const rawTokens = countCl100k(rawText);
    const outTokens = countCl100k(cleanedText);
    return {
      tokenizer: 'cl100k_base',
      tokenStatus: 'exact',
      rawTokens,
      outTokens,
      savedTokens: rawTokens - outTokens
    };
  } catch {
    return { tokenizer: null, tokenStatus: 'error', rawTokens: null, outTokens: null, savedTokens: null };
  }
}
