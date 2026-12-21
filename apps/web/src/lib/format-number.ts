// SPDX-License-Identifier: Apache-2.0

import i18n from "../i18n";

/** A count in the interface's language, not the browser's (`toLocaleString()`). */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(i18n.language).format(value);
}

/** A share between 0 and 1 (« 42 % »), whole unless `options` asks for decimals or a sign. */
export function formatPercent(ratio: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(i18n.language, { style: "percent", ...options }).format(ratio);
}

/** One decimal: over thousands of calls, a few failures would round to none. */
export function failureRate({ calls, failed }: { calls: number; failed: number }): string {
  return formatPercent(failed / calls, { maximumFractionDigits: 1 });
}
