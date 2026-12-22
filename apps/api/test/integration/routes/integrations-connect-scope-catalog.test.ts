// SPDX-License-Identifier: Apache-2.0

/**
 * Scope-catalog enforcement on the two CALLER-FACING connect kickoffs
 * (`POST .../connect/oauth2`, `POST .../connect/session`), issue #1207.
 *
 * `body.scopes` is the only delta a caller contributes to the consent request —
 * `required_scopes` and already-granted scopes are computed server-side — and it used to
 * be validated as `z.array(z.string())` and nothing else. A scope the auth does
 * not advertise therefore travelled all the way to the provider's consent
 * screen and came back as an opaque `invalid_scope`, after the redirect, with
 * nothing naming the offending value. Now it is a 400 on `scopes` at the
 * kickoff.
 *
 * `GET /connect/start` is deliberately absent here: it replays the claims the
 * session mint signed, so the mint is the one place the check belongs.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { integrationToolBlocks } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { insertToolBlocks, orgPolicyTarget, policyTarget } from "../../helpers/tool-policy.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpace } from "../../helpers/seed.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { readConnectToken } from "../../../src/services/connect/connect-session.ts";

const app = getTestApp();
const INTEGRATION = "@myorg/gmail";

/**
 * Two oauth2 auths on purpose: `catalogued` advertises a closed scope set,
 * `open` advertises none. The pair is what separates "rejected because it is
 * undeclared" from "accepted because nothing is declared".
 */
function manifest(): IntegrationManifest {
  const oauth = (scopeCatalog?: { value: string; label: string }[]) => ({
    type: "oauth2",
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    token_endpoint: "https://oauth2.googleapis.com/token",
    required_scopes: ["openid"],
    ...(scopeCatalog ? { scope_catalog: scopeCatalog } : {}),
    authorized_uris: ["https://www.googleapis.com/**"],
    delivery: {
      http: {
        in: "header",
        name: "Authorization",
        prefix: "Bearer ",
        value: "{$credential.access_token}",
      },
    },
  });
  return {
    type: "integration",
    schema_version: "0.1",
    name: INTEGRATION,
    version: "0.1.0",
    display_name: "Gmail",
    description: "Gmail integration",
    source: {
      kind: "local",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: { command: "node", args: ["server/index.js"] },
      },
    },
    auths: {
      catalogued: oauth([
        { value: "openid", label: "OpenID" },
        { value: "gmail.readonly", label: "Read mail" },
        { value: "gmail.send", label: "Send mail" },
      ]),
      open: oauth(),
    },
    default_tools: ["read_mail"],
    tools_policy: { read_mail: { required_scopes: { catalogued: ["gmail.readonly"] } } },
  } as unknown as IntegrationManifest;
}

/** Register the OAuth client the admin would have registered, so a valid kickoff reaches 200. */
async function registerClient(ctx: TestContext, authKey: string): Promise<void> {
  const res = await app.request(`/api/integrations/${INTEGRATION}/auths/${authKey}/oauth-clients`, {
    method: "POST",
    headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: "abc", client_secret: "shh" }),
  });
  expect(res.status).toBe(201);
}

async function kickoff(
  ctx: TestContext,
  surface: "oauth2" | "session",
  authKey: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return await app.request(`/api/integrations/${INTEGRATION}/auths/${authKey}/connect/${surface}`, {
    method: "POST",
    headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * What the kickoff actually asked consent for — accepting a scope set is only
 * half the contract, relaying it verbatim is the other half.
 *
 * The two surfaces expose it differently: `session` signs the caller's set into
 * the capability token's claims and computes no union at all (required_scopes ∪
 * already-granted happen later, at `/connect/start` redemption), while `oauth2`
 * hands the caller a provider URL it will redirect to itself, so its `scope`
 * query param already carries the union with the auth's `required_scopes`.
 * `undefined` = the surface asked for no scopes at all.
 */
async function requestedScopes(
  surface: "oauth2" | "session",
  res: Response,
): Promise<string[] | undefined> {
  if (surface === "session") {
    const { connect_url: connectUrl } = (await res.json()) as { connect_url: string };
    const token = new URL(connectUrl).searchParams.get("token");
    return readConnectToken(token!)?.scopes;
  }
  const { auth_url: authUrl } = (await res.json()) as { auth_url: string };
  const scope = new URL(authUrl).searchParams.get("scope");
  return scope === null ? undefined : scope.split(" ");
}

interface ProblemBody {
  code: string;
  detail: string;
  errors?: { field: string; code: string; title?: string; message: string }[];
}

describe.each(["oauth2", "session"] as const)("connect/%s — scope catalog", (surface) => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest(),
    });
    await registerClient(ctx, "catalogued");
    await registerClient(ctx, "open");
  });

  it("accepts scopes the auth's catalog declares, and asks consent for them", async () => {
    const res = await kickoff(ctx, surface, "catalogued", {
      scopes: ["gmail.readonly", "gmail.send"],
    });
    expect(res.status).toBe(200);
    // A 200 that dropped the scopes would send the user through a consent
    // screen that grants less than the caller asked for, and the very next
    // resolution would fail on insufficient_scopes.
    expect(await requestedScopes(surface, res)).toEqual(
      surface === "session"
        ? ["gmail.readonly", "gmail.send"]
        : ["openid", "gmail.readonly", "gmail.send"],
    );
  });

  it("rejects a scope the catalog does not declare, naming it", async () => {
    const res = await kickoff(ctx, surface, "catalogued", {
      scopes: ["gmail.readonly", "drive.file"],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ProblemBody;
    expect(body.code).toBe("validation_failed");
    expect(body.errors).toEqual([
      {
        field: "scopes",
        code: "scope_not_in_catalog",
        title: "Scope Not in Catalog",
        message: "Scopes not declared in scope_catalog of auth 'catalogued': drive.file",
      },
    ]);
    // The accepted scope is not part of the complaint.
    expect(body.detail).not.toContain("gmail.readonly");
  });

  it("accepts any scope on an auth that declares no catalog", async () => {
    // No catalog = no closed set: the IdP arbitrates at consent time. Same
    // contract `validateAgentIntegrationScopes` applies to an agent selection.
    const res = await kickoff(ctx, surface, "open", { scopes: ["anything.the.idp.knows"] });
    expect(res.status).toBe(200);
    expect(await requestedScopes(surface, res)).toEqual(
      surface === "session" ? ["anything.the.idp.knows"] : ["openid", "anything.the.idp.knows"],
    );
  });

  it("refuses a scope that is not one RFC 6749 scope-token, whatever the catalog", async () => {
    // Joined with spaces into the consent request, `a b` would ask for two scopes.
    for (const scope of ["anything admin", 'quo"te', ""]) {
      const res = await kickoff(ctx, surface, "open", { scopes: [scope] });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; errors?: { field: string }[] };
      expect(body.code).toBe("validation_failed");
      expect(body.errors?.map((e) => e.field)).toEqual(["scopes[0]"]);
    }
  });

  it("accepts a kickoff that requests no scopes at all", async () => {
    const res = await kickoff(ctx, surface, "catalogued", {});
    expect(res.status).toBe(200);
    // The token carries no `scopes` claim, and the redirect asks for the integration's default
    // connection.
    expect(await requestedScopes(surface, res)).toEqual(
      surface === "session" ? undefined : ["openid", "gmail.readonly"],
    );
  });
});

describe("connect/oauth2 — scopes of a new connection", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest(),
    });
    await registerClient(ctx, "catalogued");
  });

  const asked = async (body: Record<string, unknown>) =>
    requestedScopes("oauth2", await kickoff(ctx, "oauth2", "catalogued", body));

  it("adds the scopes of the default tools only when the kickoff sends no scopes", async () => {
    expect(await asked({})).toEqual(["openid", "gmail.readonly"]);
    // An empty list is a statement: the required scopes alone.
    expect(await asked({ scopes: [] })).toEqual(["openid"]);
    expect(await asked({ scopes: ["gmail.send"] })).toEqual(["openid", "gmail.send"]);
  });

  it("leaves out the scopes of a default tool blocked in the space or by the organization", async () => {
    const detail = async () => {
      const res = await app.request(`/api/integrations/${INTEGRATION}`, {
        headers: authHeaders(ctx),
      });
      const { auths } = (await res.json()) as { auths: { auth_key: string; scopes: string[] }[] };
      return auths.find((auth) => auth.auth_key === "catalogued")!.scopes;
    };
    for (const target of [policyTarget(ctx, INTEGRATION), orgPolicyTarget(ctx, INTEGRATION)]) {
      await insertToolBlocks(target, ["read_mail"]);
      expect(await asked({})).toEqual(["openid"]);
      expect(await detail()).toEqual(["openid"]);
      // A scope the caller names is requested all the same.
      expect(await asked({ scopes: ["gmail.readonly"] })).toEqual(["openid", "gmail.readonly"]);
      await db.delete(integrationToolBlocks);
    }
    expect(await asked({})).toEqual(["openid", "gmail.readonly"]);
    expect(await detail()).toEqual(["openid", "gmail.readonly"]);
  });

  it("counts no block of another space", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await insertToolBlocks(policyTarget({ ...ctx, defaultSpaceId: other.id }, INTEGRATION), [
      "read_mail",
    ]);
    expect(await asked({})).toEqual(["openid", "gmail.readonly"]);
  });

  it("keeps an empty list in the hosted link's claims, apart from an absent one", async () => {
    const claimed = async (body: Record<string, unknown>) =>
      requestedScopes("session", await kickoff(ctx, "session", "catalogued", body));
    expect(await claimed({ scopes: [] })).toEqual([]);
    expect(await claimed({})).toBeUndefined();
  });
});
