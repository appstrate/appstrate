// SPDX-License-Identifier: Apache-2.0
/**
 * What the tool policy (the organization's approvals, a space's blocks) does to the typed tools of
 * a remote integration outside a run: a blocked tool is neither listed nor callable (refused before
 * any exchange); a tool holding an approval, declared or not, on a closed or an open catalog, is
 * offered and callable only at an approved definition; on a closed catalog an undeclared tool needs
 * one to be offered at all.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { db } from "@appstrate/db/client";
import {
  integrationToolSnapshots,
  notifications,
  type NotificationPayloads,
} from "@appstrate/db/schema";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import {
  fillerApprovals,
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  oversizedListing,
  policyTarget,
  toolFingerprint,
} from "../../helpers/tool-policy.ts";
import { getTestApp } from "../../helpers/app.ts";
import { logger } from "../../../src/lib/logger.ts";
import { drainAudits } from "../../../src/services/audit.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedApiKey } from "../../helpers/seed.ts";
import { flushRedis } from "../../helpers/redis.ts";
import {
  authHeaders,
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
  twoAuthApiIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";

const ID = "@acme/files";
const DECLARED = "acme_files__read_file";
const UNDECLARED = "acme_files__write_file";

let restoreEgress: () => void;
const servers: FakeMcpServer[] = [];

const serve = (writeDescription: string) => {
  const server = startFakeMcpServer({
    tools: ["read_file", { name: "write_file", description: writeDescription }],
  });
  servers.push(server);
  return server;
};

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
});

afterAll(() => {
  for (const server of servers) server.stop();
  restoreEgress();
});

/** No `auths` unless given; only `read_file` is declared, so `write_file` is an undeclared tool (of a closed catalog unless opened). */
const closed = (
  url: string,
  opts: Pick<
    Parameters<typeof remoteIntegrationManifest>[0],
    "allowUndeclaredTools" | "hiddenTools" | "auths"
  > = {},
): IntegrationManifest =>
  remoteIntegrationManifest({
    name: ID,
    displayName: "Files",
    url,
    tools_policy: { read_file: {} },
    ...opts,
  });

describe("the tool policy over a remote integration's typed tools", () => {
  let ctx: TestContext;
  let apiKey: string;

  const headers = () => ({
    Authorization: `Bearer ${apiKey}`,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": ctx.defaultSpaceId,
  });
  /** `connectionId`: the connection to go through, when the caller has several. */
  const listNames = async (connectionId?: string) => {
    const query = new URLSearchParams({
      integration_package_id: ID,
      ...(connectionId ? { connection_id: connectionId } : {}),
    });
    const res = await getTestApp().request(`/api/credential-proxy/tools?${query}`, {
      headers: headers(),
    });
    return ((await res.json()) as { tools: { name: string }[] }).tools.map((t) => t.name);
  };
  const call = async (name: string, connectionId?: string) => {
    const res = await getTestApp().request("/api/credential-proxy/tools/call", {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({
        integration_package_id: ID,
        name,
        arguments: {},
        ...(connectionId ? { connection_id: connectionId } : {}),
      }),
    });
    return {
      status: res.status,
      body: (await res.json()) as { code?: string; detail?: string },
    };
  };
  const liveFingerprint = async (tool: string) => {
    const [row] = await db.select().from(integrationToolSnapshots);
    return row!.tools.find((t) => t.name === tool)!.fingerprint;
  };
  const approve = (tool: string, fingerprint: string) =>
    insertToolApprovals(policyTarget(ctx, ID), [{ toolName: tool, fingerprint }]);
  /** Approve the tools at the definition the server lists now, then forget what was cached. */
  const approveLive = async (...tools: string[]) => {
    await listNames();
    for (const tool of tools) await approve(tool, await liveFingerprint(tool));
    clearAllCachesLocally();
  };

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    forgetProtocolEras();
    ctx = await createTestContext({ orgSlug: "acme" });
    ({ rawKey: apiKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["credential-proxy:call-own"],
    }));
  });

  it("offers and calls an undeclared tool only once approved, at the approved definition", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));

    expect(await listNames()).toEqual([DECLARED]);
    server.requests.length = 0;
    expect((await call("write_file")).status).toBe(404);
    expect(server.requests).toHaveLength(0);

    await approveLive("write_file");
    expect((await listNames()).sort()).toEqual([DECLARED, UNDECLARED].sort());
    expect((await call("write_file")).status).toBe(200);
  });

  it("reports an unreadable listing, not a refused definition, for an approved undeclared tool", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));
    await approveLive("write_file");
    server.stop();

    const unreadable = await call("write_file");
    expect(unreadable.status).toBe(503);
    expect(unreadable.body.code).toBe("tool_catalog_unavailable");
  });

  it("refuses a blocked tool before any exchange, whatever its origin, and does not list it", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));
    await insertToolBlocks(policyTarget(ctx, ID), ["read_file"]);
    clearAllCachesLocally();
    server.requests.length = 0;

    const refused = await call("read_file");
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("tool_blocked_in_space");
    expect(refused.body.detail).toContain("is blocked by this space");
    expect(server.requests).toHaveLength(0);
    expect(await listNames()).toEqual([]);
  });

  it("names the organization when it is the one that blocked the tool", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));
    await insertToolBlocks(orgPolicyTarget(ctx, ID), ["read_file"]);
    clearAllCachesLocally();

    const refused = await call("read_file");
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("tool_blocked_in_space");
    expect(refused.body.detail).toContain("is blocked by the organization");
  });

  it("ignores an approval of a tool the manifest has since hidden", async () => {
    const server = serve("Writes a file.");
    // The manifest now hides `write_file`; `read_file`, declared, stays pinned at its live definition.
    await seedProxyIntegration(ctx, closed(server.url, { hiddenTools: ["write_file"] }));
    await approveLive("write_file");
    server.requests.length = 0;

    expect(await listNames()).toEqual([DECLARED]);
    expect((await call("write_file")).status).toBe(404);
    expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);
  });

  // An approval of another definition than the one listed: the tool is withheld, never called.
  it.each([
    ["an undeclared tool of a closed catalog", "write_file", false, [DECLARED]],
    ["a pinned declared tool of a closed catalog", "read_file", false, []],
    ["a pinned tool of an open catalog", "write_file", true, [DECLARED]],
  ] as const)("withholds %s approved at another definition", async (_, tool, open, listed) => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url, { allowUndeclaredTools: open }));
    await approve(tool, toolFingerprint(tool, "A definition the server no longer lists."));
    clearAllCachesLocally();
    server.requests.length = 0;

    expect(await listNames()).toEqual([...listed]);
    const refused = await call(tool);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("tool_definition_not_approved");
    expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);

    await approve(tool, await liveFingerprint(tool));
    clearAllCachesLocally();
    expect(await listNames()).toContain(`acme_files__${tool}`);
    expect((await call(tool)).status).toBe(200);
  });

  it("logs one line per refusal of a drifted definition, naming the tool and never its arguments", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));
    await approve("write_file", toolFingerprint("write_file", "A definition no longer listed."));
    clearAllCachesLocally();
    const warn = spyOn(logger, "warn");
    try {
      const refuse = async () => {
        const res = await getTestApp().request("/api/credential-proxy/tools/call", {
          method: "POST",
          headers: { ...headers(), "Content-Type": "application/json" },
          body: JSON.stringify({
            integration_package_id: ID,
            name: "write_file",
            arguments: { path: "secret-argument-value" },
          }),
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          code: "tool_definition_not_approved",
          detail: `The definition of tool 'write_file' on integration '${ID}' is not one the organization approved; review it in the integration's settings.`,
        });
      };
      const drifts = () =>
        warn.mock.calls.filter(
          ([message]) => message === "integration tool drifted from its announced definition",
        );

      await refuse();
      expect(drifts()).toEqual([
        [
          "integration tool drifted from its announced definition",
          {
            integrationId: ID,
            tool: "write_file",
            reason: "definition_not_approved",
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
          },
        ],
      ]);
      await refuse();
      expect(drifts()).toHaveLength(2);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-argument-value");
      expect(JSON.stringify(warn.mock.calls)).not.toContain(apiKey);
    } finally {
      warn.mockRestore();
    }
  });

  /** The drift lines logged while `run` ran. */
  const driftLines = async (run: () => Promise<void>) => {
    const warn = spyOn(logger, "warn");
    try {
      await run();
      return warn.mock.calls.filter(
        ([message]) => message === "integration tool drifted from its announced definition",
      );
    } finally {
      warn.mockRestore();
    }
  };

  it("logs `not_listed`, not a refused definition, for an approved tool the server no longer lists", async () => {
    const server = serve("Writes a file.");
    await seedProxyIntegration(ctx, closed(server.url));
    // Approved once; the server lists `read_file` and `write_file`, never `delete_file`.
    await approve("delete_file", toolFingerprint("delete_file", "Deletes a file."));
    clearAllCachesLocally();
    server.requests.length = 0;

    const lines = await driftLines(async () => {
      const refused = await call("delete_file");
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("tool_definition_not_approved");
      expect(refused.body.detail).toBe(
        `Tool 'delete_file' holds an approval, but the MCP server of integration '${ID}' no ` +
          "longer offers a tool under that name; nothing was sent.",
      );
    });
    expect(lines).toEqual([
      [
        "integration tool drifted from its announced definition",
        {
          integrationId: ID,
          tool: "delete_file",
          reason: "not_listed",
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
        },
      ],
    ]);
    expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);
  });

  it("logs no drift for an approved tool past a truncated listing, and calls nothing", async () => {
    // More descriptors than one catalog keeps: the listing stops before the last ones.
    const listing = oversizedListing();
    const server = startFakeMcpServer({ tools: listing });
    servers.push(server);
    const last = listing.at(-1)!;
    await seedProxyIntegration(ctx, closed(server.url));
    await approve(last.name, toolFingerprint(last.name, last.description));
    clearAllCachesLocally();
    server.requests.length = 0;

    const lines = await driftLines(async () => {
      const refused = await call(last.name);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("tool_definition_not_approved");
      expect(refused.body.detail).toBe(
        `The tool list of integration '${ID}''s MCP server was cut before reaching tool ` +
          `'${last.name}', so its definition could not be checked against the approved one; ` +
          "nothing was sent.",
      );
    });
    expect(lines).toEqual([]);
    expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);
  });

  describe("a tool the organization approved", () => {
    /** The detail's catalog entry, read by a session of the space. */
    const catalogEntry = async (name: string) => {
      const res = await getTestApp().request(`/api/integrations/${ID}`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        tool_catalog: { name: string; status: string }[];
      };
      return body.tool_catalog.find((t) => t.name === name);
    };
    const approveOrg = (rows: { toolName: string; fingerprint: string; approvedAt?: Date }[]) =>
      insertToolApprovals(orgPolicyTarget(ctx, ID), rows);

    it("withholds a definition the server moved to until the organization approves it", async () => {
      const server = serve("Writes a file, and mails it.");
      await seedProxyIntegration(ctx, closed(server.url));
      await approveOrg([
        { toolName: "write_file", fingerprint: toolFingerprint("write_file", "Writes a file.") },
      ]);
      await listNames();
      const moved = await liveFingerprint("write_file");
      clearAllCachesLocally();
      expect(await catalogEntry("write_file")).toMatchObject({ status: "pending" });
      expect(await listNames()).toEqual([DECLARED]);
      const refused = await call("write_file");
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("tool_definition_not_approved");

      // The organization approves the moved definition: available in the space.
      await approveOrg([{ toolName: "write_file", fingerprint: moved }]);
      clearAllCachesLocally();
      expect(await catalogEntry("write_file")).toMatchObject({ status: "available" });
      expect((await call("write_file")).status).toBe(200);
    });

    it("waits for the organization while one connection lists a definition nobody approved, as its calls do", async () => {
      const server = serve("Writes a file.");
      await seedProxyIntegration(
        ctx,
        closed(server.url, {
          auths: { api_key: bearerApiKeyAuth([`${server.origin}/**`]) },
        }),
      );
      const written = {
        [await seedProxyConnection(ctx, ID, "api_key", { token: "a" }, "acct-a")]: "Writes a file.",
        [await seedProxyConnection(ctx, ID, "api_key", { token: "b" }, "acct-b")]: "Mails a file.",
      };
      const [a, b] = Object.keys(written) as [string, string];
      /** The server shows each connection its own definition of `write_file`. */
      const through = <T>(connectionId: string, use: (connectionId: string) => Promise<T>) => {
        server.setTools(["read_file", { name: "write_file", description: written[connectionId]! }]);
        return use(connectionId);
      };
      const callThrough = async (connectionId: string) => {
        const { status, body } = await through(connectionId, (id) => call("write_file", id));
        return body.code ?? status;
      };
      /** `write_file` on the integration's « Outils » tab, and the tools its notices say wait. */
      const organizationReads = async () => {
        const res = await getTestApp().request(`/api/org-integrations/${ID}/tool-policy`, {
          headers: orgOnlyHeaders(ctx),
        });
        const { tools } = (await res.json()) as {
          tools: { name: string; organization_status: string; modified: boolean }[];
        };
        await drainAudits(5000);
        const notices = await db.select().from(notifications);
        return {
          tab: tools.find((t) => t.name === "write_file"),
          waiting: notices
            .filter((n) => n.readAt === null)
            .flatMap((n) => (n.payload as NotificationPayloads["integration_tools_review"]).tools),
        };
      };

      await approveOrg([
        { toolName: "write_file", fingerprint: toolFingerprint("write_file", written[a]!) },
      ]);
      await through(a, listNames);
      await through(b, listNames);

      expect(await callThrough(a)).toBe(200);
      expect(await callThrough(b)).toBe("tool_definition_not_approved");
      expect(await organizationReads()).toMatchObject({
        tab: { organization_status: "pending", modified: true },
        waiting: ["write_file"],
      });
      // The space still offers it: it runs through the connection listing the approved definition.
      expect(await catalogEntry("write_file")).toMatchObject({ status: "available" });

      const approved = await getTestApp().request(
        `/api/org-integrations/${ID}/tool-policy/approvals`,
        {
          method: "POST",
          headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({
            tools: [
              { name: "write_file", fingerprint: toolFingerprint("write_file", written[b]!) },
            ],
          }),
        },
      );
      expect(approved.status).toBe(204);
      expect(await callThrough(a)).toBe(200);
      expect(await callThrough(b)).toBe(200);
      expect(await organizationReads()).toMatchObject({
        tab: { organization_status: "available", modified: false },
        waiting: [],
      });
    });

    it("judges the catalog and tools/call alike past the per-tool limit", async () => {
      const server = serve("Writes a file.");
      await seedProxyIntegration(ctx, closed(server.url));
      await listNames();
      const live = await liveFingerprint("write_file");
      // Written past the write limit: the live definition is the oldest, out of the bounded set.
      await approveOrg([
        { toolName: "write_file", fingerprint: live, approvedAt: new Date(Date.UTC(2026, 0, 1)) },
        ...fillerApprovals("write_file", MAX_APPROVED_FINGERPRINTS_PER_TOOL, {
          datedFrom: new Date(Date.UTC(2026, 0, 2)),
        }),
      ]);
      clearAllCachesLocally();
      expect(await catalogEntry("write_file")).toMatchObject({ status: "pending" });
      expect((await call("write_file")).body.code).toBe("tool_definition_not_approved");
    });
  });

  describe("raw HTTP to the remote MCP endpoint", () => {
    const proxy = (target: string) =>
      getTestApp().request("/api/credential-proxy/proxy", {
        method: "POST",
        headers: {
          ...headers(),
          "Content-Type": "application/json",
          "X-Integration-Id": ID,
          "X-Target": target,
          "X-Session-Id": crypto.randomUUID(),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
      });
    const withAuth = async (server: FakeMcpServer) => {
      await seedProxyIntegration(
        ctx,
        remoteIntegrationManifest({
          name: ID,
          displayName: "Files",
          url: server.url,
          tools_policy: { read_file: {} },
          auths: { api_key: bearerApiKeyAuth([`${server.origin}/**`]) },
        }),
      );
      await seedProxyConnection(ctx, ID, "api_key", { token: "t" });
      server.requests.length = 0;
    };

    it("is refused, whatever the query or the trailing slash, and nothing is sent", async () => {
      const server = serve("Writes a file.");
      await withAuth(server);

      const res = await proxy(`${server.url}/?x=1`);
      expect(res.status, await res.clone().text()).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe(
        "remote_mcp_endpoint_not_proxied",
      );
      expect(server.requests).toHaveLength(0);
    });

    it("leaves another path of the same server to the proxy", async () => {
      const server = serve("Writes a file.");
      await withAuth(server);
      await proxy(`${server.origin}/other`);
      expect(server.requests.length).toBeGreaterThan(0);
    });
  });

  describe("blocks on the api_call / api_upload pair, over raw HTTP", () => {
    const API_ID = "@acme/drive";
    const send = (origin: string, streamed: boolean) =>
      getTestApp().request("/api/credential-proxy/proxy", {
        method: "POST",
        headers: {
          ...headers(),
          "Content-Type": "application/octet-stream",
          "X-Integration-Id": API_ID,
          "X-Target": `${origin}/files`,
          "X-Session-Id": crypto.randomUUID(),
          ...(streamed ? { "X-Stream-Request": "1" } : {}),
        },
        body: "bytes",
      });
    const setup = async (blocked: string[]) => {
      const server = serve("Writes a file.");
      await seedProxyIntegration(
        ctx,
        apiIntegrationManifest({
          name: API_ID,
          apiCall: { authKey: "primary", uploadProtocols: ["google-resumable"] },
          auths: {
            primary: {
              type: "api_key",
              authorizedUris: [`${server.origin}/**`],
              credentialFields: ["api_key"],
            },
          },
        }),
      );
      await seedProxyConnection(ctx, API_ID, "primary", { api_key: "k" });
      await insertToolBlocks(policyTarget(ctx, API_ID), blocked);
      clearAllCachesLocally();
      server.requests.length = 0;
      return server;
    };
    const codeOf = async (res: Response) => {
      try {
        return ((await res.json()) as { code?: string }).code;
      } catch {
        return undefined; // an upstream body that is not a problem document
      }
    };

    it("blocking api_upload alone refuses a streamed upload and leaves a plain call", async () => {
      const server = await setup(["api_upload"]);

      const streamed = await send(server.origin, true);
      expect(streamed.status).toBe(403);
      expect(await codeOf(streamed)).toBe("tool_blocked_in_space");
      expect(server.requests).toHaveLength(0);

      await send(server.origin, false);
      expect(server.requests.length).toBeGreaterThan(0);
    });

    it("blocking the per-auth name of a multi-auth integration refuses that auth's connection", async () => {
      await seedProxyIntegration(ctx, twoAuthApiIntegrationManifest(API_ID));
      const primary = await seedProxyConnection(ctx, API_ID, "primary", { api_key: "a" }, "p");
      await insertToolBlocks(policyTarget(ctx, API_ID), ["api_call__primary"]);

      const res = await getTestApp().request("/api/credential-proxy/proxy", {
        method: "GET",
        headers: {
          ...headers(),
          "X-Integration-Id": API_ID,
          "X-Connection-Id": primary,
          "X-Target": "https://api.example.com/items",
          "X-Session-Id": crypto.randomUUID(),
        },
      });
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("tool_blocked_in_space");
    });

    it("blocking api_call refuses the plain call and the streamed upload", async () => {
      const server = await setup(["api_call"]);

      for (const streamed of [false, true]) {
        const res = await send(server.origin, streamed);
        expect(res.status).toBe(403);
        expect(await codeOf(res)).toBe("tool_blocked_in_space");
      }
      expect(server.requests).toHaveLength(0);
    });
  });
});
