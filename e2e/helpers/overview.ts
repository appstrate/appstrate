// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces »: a client mode over a hidden working space, kept per account and org in
 * `localStorage` (`appstrate:web:overview`), the way the space switcher stores the reader's pick.
 */

import type { Browser, BrowserContext } from "@playwright/test";
import { createAuthedContext } from "../fixtures/browser.fixture.ts";
import type { AuthResult } from "./seed.ts";

/** A signed-in context in « Tous les espaces », over `hiddenSpaceId` as its working space. */
export async function createOverviewContext(
  browser: Browser,
  auth: AuthResult,
  orgId: string,
  hiddenSpaceId: string,
): Promise<BrowserContext> {
  const context = await createAuthedContext(browser, auth, orgId, hiddenSpaceId);
  await context.addInitScript(
    (key) => localStorage.setItem("appstrate:web:overview", JSON.stringify({ [key]: true })),
    `${auth.userId}:${orgId}`,
  );
  return context;
}
