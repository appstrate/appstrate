// SPDX-License-Identifier: Apache-2.0

/** What a part of this package speaks with: its host gives the words, the package has no i18n runtime. */
export interface Words {
  t: (key: string, params?: Record<string, string | number>) => string;
  /** BCP 47 language of numbers, sizes and durations. */
  locale: string;
}
