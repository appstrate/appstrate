// SPDX-License-Identifier: Apache-2.0

/**
 * Shared browser fixture with pre-authenticated session.
 *
 * Provides a Page with cookies and localStorage already set,
 * plus API clients for seeding data.
 */

import { test as base, expect, type Page } from "@playwright/test";
import { registerUser, createOrg, type AuthResult, type OrgResult } from "../helpers/seed.ts";
import { createApiClient, createOrgOnlyClient, type ApiClient } from "../helpers/api-client.ts";

import type { ViewAsOrgRole } from "@appstrate/core/permissions";

export const PREVIEW_STORAGE_KEY = "appstrate:web:viewAs";

export async function seedRolePreview(
  target: Page | import("@playwright/test").BrowserContext,
  persona: {
    orgId: string;
    orgRole: ViewAsOrgRole;
    space: { spaceId: string; role: string; roleLabel: string; spaceName: string } | null;
  },
) {
  await target.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    PREVIEW_STORAGE_KEY,
    JSON.stringify({ ...persona, returnSpaceId: null }),
  ] as const);
}

interface BrowserContext {
  auth: AuthResult;
  org: OrgResult;
}

interface BrowserFixtures {
  authedPage: Page;
  browserCtx: BrowserContext;
  apiClient: ApiClient;
  orgOnlyClient: ReturnType<typeof createOrgOnlyClient>;
}

/**
 * Create an authenticated browser context with org/space localStorage set. `overview` is the
 * reader's stored « Tous les espaces » choice: off by default, so a spec works in `spaceId`;
 * `null` seeds none, which the app reads as on (an organization opens on the mode).
 */
export async function createAuthedContext(
  browser: import("@playwright/test").Browser,
  auth: AuthResult,
  orgId: string,
  spaceId: string,
  { overview = false }: { overview?: boolean | null } = {},
): Promise<import("@playwright/test").BrowserContext> {
  const context = await browser.newContext();
  const sessionToken = auth.cookie.match(/better-auth\.session_token=([^;]+)/)?.[1];
  if (sessionToken) {
    await context.addCookies([
      {
        name: "better-auth.session_token",
        value: sessionToken,
        domain: "localhost",
        path: "/",
      },
    ]);
  }
  await context.addInitScript(
    ({ userId, orgId, spaceId, overview }) => {
      const key = `${userId}:${orgId}`;
      localStorage.setItem("appstrate:web:currentOrg", orgId);
      localStorage.setItem("appstrate:web:lastSpace", JSON.stringify({ [key]: spaceId }));
      // Runs on every load: `null` leaves the store to the app, which keeps what the reader picks.
      if (overview !== null) {
        localStorage.setItem("appstrate:web:overview", JSON.stringify({ [key]: overview }));
      }
    },
    { userId: auth.userId, orgId, spaceId, overview },
  );
  return context;
}

export const test = base.extend<BrowserFixtures>({
  async browserCtx({ request }, use) {
    const auth = await registerUser(request);
    const org = await createOrg(request, auth.cookie);
    await use({ auth, org });
  },

  async authedPage({ browser, browserCtx }, use) {
    const context = await createAuthedContext(
      browser,
      browserCtx.auth,
      browserCtx.org.orgId,
      browserCtx.org.defaultSpaceId,
    );
    const page = await context.newPage();
    await use(page);
    await context.close();
  },

  async apiClient({ request, browserCtx }, use) {
    await use(
      createApiClient(request, {
        cookie: browserCtx.auth.cookie,
        orgId: browserCtx.org.orgId,
        spaceId: browserCtx.org.defaultSpaceId,
      }),
    );
  },

  async orgOnlyClient({ request, browserCtx }, use) {
    await use(createOrgOnlyClient(request, browserCtx.auth.cookie, browserCtx.org.orgId));
  },
});

export { expect };
