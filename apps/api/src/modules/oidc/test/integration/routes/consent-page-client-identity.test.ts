// SPDX-License-Identifier: Apache-2.0

/**
 * What the consent page shows of a client that registered itself, over the real authorize flow:
 * the host this authorization's code goes to, the host of its metadata document, and a warning
 * when the code goes to a program of the user's device. All of it comes from the request the
 * server signed, and a query it did not sign shows nothing. Of a client an operator provisioned, the
 * page says what the resources of the request leave its token.
 */

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as cimdTransport from "@better-auth/cimd/node";
import { getEnv } from "@appstrate/env";
import { oauthClient, oauthConsent } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { createTestContext } from "../../../../../../test/helpers/auth.ts";
import { db, truncateAll } from "../../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../../test/helpers/redis.ts";
import { getMcpOrgResourceUri } from "../../../../../lib/audiences.ts";
import mcpModule from "../../../../mcp/index.ts";
import oidcModule from "../../../index.ts";
import { resetOidcGuardsLimiters } from "../../../auth/guards.ts";
import { signedAuthorizationQuery } from "../../helpers/authorization-code-flow.ts";

const app = getTestApp({ modules: [oidcModule] });

const HTTPS_REDIRECT = "https://client.example/callback";
const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";

async function registerDcr(): Promise<string> {
  const res = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Self-named client",
      redirect_uris: [HTTPS_REDIRECT, LOOPBACK_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  return String(((await res.json()) as { client_id: string }).client_id);
}

async function consentPage(query: string): Promise<{ status: number; html: string }> {
  const res = await app.request(`/api/oauth/consent${query}`);
  return { status: res.status, html: (await res.text()).replace(/\s+/g, " ") };
}

/** The form of "Autoriser" (`accept`) or "Refuser", as the browser that received `page` submits it. */
async function submittedForm(page: Response, accept: boolean, session = ""): Promise<RequestInit> {
  const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())![1]!;
  return {
    method: "POST",
    headers: {
      accept: "text/html",
      cookie: [session, ...page.headers.getSetCookie().map((c) => c.split(";")[0])].join("; "),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ _csrf: csrf, accept: String(accept) }).toString(),
  };
}

describe("consent page of a self-registered client", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
  });

  afterEach(() => {
    setSystemTime();
  });

  it("names the redirect host of this request, among those the client registered", async () => {
    const clientId = await registerDcr();
    const scope = "openid mcp:read mcp:invoke";
    const web = await consentPage(
      await signedAuthorizationQuery(app, { clientId, redirectUri: HTTPS_REDIRECT, scope }),
    );
    expect(web.status).toBe(200);
    expect(web.html).toContain("<dt>Accès transmis à</dt> <dd>client.example</dd>");
    expect(web.html).not.toContain('class="warning"');
    expect(web.html).not.toContain("Application publiée par");

    // The port is chosen at run time (RFC 8252 §7.3); the registration names none.
    const redirectUri = "http://127.0.0.1:53692/callback";
    const loopback = await consentPage(
      await signedAuthorizationQuery(app, { clientId, redirectUri, scope }),
    );
    expect(loopback.html).toContain("<dt>Accès transmis à</dt> <dd>127.0.0.1</dd>");
    expect(loopback.html).toContain('class="warning"');
  });

  it("reads as read-only when the request asks for mcp:read alone", async () => {
    const clientId = await registerDcr();
    const { html } = await consentPage(
      await signedAuthorizationQuery(app, {
        clientId,
        redirectUri: HTTPS_REDIRECT,
        scope: "openid mcp:read",
      }),
    );
    expect(html).toContain("Accès en lecture seule");
  });

  it("names the host of the metadata document a client identifies by", async () => {
    // A public address keeps the real client_id check and needs no DNS; the transport is replaced.
    const clientId = "https://93.184.216.77/client.json";
    const fetchDocument = spyOn(cimdTransport, "fetchClientMetadataResource").mockImplementation(
      async () =>
        Response.json({
          client_id: clientId,
          client_name: "Document client",
          redirect_uris: [LOOPBACK_REDIRECT],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
    );
    try {
      const { html } = await consentPage(
        await signedAuthorizationQuery(app, {
          clientId,
          redirectUri: LOOPBACK_REDIRECT,
          scope: "openid mcp:read",
        }),
      );
      expect(html).toContain("<dt>Application publiée par</dt> <dd>93.184.216.77</dd>");
      expect(html).toContain("<dt>Accès transmis à</dt> <dd>127.0.0.1</dd>");
    } finally {
      fetchDocument.mockRestore();
    }
  });

  it("sends a refusal back to the client, with no code and no consent stored", async () => {
    const { cookie } = await createTestContext({ orgSlug: "consentrefused" });
    const clientId = await registerDcr();
    const query = await signedAuthorizationQuery(app, {
      clientId,
      redirectUri: HTTPS_REDIRECT,
      scope: "openid mcp:read",
    });
    const page = await app.request(`/api/oauth/consent${query}`, { headers: { cookie } });
    const refused = await app.request(
      `/api/oauth/consent${query}`,
      await submittedForm(page, false, cookie),
    );
    expect(refused.status).toBe(302);
    const callback = new URL(refused.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe(HTTPS_REDIRECT);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("state")).toBe("signed-authorization-query");
    expect(callback.searchParams.has("code")).toBe(false);
    expect(await db.select().from(oauthConsent)).toEqual([]);
  });

  it("shows nothing of a request the server did not sign, or signed too long ago", async () => {
    const clientId = await registerDcr();
    const signed = await signedAuthorizationQuery(app, {
      clientId,
      redirectUri: LOOPBACK_REDIRECT,
      scope: "openid mcp:read mcp:invoke",
    });
    const changed = (name: string, value: string) => {
      const query = new URLSearchParams(signed);
      query.set(name, value);
      return `?${query}`;
    };
    const unsigned = new URLSearchParams(signed);
    unsigned.delete("sig");
    for (const query of [
      changed("redirect_uri", HTTPS_REDIRECT),
      changed("scope", "openid mcp:read"),
      `?${unsigned}`,
    ]) {
      const { status, html } = await consentPage(query);
      expect(status).toBe(400);
      expect(html).not.toContain("client.example");
      expect(html).not.toContain("Self-named client");
      expect(html).not.toContain('class="allow"');
    }

    const shown = await app.request(`/api/oauth/consent${signed}`);
    expect(shown.status).toBe(200);
    const form = await submittedForm(shown, true);
    setSystemTime(new Date(Date.now() + 3_600_000));
    expect((await consentPage(signed)).status).toBe(400);
    const submitted = await app.request(`/api/oauth/consent${signed}`, form);
    expect(submitted.status).toBe(400);
    expect(submitted.headers.get("content-type")).toContain("text/html");
  });
});

describe("consent page of a client an operator provisioned", () => {
  const platform = getTestApp();
  const FULL_REACH = "elle ne le restreint pas";
  const READ_ONLY = "Accès en lecture seule";

  it("says the scopes limit the token only when every resource asked for is an MCP one", async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
    const ctx = await createTestContext({ orgSlug: "consentres" });
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
    const clientId = "operator-client";
    await db.insert(oauthClient).values({
      id: clientId,
      clientId,
      name: "Operator client",
      redirectUris: [HTTPS_REDIRECT],
      scopes: ["openid", "mcp:read"],
      level: "instance",
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      requirePKCE: true,
    });
    const mcp = getMcpOrgResourceUri(ctx.orgId);
    const api = getEnv().APP_URL;
    for (const [resource, said, unsaid] of [
      [mcp, READ_ONLY, FULL_REACH],
      [api, FULL_REACH, READ_ONLY],
      [[mcp, api], FULL_REACH, READ_ONLY],
      [undefined, FULL_REACH, READ_ONLY],
    ] as const) {
      const query = await signedAuthorizationQuery(platform, {
        clientId,
        redirectUri: HTTPS_REDIRECT,
        scope: "openid mcp:read",
        ...(resource ? { resource } : {}),
      });
      const res = await platform.request(`/api/oauth/consent${query}`);
      expect(res.status).toBe(200);
      const html = (await res.text()).replace(/\s+/g, " ");
      expect(html).toContain(said);
      expect(html).not.toContain(unsaid);
    }
  });
});
