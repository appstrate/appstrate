// SPDX-License-Identifier: Apache-2.0

/**
 * An edit to a client decides the next authorization, a first-party client's included, which skips
 * the consent screen and is resolved by the provider on every request. Each case starts from a
 * restart that found the client and an authorization that used it: a copy of the row kept anywhere
 * would answer from the state before the edit.
 */

import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import { _rebuildAuthForTesting } from "@appstrate/db/auth";
import { getEnv } from "@appstrate/env";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  enableDashboardSso,
  type TestContext,
} from "../../../../../../test/helpers/auth.ts";
import { createClient, updateClient } from "../../../services/oauth-admin.ts";
import { authorizeCode } from "../../helpers/authorization-code-flow.ts";
import oidcModule from "../../../index.ts";

const app = getTestApp();
const REDIRECT_URI = "http://localhost:9931/callback";
const IDENTITY = ["openid", "profile", "email"];

describe("an edit to a first-party client", () => {
  let ctx: TestContext;
  let clientId: string;
  let clientSecret: string;

  /** Where `/oauth2/authorize` sends the signed-in member asking for `scopes`. */
  async function authorize(scopes: readonly string[]): Promise<URL> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: scopes.join(" "),
      state: "first-party-client-edits",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    });
    const res = await app.request(`/api/auth/oauth2/authorize?${query}`, {
      headers: { cookie: ctx.cookie, accept: "text/html" },
      redirect: "manual",
    });
    return new URL(res.headers.get("location")!, "http://localhost:3000");
  }

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "firstparty" });
    await enableDashboardSso(ctx.orgId);
    const client = await createClient({
      level: "org",
      referencedOrgId: ctx.orgId,
      name: "Internal tool",
      redirectUris: [REDIRECT_URI],
      scopes: [...IDENTITY, "offline_access", "runs:read"],
      isFirstParty: true,
    });
    ({ clientId, clientSecret } = client);
    await oidcModule.init!({} as never);
    _rebuildAuthForTesting();
    const first = await authorize([...IDENTITY, "runs:read"]);
    expect(first.searchParams.get("code")).toBeTruthy();
  });

  afterAll(() => {
    _rebuildAuthForTesting();
  });

  it("grants a scope added to it, with no consent screen", async () => {
    await updateClient(clientId, { scopes: [...IDENTITY, "runs:read", "schedules:read"] });
    const target = await authorize([...IDENTITY, "schedules:read"]);
    expect(target.searchParams.get("error")).toBeNull();
    expect(target.searchParams.get("code")).toBeTruthy();
  });

  it("refuses a scope removed from it", async () => {
    await updateClient(clientId, { scopes: IDENTITY });
    const target = await authorize([...IDENTITY, "runs:read"]);
    expect(target.searchParams.get("error")).toBe("invalid_scope");
  });

  it("refuses to refresh a token that holds a scope removed from it", async () => {
    const token = (body: Record<string, string>) =>
      app.request("/api/auth/oauth2/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
        },
        body: new URLSearchParams(body),
      });
    const resource = getEnv().APP_URL;
    const scope = [...IDENTITY, "offline_access", "runs:read"].join(" ");
    const { code, verifier } = await authorizeCode(app, {
      cookie: ctx.cookie,
      clientId,
      redirectUri: REDIRECT_URI,
      scope,
      resource,
    });
    const issued = await token({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      resource,
    });
    expect(issued.status, await issued.clone().text()).toBe(200);
    const { refresh_token } = (await issued.json()) as { refresh_token: string };

    await updateClient(clientId, { scopes: [...IDENTITY, "offline_access"] });
    const refreshed = await token({ grant_type: "refresh_token", refresh_token, resource });
    expect(refreshed.status).toBe(400);
    expect(((await refreshed.json()) as { error: string }).error).toBe("invalid_scope");
  });

  it("asks for consent once it is no longer first-party", async () => {
    await updateClient(clientId, { isFirstParty: false });
    const target = await authorize([...IDENTITY, "runs:read"]);
    expect(target.pathname).toBe("/api/oauth/consent");
  });
});
