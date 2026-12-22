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

/** One decimal, and never « 0 % » over a failure nor « 100 % » over a success: « < 0,1 % », « > 99,9 % ». */
export function failureRate({ calls, failed }: { calls: number; failed: number }): string {
  const say = (ratio: number) => formatPercent(ratio, { maximumFractionDigits: 1 });
  const rate = say(failed / calls);
  if (failed > 0 && rate === say(0)) return `< ${say(0.001)}`;
  if (failed < calls && rate === say(1)) return `> ${say(0.999)}`;
  return rate;
}
