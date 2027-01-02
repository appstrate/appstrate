// SPDX-License-Identifier: Apache-2.0

import { expect, type Page } from "@playwright/test";

/** What `read` gives once the page has settled: the same 100 ms apart. */
export async function steady<T>(page: Page, read: () => Promise<T>): Promise<T> {
  let last = await read();
  await expect
    .poll(async () => {
      const before = JSON.stringify(last);
      await page.waitForTimeout(100);
      last = await read();
      return JSON.stringify(last) === before;
    })
    .toBe(true);
  return last;
}
