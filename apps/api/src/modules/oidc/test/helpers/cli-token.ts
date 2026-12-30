// SPDX-License-Identifier: Apache-2.0

import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { deviceCode, session, user } from "@appstrate/db/schema";
import type { getTestApp } from "../../../../../test/helpers/app.ts";
import type { TestContext } from "../../../../../test/helpers/auth.ts";

/**
 * Mint a device-flow JWT (`oauth2-instance`) for `ctx.user`: the interactive CLI's login. The caller
 * has registered the client (`ensureCliClient`).
 */
export async function mintCliToken(
  app: ReturnType<typeof getTestApp>,
  ctx: TestContext,
): Promise<string> {
  // Platform realm is the default for BA's `databaseHooks.user.create.before`
  // but we assert it explicitly to match the cli-token-flow pattern — the
  // device-flow plugin refuses users in non-platform realms.
  await db.update(user).set({ realm: "platform" }).where(eq(user.id, ctx.user.id));
  await db.update(session).set({ realm: "platform" }).where(eq(session.userId, ctx.user.id));

  // Device-flow dance — code, approve, exchange.
  const codeRes = await app.request("/api/auth/device/code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: "appstrate-cli",
      scope: "openid profile email offline_access",
    }),
  });
  expect(codeRes.status).toBe(200);
  const code = (await codeRes.json()) as { device_code: string; user_code: string };

  // BA 1.7: claim the code (GET /device) before approving.
  await app.request(`/api/auth/device?user_code=${encodeURIComponent(code.user_code)}`, {
    headers: { Cookie: ctx.cookie },
  });
  const approveRes = await app.request("/api/auth/device/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: JSON.stringify({ userCode: code.user_code }),
  });
  expect(approveRes.status).toBe(200);

  await db
    .update(deviceCode)
    .set({ lastPolledAt: new Date(Date.now() - 10_000) })
    .where(eq(deviceCode.deviceCode, code.device_code));

  const tokenRes = await app.request("/api/auth/cli/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: code.device_code,
      client_id: "appstrate-cli",
    }),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}
