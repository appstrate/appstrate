// SPDX-License-Identifier: Apache-2.0

/**
 * Guard test for the request-scoped social override.
 *
 * The OIDC module's `before` hook sets the tenant's creds from a callee, after
 * `await`s, and Better Auth then runs the endpoint in its own continuation. An
 * `AsyncLocalStorage.enterWith` made there is invisible to that continuation,
 * which is why the override is a mutable scope installed per request by
 * `runWithSocialOverrideScope`. These tests pin both halves: the creds reach
 * the caller's continuation, and two concurrent requests never see each
 * other's.
 */

import { describe, it, expect } from "bun:test";
import {
  enterSocialOverride,
  getSocialOverride,
  runWithSocialOverrideScope,
} from "@appstrate/db/auth";

/** What the plugin's hook does: resolve after an await, then set the override. */
async function hookSetting(clientId: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 1));
  enterSocialOverride({ google: { clientId, clientSecret: `${clientId}-secret` } });
}

/** What Better Auth does: await the hook, then run the endpoint in its own continuation. */
async function simulateRequest(clientId: string): Promise<string | undefined> {
  return runWithSocialOverrideScope(async () => {
    await hookSetting(clientId);
    await new Promise((r) => setTimeout(r, 5));
    return getSocialOverride()?.google?.clientId;
  });
}

describe("social override scope", () => {
  it("makes creds set by a hook after an await visible to the rest of the request", async () => {
    expect(await simulateRequest("app-a.client")).toBe("app-a.client");
  });

  it("does not leak between concurrent requests", async () => {
    const [a, b] = await Promise.all([
      simulateRequest("app-a.client"),
      simulateRequest("app-b.client"),
    ]);
    expect(a).toBe("app-a.client");
    expect(b).toBe("app-b.client");
  });

  it("refuses to set creds outside a request scope", () => {
    expect(() => enterSocialOverride({ google: { clientId: "x", clientSecret: "y" } })).toThrow();
    expect(getSocialOverride()).toBeUndefined();
  });
});
