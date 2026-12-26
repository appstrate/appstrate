// SPDX-License-Identifier: Apache-2.0

/**
 * Shared browser fixture with pre-authenticated session.
 *
 * Provides a Page whose context carries the session cookie, plus API clients for seeding data.
 * Nothing is stored in localStorage: a spec that needs an entry seeds it (`seedRolePreview`).
 */

import { test as base, expect, type Page } from "@playwright/test";
import { registerUser, createOrg, type AuthResult, type OrgResult } from "../helpers/seed.ts";
import { createApiClient, createOrgOnlyClient, type ApiClient } from "../helpers/api-client.ts";
import { ALL_SPACES, addressesOf } from "../helpers/addresses.ts";
import { stubConversation } from "../helpers/chat-path.ts";
import type { TranscriptEntry } from "../helpers/chat-transcript.ts";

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
    JSON.stringify(persona),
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
  /** Opens the page on a conversation holding `turns` (`stubConversation`). */
  openChat: (...turns: TranscriptEntry[][]) => ReturnType<typeof stubConversation>;
}

/**
 * Create a browser context signed in as `auth`. It seeds no scope: the organization and the space
 * are the address a spec navigates to (`helpers/addresses.ts`).
 */
export async function createAuthedContext(
  browser: import("@playwright/test").Browser,
  auth: AuthResult,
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
  return context;
}

export const test = base.extend<BrowserFixtures>({
  async browserCtx({ request }, use) {
    const auth = await registerUser(request);
    const org = await createOrg(request, auth.cookie);
    await use({ auth, org });
  },

  async authedPage({ browser, browserCtx }, use) {
    const context = await createAuthedContext(browser, browserCtx.auth);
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

  async openChat({ authedPage, orgOnlyClient, browserCtx: { org } }, use) {
    await use(async (...turns) => {
      const chat = await stubConversation(authedPage, orgOnlyClient, org.orgId, turns);
      await authedPage.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
      return chat;
    });
  },
});

export { expect };
