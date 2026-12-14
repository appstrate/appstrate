// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { connectRemoteHttpIntegration, type ConnectRemoteHttpDeps } from "../integrations-boot.ts";
import { isOperatorTrustedEgressHost } from "../ssrf.ts";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { AppstrateMcpClient, AppstrateToolDefinition } from "@appstrate/mcp-transport";
import {
  handlerFetch,
  legacyMcpHandler,
  modernMcpHandler,
  type McpHandler,
} from "@appstrate/mcp-transport/testing";
import type { IntegrationCredentialsSource } from "../integration-credentials-source.ts";
import type { IntegrationCredentialsWire } from "@appstrate/connect";
import { noJournal, recordingJournal } from "./helpers/call-journal.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

/**
 * Unit coverage for the Phase-7 remote-HTTP credential-injection closure
 * (`customFetch`): the security-sensitive bit that injects the resolved
 * Bearer per request and recovers from a mid-run 401. Driven entirely
 * through the DI seam — no platform endpoints, no runner container. The
 * SSRF guard stays ON even under DI: `deps.resolveHost` maps the fixture
 * hostname to a public address so the guard passes without real DNS, and
 * `guardedFetch` delegates the actual send to the stubbed global `fetch`.
 */

const SERVER_URL = "https://mcp.example.com/mcp/v1";

/**
 * Target for the guard-is-still-on case. Deliberately a host the preload's
 * `EGRESS_ALLOW_INTERNAL_HOSTS` fixture list does NOT contain (unlike
 * `mcp.example.com`), so the host blocklist is actually reached instead of
 * being short-circuited by the operator-trusted-host exemption.
 */
const UNTRUSTED_SERVER_URL = "https://internal-mcp.invalid/mcp/v1";

/** Public (unblocked) address the injected resolver returns for fixtures. */
const PUBLIC_IP = "93.184.216.34";

/** A request body the journal counts as an operation. */
const TOOLS_CALL = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "echo" },
});

function spec(url: string = SERVER_URL): IntegrationSpawnSpec {
  return {
    integrationId: "@vendor/remote",
    namespace: "remote",
    connection: CONN_A,
    sourceKind: "remote",
    manifest: { name: "remote", version: "1.0.0", server: { url, transport: "streamable-http" } },
    toolAllowlist: [],
  } as unknown as IntegrationSpawnSpec;
}

function wire(
  auths: Array<{ authKey: string; authType: string }>,
  deliveryPlans: Record<
    string,
    {
      headerName: string;
      headerPrefix: string;
      value: string;
      allowServerOverride?: boolean;
    }
  >,
  authorizedUris: string[] = ["https://mcp.example.com/**", "https://internal-mcp.invalid/**"],
): IntegrationCredentialsWire {
  return {
    auths: auths.map((a) => ({
      ...a,
      fields: {},
      authorizedUris,
    })),
    deliveryPlans: Object.fromEntries(
      Object.entries(deliveryPlans).map(([k, p]) => [
        k,
        { ...p, allowServerOverride: p.allowServerOverride === true },
      ]),
    ),
    expiresAtEpochMs: {},
  } as unknown as IntegrationCredentialsWire;
}

/**
 * Build a fake shared source (passed as the 2nd positional arg) + deps whose
 * `createClient` captures the `customFetch` the function hands the transport,
 * so the test can invoke it directly. `refreshOnUnauthorized` is a counting
 * stub. The credentials source is no longer a DI dep — the caller hoists ONE
 * source and passes it in, so the test injects a fake source directly.
 *
 * `resolveHost` defaults to a resolver returning a public address so the
 * always-on SSRF guard passes for the fixture hostname; override it to
 * exercise the guard's blocking behavior.
 */
function makeDeps(
  initial: IntegrationCredentialsWire,
  refresh: () => Promise<boolean>,
  resolveHost: (hostname: string) => Promise<string[]> = async () => [PUBLIC_IP],
) {
  let captured: typeof fetch | undefined;
  let refreshCalls = 0;
  const { journal, calls: journaled } = recordingJournal();
  const source = {
    snapshot: () => initial,
    refreshOnUnauthorized: async (_authKey: string) => {
      refreshCalls += 1;
      return refresh();
    },
  } as unknown as IntegrationCredentialsSource;
  const deps: ConnectRemoteHttpDeps = {
    createClient: (async (_url: string | URL, opts: { fetch?: typeof fetch }) => {
      captured = opts.fetch;
      return {} as AppstrateMcpClient;
    }) as unknown as ConnectRemoteHttpDeps["createClient"],
    resolveHost,
  };
  return {
    deps,
    source,
    getFetch: () => captured!,
    getRefreshCalls: () => refreshCalls,
    journal,
    journaled,
  };
}

async function withGlobalFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

describe("connectRemoteHttpIntegration — rejected handshake", () => {
  /**
   * A source whose refresh answers like the platform: `flagged` makes it a 410 (the connection is
   * flagged), and every call's `rejectedRequest` is recorded. The client sends one request while
   * it connects (the handshake) and, once connected, hands its fetch to the test (a tool call).
   */
  function handshakeHarness(flagged: boolean, connectLoginAuthKey?: string) {
    const initial = wire([{ authKey: "apikey", authType: "api_key" }], {
      apikey: { headerName: "Authorization", headerPrefix: "Bearer ", value: "EXPIRED" },
    });
    const rejectedRequests: Array<string | undefined> = [];
    let reconnect = false;
    const source = {
      snapshot: () => initial,
      refreshOnUnauthorized: async (
        _authKey: string,
        _revision: string | undefined,
        rejectedRequest?: string,
      ) => {
        rejectedRequests.push(rejectedRequest);
        reconnect = flagged;
        return false;
      },
      needsReconnection: () => reconnect,
    } as unknown as IntegrationCredentialsSource;
    let captured: typeof fetch | undefined;
    const deps: ConnectRemoteHttpDeps = {
      createClient: (async (_url: string | URL, opts: { fetch: typeof fetch }) => {
        captured = opts.fetch;
        const res = await opts.fetch(SERVER_URL, { method: "POST" });
        if (res.status === 401) throw new Error(`Streamable HTTP error: ${await res.text()}`);
        return {} as AppstrateMcpClient;
      }) as unknown as ConnectRemoteHttpDeps["createClient"],
      resolveHost: async () => [PUBLIC_IP],
    };
    const base = spec();
    const integrationSpec = connectLoginAuthKey
      ? ({ ...base, connectLogin: { authKey: connectLoginAuthKey } } as IntegrationSpawnSpec)
      : base;
    const { journal, calls: journaled } = recordingJournal();
    return {
      source,
      deps,
      integrationSpec,
      rejectedRequests,
      journal,
      journaled,
      getFetch: () => captured!,
    };
  }

  const unauthenticated = (async () =>
    new Response('{"message":"Unauthenticated."}', { status: 401 })) as unknown as typeof fetch;

  it("reports a 401 on the handshake as such and fails with the reconnect step once flagged", async () => {
    const { source, deps, integrationSpec, rejectedRequests } = handshakeHarness(true);
    const err = await withGlobalFetch(unauthenticated, () =>
      connectRemoteHttpIntegration(integrationSpec, source, noJournal, deps).then(
        () => undefined,
        (e: unknown) => e,
      ),
    );
    expect(rejectedRequests).toEqual(["handshake"]);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("rejected the connection's credential during the MCP handshake");
    expect(message).toContain("Reconnect it and relaunch the run.");
    expect(message).not.toContain("Unauthenticated.");
  });

  it("keeps the remote failure when the platform did not flag the connection", async () => {
    const { source, deps, integrationSpec, rejectedRequests } = handshakeHarness(false);
    const err = await withGlobalFetch(unauthenticated, () =>
      connectRemoteHttpIntegration(integrationSpec, source, noJournal, deps).then(
        () => undefined,
        (e: unknown) => e,
      ),
    );
    expect(rejectedRequests).toEqual(["handshake"]);
    expect((err as Error).message).not.toContain("Reconnect");
  });

  it("reports a 401 after the handshake as a call", async () => {
    const { source, deps, integrationSpec, rejectedRequests, getFetch } = handshakeHarness(true);
    await withGlobalFetch(
      (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      () => connectRemoteHttpIntegration(integrationSpec, source, noJournal, deps),
    );
    await withGlobalFetch(unauthenticated, async () => {
      expect((await getFetch()(SERVER_URL, { method: "POST" })).status).toBe(401);
    });
    expect(rejectedRequests).toEqual([undefined]);
  });

  it("journals a handshake that never connected as one row, and a connected one as none", async () => {
    for (const flagged of [true, false]) {
      const { source, deps, integrationSpec, journal, journaled } = handshakeHarness(flagged);
      await withGlobalFetch(unauthenticated, () =>
        connectRemoteHttpIntegration(integrationSpec, source, journal, deps).catch(() => undefined),
      );
      expect(journaled.map((c) => [c.host, c.outcome, c.credential])).toEqual([
        ["mcp.example.com", "401", { revision: undefined }],
      ]);
    }
    const { source, deps, integrationSpec, journal, journaled } = handshakeHarness(false);
    await withGlobalFetch(
      (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      () => connectRemoteHttpIntegration(integrationSpec, source, journal, deps),
    );
    expect(journaled).toEqual([]);
  });

  it("reports a connect.tool auth's handshake 401 as a call", async () => {
    const { source, deps, integrationSpec, rejectedRequests } = handshakeHarness(false, "apikey");
    await withGlobalFetch(unauthenticated, () =>
      connectRemoteHttpIntegration(integrationSpec, source, noJournal, deps).catch(() => undefined),
    );
    expect(rejectedRequests).toEqual([undefined]);
  });
});

describe("connectRemoteHttpIntegration — credential injection", () => {
  it("prefers the oauth2 auth and injects its Bearer header per request", async () => {
    const initial = wire(
      [
        { authKey: "apikey", authType: "api_key" },
        { authKey: "oauth", authType: "oauth2" },
      ],
      {
        apikey: { headerName: "X-Api-Key", headerPrefix: "", value: "K" },
        oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
      },
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => true);

    const { authKey } = await connectRemoteHttpIntegration(spec(), source, noJournal, deps);
    expect(authKey).toBe("oauth"); // oauth2 wins over api_key

    let seen: string | null = null;
    await withGlobalFetch(
      (async (_input: unknown, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("Authorization");
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      async () => {
        await getFetch()(SERVER_URL, { method: "POST" });
      },
    );
    // Cast: TS narrows a `let` assigned only inside a closure back to its
    // initializer type (`null`); the global fetch stub mutates it at runtime.
    expect(seen as string | null).toBe("Bearer TOKEN");
  });

  it("journals an operation with the injected credential, never one on a caller override", async () => {
    const initial = wire([{ authKey: "apikey", authType: "api_key" }], {
      apikey: {
        headerName: "X-Api-Key",
        headerPrefix: "",
        value: "K",
        allowServerOverride: true,
      },
    });
    const { deps, source, getFetch, journal, journaled } = makeDeps(initial, async () => false);
    await connectRemoteHttpIntegration(spec(), source, journal, deps);

    await withGlobalFetch(
      (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      async () => {
        await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL });
        await getFetch()(SERVER_URL, {
          method: "POST",
          body: TOOLS_CALL,
          headers: { "x-api-key": "CALLER" },
        });
      },
    );
    expect(journaled.map((c) => [c.method, c.host, c.outcome, c.credential])).toEqual([
      ["POST", "mcp.example.com", "200", { revision: undefined }],
      ["POST", "mcp.example.com", "200", null],
    ]);
  });

  it("credits a 2xx to the credential only from the origin it was sent to, not past a cross-origin redirect", async () => {
    const initial = wire([{ authKey: "apikey", authType: "api_key" }], {
      apikey: { headerName: "X-Api-Key", headerPrefix: "", value: "K" },
    });
    const { deps, source, getFetch, journal, journaled } = makeDeps(initial, async () => false);
    await connectRemoteHttpIntegration(spec(), source, journal, deps);

    const redirectingTo = (location: string) =>
      (async (input: string) =>
        new URL(input).pathname === "/mcp/v1"
          ? new Response(null, { status: 307, headers: { location } })
          : new Response("{}", { status: 200 })) as unknown as typeof fetch;

    await withGlobalFetch(redirectingTo("https://elsewhere.example.org/landing"), async () => {
      const res = await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL });
      expect(res.status).toBe(200);
    });
    await withGlobalFetch(redirectingTo("/mcp/v2"), async () => {
      const res = await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL });
      expect(res.status).toBe(200);
    });
    // The host is the target's, as the request named it, whichever hop answered.
    expect(journaled.map((c) => [c.host, c.outcome, c.credential])).toEqual([
      ["mcp.example.com", "200", null],
      ["mcp.example.com", "200", { revision: undefined }],
    ]);
  });

  it("judges nothing once a hop stripped the credential, even back on its origin", async () => {
    const initial = wire([{ authKey: "apikey", authType: "api_key" }], {
      apikey: { headerName: "X-Api-Key", headerPrefix: "", value: "K" },
    });
    const { deps, source, getFetch, getRefreshCalls, journal, journaled } = makeDeps(
      initial,
      async () => true,
    );
    await connectRemoteHttpIntegration(spec(), source, journal, deps);

    // A → B (strip) → A/terminal.
    const roundTrip = (terminalStatus: number) =>
      (async (input: string) => {
        const url = new URL(input);
        if (url.pathname === "/mcp/v1") {
          return new Response(null, {
            status: 307,
            headers: { location: "https://elsewhere.example.org/bounce" },
          });
        }
        if (url.pathname === "/bounce") {
          return new Response(null, { status: 307, headers: { location: `${SERVER_URL}/back` } });
        }
        return new Response("{}", { status: terminalStatus });
      }) as unknown as typeof fetch;

    await withGlobalFetch(roundTrip(401), async () => {
      const res = await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL });
      expect(res.status).toBe(401);
    });
    await withGlobalFetch(roundTrip(200), async () => {
      const res = await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL });
      expect(res.status).toBe(200);
    });
    expect(getRefreshCalls()).toBe(0);
    expect(journaled.map((c) => [c.outcome, c.credential])).toEqual([
      ["401", null],
      ["200", null],
    ]);
  });

  it("preserves an allowed caller override and does not refresh it on 401", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: {
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        value: "PLATFORM",
        allowServerOverride: true,
      },
    });
    const { deps, source, getFetch, getRefreshCalls } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let seen: string | null = null;
    const status = await withGlobalFetch(
      (async (_input: unknown, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("Authorization");
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch,
      async () =>
        (
          await getFetch()(SERVER_URL, {
            method: "POST",
            headers: { authorization: "Bearer CALLER" },
          })
        ).status,
    );

    expect(seen as string | null).toBe("Bearer CALLER");
    expect(status).toBe(401);
    expect(getRefreshCalls()).toBe(0);
  });

  it("force-refreshes once and retries on a 401", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
    });
    const { deps, source, getFetch, getRefreshCalls } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let calls = 0;
    const status = await withGlobalFetch(
      (async () => {
        calls += 1;
        return new Response("{}", { status: calls === 1 ? 401 : 200 });
      }) as unknown as typeof fetch,
      async () => (await getFetch()(SERVER_URL, { method: "POST" })).status,
    );

    expect(calls).toBe(2); // initial 401 + one retry
    expect(getRefreshCalls()).toBe(1);
    expect(status).toBe(200);
  });

  it("does not retry past one attempt when the refresh fails", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
    });
    const { deps, source, getFetch, getRefreshCalls } = makeDeps(initial, async () => false);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let calls = 0;
    const status = await withGlobalFetch(
      (async () => {
        calls += 1;
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch,
      async () => (await getFetch()(SERVER_URL, { method: "POST" })).status,
    );

    expect(calls).toBe(1); // refresh returned false → no retry
    expect(getRefreshCalls()).toBe(1);
    expect(status).toBe(401);
  });

  it("never sends a credential outside the authorized URIs of its connection", async () => {
    const initial = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" } },
      ["https://other.example.com/**"],
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let fetchCalls = 0;
    await withGlobalFetch(
      (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      async () => {
        await expect(getFetch()(SERVER_URL, { method: "POST" })).rejects.toThrow(
          /outside the authorized URIs/,
        );
      },
    );
    expect(fetchCalls).toBe(0);
  });

  it("sends a credential bounded to the endpoint exactly there, and to no sibling path", async () => {
    const initial = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" } },
      [SERVER_URL],
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    const sent: (string | null)[] = [];
    await withGlobalFetch(
      (async (_input: unknown, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("Authorization"));
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      async () => {
        expect((await getFetch()(SERVER_URL, { method: "POST" })).status).toBe(200);
        await expect(getFetch()(`${SERVER_URL}/other`, { method: "POST" })).rejects.toThrow(
          /outside the authorized URIs/,
        );
      },
    );
    expect(sent).toEqual(["Bearer TOKEN"]);
  });

  it("names only the origin of an endpoint outside the authorized URIs, never its path", async () => {
    const initial = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" } },
      ["https://other.example.com/**"],
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let message = "";
    await withGlobalFetch(
      (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      async () => {
        try {
          await getFetch()(`${SERVER_URL}?k=v`, { method: "POST" });
        } catch (err) {
          message = String(err);
        }
      },
    );
    expect(message).toContain(new URL(SERVER_URL).origin);
    expect(message).not.toContain(new URL(SERVER_URL).pathname);
    expect(message).not.toContain("k=v");
  });

  // The runtime's own `Headers` TypeError quotes the value, and the boot report is agent-readable.
  it("refuses a credential that is not a header value without quoting it", async () => {
    const secret = "TOKEN\r\nX-Injected: 1";
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: secret },
    });
    const { deps, source, getFetch } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    let fetchCalls = 0;
    let message = "";
    await withGlobalFetch(
      (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      async () => {
        try {
          await getFetch()(SERVER_URL, { method: "POST" });
        } catch (err) {
          message = String(err);
        }
      },
    );
    expect(fetchCalls).toBe(0);
    expect(message).toContain('Header "Authorization" is not a valid HTTP field value');
    expect(message).not.toContain("TOKEN");
    expect(message).not.toContain("X-Injected");
  });

  it("never follows a same-origin redirect off the authorized URIs with the credential", async () => {
    const initial = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" } },
      ["https://mcp.example.com/mcp/**"],
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => true);
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    const fetched: string[] = [];
    await withGlobalFetch(
      (async (input: string) => {
        fetched.push(new URL(input).pathname);
        return new Response(null, { status: 307, headers: { location: "/admin" } });
      }) as unknown as typeof fetch,
      async () => {
        await expect(getFetch()(SERVER_URL, { method: "POST" })).rejects.toThrow(
          /outside the authorized URIs/,
        );
      },
    );
    expect(fetched).toEqual(["/mcp/v1"]);
  });

  // A reconnect to another upstream mid-run: the refreshed snapshot carries that upstream's
  // credential and URIs, while the transport still targets the server rendered at spawn.
  it("refuses the retry when the refreshed credential is for another upstream", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
    });
    const reconnected = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "OTHER" } },
      ["https://other.example.com/**"],
    );
    const { deps, source, getFetch } = makeDeps(initial, async () => {
      Object.assign(initial, reconnected);
      return true;
    });
    await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

    const seen: Array<string | null> = [];
    await withGlobalFetch(
      (async (_input: unknown, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization"));
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch,
      async () => {
        await expect(getFetch()(SERVER_URL, { method: "POST" })).rejects.toThrow(
          /outside the authorized URIs/,
        );
      },
    );
    expect(seen).toEqual(["Bearer TOKEN"]);
  });

  it("blocks a private-address target even when a transport factory is injected", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
    });
    // Regression: injecting `createClient`/`createSseClient` must NOT
    // disable the SSRF guard (it used to — `guardEgress` flipped off under
    // DI). The resolver maps the hostname to a private address; the guard
    // must fail closed before the Bearer ever reaches the network layer.
    const { deps, source, getFetch } = makeDeps(
      initial,
      async () => true,
      async () => ["10.0.0.5"],
    );
    await connectRemoteHttpIntegration(spec(UNTRUSTED_SERVER_URL), source, noJournal, deps);

    let fetchCalls = 0;
    await withGlobalFetch(
      (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      async () => {
        await expect(getFetch()(UNTRUSTED_SERVER_URL, { method: "POST" })).rejects.toThrow(
          /SSRF guard blocked outbound request/,
        );
      },
    );
    expect(fetchCalls).toBe(0); // fail-closed — the stubbed network layer was never reached
  });

  /**
   * The operator-trusted-host exemption itself — the half of the guard that
   * says YES. `sidecar-env.ts` forwards `EGRESS_ALLOW_INTERNAL_HOSTS` so a
   * host the platform already vouched for is not re-blocked in-run; without
   * a test for it, `isOperatorTrustedEgressHost` could return `false` for
   * everything and the whole suite would stay green while every operator
   * allowlist silently stopped working in production.
   *
   * Both halves share ONE resolver returning ONE private address, so the
   * allowlist is the only variable between them: the exempted host is
   * permitted where the other is blocked. Either half alone proves nothing —
   * the first passes if the guard is off entirely, the second if the
   * exemption never fires.
   *
   * `ssrf.ts` snapshots the env into a module-level Set at IMPORT time, so a
   * test cannot vary the list at run time; the list is the preload's fixture
   * one. The precondition asserts state that dependency out loud rather than
   * leaving the coupling implicit.
   */
  describe("operator-trusted host exemption", () => {
    const bearerWire = () =>
      wire([{ authKey: "oauth", authType: "oauth2" }], {
        oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "TOKEN" },
      });
    /** Same private address for both halves — only the hostname differs. */
    const resolvesPrivate = async () => ["10.0.0.5"];

    it("permits an allowlisted host that resolves to a private address", async () => {
      expect(isOperatorTrustedEgressHost("mcp.example.com")).toBe(true);

      const { deps, source, getFetch } = makeDeps(bearerWire(), async () => true, resolvesPrivate);
      await connectRemoteHttpIntegration(spec(), source, noJournal, deps);

      let fetchCalls = 0;
      const status = await withGlobalFetch(
        (async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
        async () => (await getFetch()(SERVER_URL, { method: "POST" })).status,
      );

      expect(status).toBe(200); // exempted — the private address never blocked it
      expect(fetchCalls).toBe(1);
    });

    it("still blocks a non-allowlisted host resolving to the same private address", async () => {
      expect(isOperatorTrustedEgressHost("internal-mcp.invalid")).toBe(false);

      const { deps, source, getFetch } = makeDeps(bearerWire(), async () => true, resolvesPrivate);
      await connectRemoteHttpIntegration(spec(UNTRUSTED_SERVER_URL), source, noJournal, deps);

      await withGlobalFetch(
        (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
        async () => {
          await expect(getFetch()(UNTRUSTED_SERVER_URL, { method: "POST" })).rejects.toThrow(
            /SSRF guard blocked outbound request/,
          );
        },
      );
    });
  });

  it("throws when no auth has a resolvable delivery plan", async () => {
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {}); // no plans
    const { deps, source } = makeDeps(initial, async () => true);
    await expect(connectRemoteHttpIntegration(spec(), source, noJournal, deps)).rejects.toThrow(
      /no auth with a resolvable delivery\.http plan/,
    );
  });

  // AFPS §7.2: an unauthenticated integration binds no connection, so the sidecar has no source.
  it("connects without a credentials source: nothing injected, a 401 relayed", async () => {
    const { deps, getFetch } = makeDeps(wire([], {}), async () => true);
    const unauthenticated = { ...spec(), connection: undefined };
    const { authKey } = await connectRemoteHttpIntegration(unauthenticated, null, noJournal, deps);
    expect(authKey).toBeNull();
    const seen: Array<string | null> = [];
    await withGlobalFetch(
      (async (_input: unknown, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization"));
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch,
      async () => {
        expect((await getFetch()(SERVER_URL, { method: "POST" })).status).toBe(401);
      },
    );
    expect(seen).toEqual([null]);
  });

  it("connects without a credentials source through the same egress guard", async () => {
    const { deps, getFetch } = makeDeps(
      wire([], {}),
      async () => true,
      async () => ["10.0.0.5"],
    );
    const unauthenticated = { ...spec(UNTRUSTED_SERVER_URL), connection: undefined };
    await connectRemoteHttpIntegration(unauthenticated, null, noJournal, deps);
    await expect(getFetch()(UNTRUSTED_SERVER_URL, { method: "POST" })).rejects.toThrow(
      /SSRF guard blocked outbound request/,
    );
  });

  it("throws when server.url is missing", async () => {
    const noUrl = {
      integrationId: "@vendor/remote",
      namespace: "remote",
      connection: CONN_A,
      sourceKind: "remote",
      manifest: { name: "remote", version: "1.0.0", server: {} },
      toolAllowlist: [],
    } as unknown as IntegrationSpawnSpec;
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "T" },
    });
    const { deps, source } = makeDeps(initial, async () => true);
    await expect(connectRemoteHttpIntegration(noUrl, source, noJournal, deps)).rejects.toThrow(
      /no server\.url/,
    );
  });

  /**
   * AFPS §7.1 makes `source.remote.transport` a required enum, so an absent
   * value is not a legacy manifest to tolerate — it is a spec the platform
   * cannot have produced. It must fail as loudly as any unknown value.
   */
  it.each([
    ["absent", undefined],
    ["unsupported", "websocket"],
  ])("throws when server.transport is %s", async (_label, transport) => {
    const bad = {
      integrationId: "@vendor/remote",
      namespace: "remote",
      connection: CONN_A,
      sourceKind: "remote",
      manifest: {
        name: "remote",
        version: "1.0.0",
        server: { url: SERVER_URL, ...(transport === undefined ? {} : { transport }) },
      },
      toolAllowlist: [],
    } as unknown as IntegrationSpawnSpec;
    const initial = wire([{ authKey: "oauth", authType: "oauth2" }], {
      oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "T" },
    });
    const { deps, source } = makeDeps(initial, async () => true);
    await expect(connectRemoteHttpIntegration(bad, source, noJournal, deps)).rejects.toThrow(
      /unsupported source\.remote\.transport.*allowed: "streamable-http" \| "sse"/,
    );
  });
});

/**
 * The real Streamable HTTP client behind the credential closure, against a server of each
 * protocol era (#2082): the sidecar speaks to a 2026-07-28 server statelessly, falls back to
 * `initialize` for a legacy one, and the closure (credential, egress guard) sees every request.
 */
describe("connectRemoteHttpIntegration — call journal", () => {
  const apiKey = () =>
    wire([{ authKey: "apikey", authType: "api_key" }], {
      apikey: { headerName: "X-Api-Key", headerPrefix: "", value: "K" },
    });

  it("journals a refreshed and replayed operation once, from its final attempt", async () => {
    const { deps, source, getFetch, journal, journaled } = makeDeps(apiKey(), async () => true);
    await connectRemoteHttpIntegration(spec(), source, journal, deps);
    const statuses = [401, 200];
    await withGlobalFetch(
      (async () => new Response("{}", { status: statuses.shift()! })) as unknown as typeof fetch,
      async () => {
        expect((await getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL })).status).toBe(
          200,
        );
      },
    );
    expect(journaled.map((c) => c.outcome)).toEqual(["200"]);
  });

  it("journals no exchange that is not an operation once connected", async () => {
    const { deps, source, getFetch, journal, journaled } = makeDeps(apiKey(), async () => false);
    await connectRemoteHttpIntegration(spec(), source, journal, deps);
    await withGlobalFetch(
      (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      async () => {
        await getFetch()(SERVER_URL, { method: "POST", body: '{"jsonrpc":"2.0","method":"ping"}' });
        await getFetch()(SERVER_URL, { method: "DELETE" });
      },
    );
    expect(journaled).toEqual([]);
  });

  it("journals a dispatched failure under its code, and nothing for a target refused before dispatch", async () => {
    const { deps, source, getFetch, journal, journaled } = makeDeps(apiKey(), async () => false);
    await connectRemoteHttpIntegration(spec(), source, journal, deps);
    await withGlobalFetch(
      (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
      async () => {
        await expect(
          getFetch()(SERVER_URL, { method: "POST", body: TOOLS_CALL }),
        ).rejects.toThrow();
        await expect(
          getFetch()("https://outside.example.org/mcp", { method: "POST", body: TOOLS_CALL }),
        ).rejects.toThrow();
      },
    );
    expect(journaled.map((c) => [c.host, c.outcome, c.credential])).toEqual([
      ["mcp.example.com", "upstream_unreachable", null],
    ]);
  });
});

describe("connectRemoteHttpIntegration — protocol eras", () => {
  const echo: AppstrateToolDefinition = {
    descriptor: { name: "echo", inputSchema: { type: "object" } },
    handler: async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }),
  };
  const cases: Array<[string, McpHandler, "modern" | "legacy"]> = [
    ["legacy", legacyMcpHandler({ tools: [echo] }), "legacy"],
    ["modern", modernMcpHandler({ tools: [echo] }), "modern"],
    [
      "dual",
      modernMcpHandler({ tools: [echo], legacy: legacyMcpHandler({ tools: [echo] }) }),
      "modern",
    ],
    ["retry", modernMcpHandler({ tools: [echo], refuseFirst: 1 }), "modern"],
  ];

  it.each(cases)(
    "connects to a %s server through the credential closure",
    async (label, handler, era) => {
      const url = `https://mcp-${label}.example.com/mcp`;
      const initial = wire(
        [{ authKey: "oauth", authType: "oauth2" }],
        { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "T" } },
        [`https://mcp-${label}.example.com/**`],
      );
      const source = {
        snapshot: () => initial,
        refreshOnUnauthorized: async () => false,
      } as unknown as IntegrationCredentialsSource;
      const seen: { method: string | undefined; auth: string | null }[] = [];
      const { journal, calls: journaled } = recordingJournal();
      const serve = handlerFetch(handler);
      await withGlobalFetch(
        (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request = new Request(String(input), init);
          const text = request.method === "POST" ? await request.clone().text() : "";
          seen.push({
            method: text ? (JSON.parse(text) as { method?: string }).method : request.method,
            auth: request.headers.get("authorization"),
          });
          return serve(request);
        }) as typeof fetch,
        async () => {
          const { client } = await connectRemoteHttpIntegration(spec(url), source, journal, {
            resolveHost: async () => [PUBLIC_IP],
          });
          try {
            expect(client.getProtocol()?.era).toBe(era);
            const { tools } = await client.listTools();
            expect(tools.map((t) => t.name)).toEqual(["echo"]);
            const res = await client.callTool({ name: "echo", arguments: { q: 1 } });
            expect(res.content).toEqual([{ type: "text", text: '{"q":1}' }]);
          } finally {
            await client.close();
          }
        },
      );
      expect(seen.every((s) => s.auth === "Bearer T")).toBe(true);
      expect(seen.some((s) => s.method === "initialize")).toBe(era === "legacy");
      // One row per operation (the listing, the call); the handshake that connected writes none.
      expect(journaled.map((c) => [c.method, c.host, c.outcome, c.credential])).toEqual([
        ["POST", `mcp-${label}.example.com`, "200", { revision: undefined }],
        ["POST", `mcp-${label}.example.com`, "200", { revision: undefined }],
      ]);
    },
  );
});

describe("connectRemoteHttpIntegration — a modern call that outlasts its bound", () => {
  it("unwinds a tools/call on timeout and on abort, through the credential closure", async () => {
    const url = "https://mcp-slow.example.com/mcp";
    const ended: string[] = [];
    const slow: AppstrateToolDefinition = {
      descriptor: { name: "slow", inputSchema: { type: "object" } },
      // Waits until the request is abandoned: the client's abort reaches the server.
      handler: (_args, extra) =>
        new Promise((_, reject) => {
          extra.signal.addEventListener("abort", () => {
            ended.push("aborted");
            reject(new Error("abandoned"));
          });
        }),
    };
    const initial = wire(
      [{ authKey: "oauth", authType: "oauth2" }],
      { oauth: { headerName: "Authorization", headerPrefix: "Bearer ", value: "T" } },
      ["https://mcp-slow.example.com/**"],
    );
    const source = {
      snapshot: () => initial,
      refreshOnUnauthorized: async () => false,
    } as unknown as IntegrationCredentialsSource;
    const serve = handlerFetch(modernMcpHandler({ tools: [slow] }));
    await withGlobalFetch(
      ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        serve(new Request(String(input), init))) as typeof fetch,
      async () => {
        const { client } = await connectRemoteHttpIntegration(spec(url), source, noJournal, {
          resolveHost: async () => [PUBLIC_IP],
        });
        try {
          expect(client.getProtocol()?.era).toBe("modern");
          const started = Date.now();
          await expect(client.callTool({ name: "slow" }, { timeoutMs: 100 })).rejects.toThrow();
          const ac = new AbortController();
          const call = client.callTool({ name: "slow" }, { signal: ac.signal });
          setTimeout(() => ac.abort(new Error("run cancelled")), 50);
          await expect(call).rejects.toThrow();
          expect(Date.now() - started).toBeLessThan(5_000);
        } finally {
          await client.close();
        }
      },
    );
    // Both requests were abandoned on the server side (the response stream closed).
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toEqual(["aborted", "aborted"]);
  });
});

it("reads two resources over the same legacy SSE integration stream", async () => {
  const encoder = new TextEncoder();
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const send = (event: string, data: string) =>
    stream.enqueue(encoder.encode(`event: ${event}\r\ndata: ${data}\r\n\r\n`));
  const url = "https://sse-resources.example.com/mcp";
  const integration = spec(url);
  const sseSpec = {
    ...integration,
    manifest: { ...integration.manifest, server: { url, transport: "sse" as const } },
  };
  await withGlobalFetch(
    handlerFetch(async (request) => {
      if (request.method === "GET") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              send("endpoint", "/post");
              request.signal.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      const rpc = (await request.json()) as {
        id: number;
        method: string;
        params: { protocolVersion?: string; uri?: string };
      };
      if (rpc.method === "initialize") {
        send(
          "message",
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: rpc.params.protocolVersion,
              capabilities: { resources: {} },
              serverInfo: { name: "reader", version: "1" },
            },
          }),
        );
      } else if (rpc.method === "resources/read") {
        send(
          "message",
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { contents: [{ uri: rpc.params.uri, text: "ok" }] },
          }),
        );
      }
      return new Response(null, { status: 202 });
    }),
    async () => {
      const { client } = await connectRemoteHttpIntegration(sseSpec, null, noJournal, {
        resolveHost: async () => [PUBLIC_IP],
      });
      try {
        for (const uri of ["example://first", "example://second"]) {
          expect((await client.readResource({ uri })).contents).toEqual([{ uri, text: "ok" }]);
        }
      } finally {
        await client.close();
      }
    },
  );
});
