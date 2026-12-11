// SPDX-License-Identifier: Apache-2.0

/** Code-unit order: the same on every host, where `localeCompare` follows a locale. */
export function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
