// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import { classify, loadClassified } from "./load.ts";
import { declaredTools, serverEntryPoint, diffTools } from "./mcp-local-parity.ts";
import { diffToolSets } from "./tool-diff.ts";
import { resolveToken, resolveAccessToken, credentialedCount, _resetCredsCache } from "./creds.ts";
import { remoteUrl, declaredServerTools, authedEndpoint } from "./remote-parity.ts";
import {
  PUBLISHED_CATALOGS,
  checkPublishedCatalog,
  diffPublishedCatalog,
  readToolNames,
  withoutLeftOut,
} from "./published-catalog.ts";
import { SERVERS } from "./list-published-servers.ts";
import { applyAuth, checkAuthLiveness, requiredCredentialFields } from "./auth-live.ts";
import { checkAuthRejection } from "./auth-reject.ts";
import { checkIdentityClaimKeys, checkIdentitySource } from "./identity-source.ts";
import { checkScopeEcho } from "./scope-echo.ts";
import { metadataCandidates, compareAuth } from "./oauth-metadata.ts";
import {
  checkRefreshStrategy,
  checkUnverifiedBacklog,
  checkBacklogCeiling,
  UNVERIFIED,
  UNVERIFIED_CEILING,
} from "./refresh-strategy.ts";
import {
  declaredIdentityEndpoints,
  classifyIdentityProbe,
  INVALID_BEARER,
} from "./identity-endpoint.ts";
import { buildDiscoveryProbes, discoveryIssuerMatches } from "@appstrate/connect";
import { snapshotSlug, writeSnapshot, readSnapshot } from "./snapshot.ts";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize, exitCode, formatReport } from "./report.ts";
import {
  conformanceVariables,
  renderForConformance,
  __resetConformanceVariables,
} from "./variables.ts";
import type { Finding } from "./types.ts";
import type { SystemPackageEntry } from "@appstrate/core/system-packages";

/** An api_key delivered as `?key=`. */
const queryManifest = {
  auths: {
    primary: {
      type: "api_key",
      delivery: { http: { in: "query", name: "key", value: "{$credential.api_key}" } },
    },
  },
};

function entry(partial: Partial<SystemPackageEntry>): SystemPackageEntry {
  return {
    packageId: "@appstrate/x",
    scope: "@appstrate",
    name: "x",
    type: "integration",
    version: "1.0.0",
    manifest: {},
    zipBuffer: Buffer.alloc(0),
    content: "",
    files: {},
    ...partial,
  };
}

describe("classify", () => {
  it("maps a local-source integration to integration-local", () => {
    expect(classify(entry({ type: "integration", manifest: { source: { kind: "local" } } }))).toBe(
      "integration-local",
    );
  });

  it("maps remote integration to mcp-remote", () => {
    expect(classify(entry({ type: "integration", manifest: { source: { kind: "remote" } } }))).toBe(
      "mcp-remote",
    );
  });

  it("maps a runtime-bound remote integration to integration-runtime, not mcp-remote", () => {
    const remote = { kind: "remote", remote: { url: "https://platform.appstrate.invalid/mcp" } };
    expect(
      classify(
        entry({
          type: "integration",
          manifest: { source: remote, _meta: { "dev.appstrate/platform": {} } },
        }),
      ),
    ).toBe("integration-runtime");
    expect(classify(entry({ type: "integration", manifest: { source: remote } }))).toBe(
      "mcp-remote",
    );
  });

  it("maps source.kind none (and missing source) to integration-cred", () => {
    expect(classify(entry({ type: "integration", manifest: { source: { kind: "none" } } }))).toBe(
      "integration-cred",
    );
    expect(classify(entry({ type: "integration", manifest: {} }))).toBe("integration-cred");
  });

  it("maps agents/skills to other", () => {
    expect(classify(entry({ type: "agent" }))).toBe("other");
    expect(classify(entry({ type: "skill" }))).toBe("other");
  });
});

describe("declaredTools / serverEntryPoint", () => {
  it("extracts tool names, skipping malformed entries", () => {
    const manifest = {
      source: {
        kind: "local",
        server: {
          type: "bun",
          entry_point: "server/index.ts",
          mcp_config: { command: "bun" },
          tools: [{ name: "clone" }, { name: "status" }, { notName: 1 }, "bad"],
        },
      },
    };
    expect(declaredTools(manifest)).toEqual(["clone", "status"]);
  });

  it("returns [] when tools is absent or not an array", () => {
    expect(declaredTools({})).toEqual([]);
    expect(declaredTools({ source: { kind: "local", server: { tools: "nope" } } })).toEqual([]);
  });

  it("reads source.server.entry_point", () => {
    expect(
      serverEntryPoint({
        source: {
          kind: "local",
          server: {
            type: "node",
            entry_point: "server/index.ts",
            mcp_config: { command: "node" },
          },
        },
      }),
    ).toBe("server/index.ts");
    expect(serverEntryPoint({ source: { kind: "local", server: {} } })).toBeUndefined();
    expect(serverEntryPoint({})).toBeUndefined();
  });
});

describe("diffTools", () => {
  const id = "@appstrate/github-git";

  it("returns no findings on exact parity", () => {
    expect(diffTools(id, ["clone", "status"], ["clone", "status"])).toEqual([]);
  });

  it("ignores ordering differences", () => {
    expect(diffTools(id, ["a", "b"], ["b", "a"])).toEqual([]);
  });

  it("fails on a declared tool the server does not expose", () => {
    const f = diffTools(id, ["clone", "ghost"], ["clone"]);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("fail");
    expect(f[0]!.message).toContain("ghost");
  });

  it("fails on a server tool not declared in the manifest", () => {
    const f = diffTools(id, ["clone"], ["clone", "surprise"]);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("fail");
    expect(f[0]!.message).toContain("surprise");
  });

  it("reports both directions at once", () => {
    const f = diffTools(id, ["a", "missing"], ["a", "extra"]);
    expect(f).toHaveLength(2);
    expect(f.every((x) => x.severity === "fail")).toBe(true);
  });
});

describe("report", () => {
  const findings: Finding[] = [
    { packageId: "@a/p", check: "c", severity: "info", message: "ok" },
    { packageId: "@a/p", check: "c", severity: "fail", message: "bad" },
    { packageId: "@a/p", check: "c", severity: "warn", message: "meh" },
  ];

  it("summarizes counts and ok flag", () => {
    const s = summarize(findings);
    expect(s).toMatchObject({ fail: 1, warn: 1, info: 1, total: 3, ok: false });
    expect(summarize([findings[0]!]).ok).toBe(true);
  });

  it("exit code is 1 with any fail, else 0", () => {
    expect(exitCode(findings)).toBe(1);
    expect(exitCode([findings[0]!])).toBe(0);
    expect(exitCode([])).toBe(0);
  });

  it("orders findings fail → warn → info within a package", () => {
    const out = formatReport(findings);
    expect(out.indexOf("bad")).toBeLessThan(out.indexOf("meh"));
    expect(out.indexOf("meh")).toBeLessThan(out.indexOf("ok"));
  });

  it("handles the empty case", () => {
    expect(formatReport([])).toContain("nothing to check");
  });
});

describe("diffToolSets", () => {
  it("fails a tool only one side has, whichever side", () => {
    expect(diffToolSets("@appstrate/x", ["a", "gone"], ["a", "extra"], { check: "c" })).toEqual([
      expect.objectContaining({ severity: "fail", message: expect.stringContaining('"gone"') }),
      expect.objectContaining({ severity: "fail", message: expect.stringContaining('"extra"') }),
    ]);
  });
});

describe("published catalogs", () => {
  /** What the packages' sources look like, cut down to the parts the parsers must tell apart. */
  const names = (packageId: string, ...pages: string[]) => {
    const catalog = PUBLISHED_CATALOGS[packageId]!;
    if (catalog.kind !== "pages") throw new Error(`${packageId} has no page`);
    return catalog.names(...pages);
  };

  it("reads Coolify's class list as snake_case names", () => {
    const php = `use App\\Mcp\\Tools\\Other;
      public const TOOLS = [
        CoolifyHelp::class,
        ListS3Storages::class,
      ];
      protected array $resources = [Ignored::class];`;
    expect(names("@appstrate/coolify-mcp", php)).toEqual(["coolify_help", "list_s3_storages"]);
  });

  it("reads the tools of GitLab's default toolsets, superseded ones aside", () => {
    const server = [
      "| `meta` | Always |",
      "| `ci` | Yes, if available |",
      "| `wikis` | No (opt-in) |",
    ].join("\n");
    const tools = [
      "| [`meta`](meta.md) | Discovery | [`get_server`](meta.md#get_server) |",
      "| [`ci`](ci.md) | CI | [`get_job`](ci.md#get_job), [`old_job`](ci.md#old_job) (unlisted, superseded), [`run_job`](ci.md#run_job) |",
      "| [`wikis`](wikis.md) | Wikis | [`get_wiki`](wikis.md#get_wiki) |",
    ].join("\n");
    expect(names("@appstrate/gitlab-mcp", server, tools)).toEqual([
      "get_server",
      "get_job",
      "run_job",
    ]);
  });

  it("reads Expo's server tools, not those of a local development server", () => {
    const data = JSON.stringify({
      tools: [
        { name: "build_info", availability: "Server" },
        { name: "collect_logs", availability: "Local" },
      ],
    });
    expect(names("@appstrate/expo-mcp", data)).toEqual(["build_info"]);
  });

  it("reads Airtable's entries, not the tools their text refers to", () => {
    const page =
      "### Delete an automation\n\n`delete_automation`\n\nUse `list_automations` first.\n`old_tool` is gone.";
    expect(names("@appstrate/airtable-mcp", page)).toEqual(["delete_automation"]);
  });

  it("reads the tools tables of Stripe, in any language, of Vapi and of Fathom", () => {
    const stripe = [
      "| Ressource | Outil | Description |",
      "| **[Atlas](https://docs.stripe.com/atlas.md)** (Aperçu) | `atlas_company_formation` | Prépare |",
      "| `stripe_api_read` | Lit avec toute méthode `GET` |",
      "- `stripe_old` n'existe plus",
    ].join("\n");
    expect(names("@appstrate/stripe-mcp", stripe)).toEqual([
      "atlas_company_formation",
      "stripe_api_read",
    ]);
    const vapi = "| Tool | Description |\n| `get_call`    | Use `list_calls` first |\n`load_skill`";
    expect(names("@appstrate/vapi-mcp", vapi)).toEqual(["get_call"]);
    const fathom =
      "| Tool | Description |\n| `find_person` | Look up someone | *Find Alex* |\n* Use `old_tool`";
    expect(names("@appstrate/fathom-mcp", fathom)).toEqual(["find_person"]);
  });

  it("reads Jira's own sections of Atlassian's page, several names to a row", () => {
    const page = [
      "| `intro` | Before the sections |",
      "## Common tools",
      "| `executeRead`, `executeWrite` *(Primary)* | Run what `discover` found |",
      "## Jira",
      "### read_jira",
      "| Tool | Description |",
      "| `getJiraIssue` *(Primary)* | Get an issue, as `getIssue` did |",
      "## Jira Align",
      "| `getAlignItem` | Another app |",
    ].join("\n");
    expect(names("@appstrate/jira-mcp", page)).toEqual([
      "executeRead",
      "executeWrite",
      "getJiraIssue",
    ]);
  });

  it("reads the tables of Calendly, Mailchimp and Dropbox", () => {
    const calendly =
      "| **Category** | **Tool Name** | **Description** |\n| --- | --- | --- |\n| **Users** | users-get_user | Get a user |\n| | load_calendly_skill | Load `old_tool` |";
    expect(names("@appstrate/calendly-mcp", calendly)).toEqual([
      "users-get_user",
      "load_calendly_skill",
    ]);
    expect(
      names(
        "@appstrate/mailchimp-mcp",
        "| Tool | Permission |\n| `mailchimp_get_lists` | See `mailchimp_old` | Read |",
        "Use `mailchimp_search_tools` first.",
      ),
    ).toEqual(["mailchimp_get_lists", "mailchimp_search_tools"]);
    const dropbox =
      '<tr><td style="x"><b>Tools</b></td><td><b>What</b></td></tr><tr><td><b>WhoAmI</b></td><td><ul><li>Account</li></ul></td></tr><tr><td><b>Search</b></td><td><ul></ul></td></tr>';
    expect(names("@appstrate/dropbox-mcp", dropbox)).toEqual(["who_am_i", "search"]);
  });

  it("reads the tables of Notion, Canva and Composio, not the names in their text", () => {
    expect(
      names("@appstrate/notion-mcp", "Use `notion-old`.\n| [`notion-fetch`](x) | Read |"),
    ).toEqual(["notion-fetch"]);
    expect(
      names(
        "@appstrate/canva-mcp",
        '<p><code>old-tool</code></p><tr class="a"><td class="b"><div class="c"><code class="d">get-design</code></div></td><td><code>no</code></td></tr>',
      ),
    ).toEqual(["get-design"]);
    expect(
      names("@appstrate/composio-mcp", "`COMPOSIO_A`", "COMPOSIO_API_KEY=x [`COMPOSIO_B`](/b)"),
    ).toEqual(["COMPOSIO_A", "COMPOSIO_B"]);
  });

  it("refuses an empty list and anything that is not a tool name", () => {
    expect(readToolNames(["a", "a", "b.c/d-e"])).toEqual(["a", "b.c/d-e"]);
    for (const bad of [undefined, [], ["ok", "```\n@someone"], [1], Array(1_001).fill("a")]) {
      expect(() => readToolNames(bad)).toThrow();
    }
  });

  it("applies the exceptions, and fails one that stopped being true", () => {
    const diff = (declared: string[], shown: string[]) =>
      diffPublishedCatalog(
        "@appstrate/x",
        declared,
        shown,
        {
          absent: { tools: ["paid"], why: "paid plan" },
          leftOut: { tools: ["later"], why: "later version" },
        },
        "c",
      ).map((finding) => finding.message);
    expect(diff(["a", "paid"], ["a", "later"])).toEqual([]);
    // The source shows one and no longer the other; then the manifest dropped one, took the other.
    for (const messages of [
      diff(["a", "paid"], ["a", "paid"]),
      diff(["a", "later"], ["a", "later"]),
    ]) {
      expect(messages).toEqual([
        expect.stringContaining('stale exception for "paid"'),
        expect.stringContaining('stale exception for "later"'),
      ]);
    }
    expect(withoutLeftOut("@appstrate/notion-mcp", ["notion-ai-search", "notion-fetch"])).toEqual([
      "notion-fetch",
    ]);
  });

  describe("checkPublishedCatalog", () => {
    const pages = {
      kind: "pages" as const,
      urls: ["https://docs.example.com/tools.md"],
      names: (page: string) => page.split(" ").filter(Boolean),
    };
    const check = async (respond: () => Response) =>
      (
        await checkPublishedCatalog(entry({}), pages, ["a", "b"], {
          check: "c",
          fetchImpl: (async () => respond()) as unknown as typeof fetch,
        })
      ).map((finding) => finding.severity);

    it("fails a page that moved or no longer parses, warns on one that is down", async () => {
      expect(await check(() => new Response("a b"))).toEqual(["info"]);
      expect(await check(() => new Response("a"))).toEqual(["fail", "info"]);
      expect(await check(() => new Response(""))).toEqual(["fail"]);
      expect(await check(() => new Response("gone", { status: 404 }))).toEqual(["fail"]);
      expect(await check(() => new Response("busy", { status: 503 }))).toEqual(["warn"]);
      const unreachable = () => {
        throw new Error("ECONNRESET");
      };
      expect(await check(unreachable)).toEqual(["warn"]);
    });

    it("reads a server's listing, warns when none was asked for, fails when it is missing", async () => {
      const dir = await mkdtemp(join(tmpdir(), "published-servers-"));
      const listed = async (publishedServers?: string) =>
        (
          await checkPublishedCatalog(entry({}), { kind: "server" }, ["a"], {
            check: "c",
            publishedServers,
          })
        ).map((finding) => finding.severity);
      try {
        expect(await listed()).toEqual(["warn"]);
        expect(await listed(dir)).toEqual(["fail"]);
        await writeSnapshot(dir, "@appstrate/x", [{ name: "a" }]);
        expect(await listed(dir)).toEqual(["info"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("names remote packages, each server one listed by the isolated script", async () => {
    const { packages } = await loadClassified(join(import.meta.dir, "../../system-packages"));
    const remote = packages.filter((p) => p.klass === "mcp-remote").map((p) => p.entry.packageId);
    expect(remote).toEqual(expect.arrayContaining(Object.keys(PUBLISHED_CATALOGS)));
    const servers = Object.keys(PUBLISHED_CATALOGS).filter(
      (id) => PUBLISHED_CATALOGS[id]!.kind === "server",
    );
    expect(Object.keys(SERVERS).sort()).toEqual(servers.sort());
  });
});

describe("creds", () => {
  afterEach(() => {
    delete process.env.CONFORMANCE_TOKENS;
    _resetCredsCache();
  });

  it("resolves a token from the JSON map", () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/clickup-mcp": "tok123" });
    _resetCredsCache();
    expect(resolveToken("@appstrate/clickup-mcp")).toBe("tok123");
    expect(resolveToken("@appstrate/notion-mcp")).toBeUndefined();
    expect(credentialedCount()).toBe(1);
  });

  it("returns undefined for everything when env is absent or invalid", () => {
    _resetCredsCache();
    expect(resolveToken("@appstrate/clickup-mcp")).toBeUndefined();
    expect(credentialedCount()).toBe(0);

    process.env.CONFORMANCE_TOKENS = "not json{";
    _resetCredsCache();
    expect(resolveToken("@appstrate/clickup-mcp")).toBeUndefined();
  });

  it("skips non-string / empty values", () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ a: "", b: 5, c: "ok" });
    _resetCredsCache();
    expect(credentialedCount()).toBe(1);
    expect(resolveToken("c")).toBe("ok");
  });

  it("counts refresh-credential entries; resolveToken returns only strings", () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({
      a: "tok",
      b: { refresh_token: "r", client_id: "c" },
      bad: { refresh_token: "r" }, // missing client_id → dropped
    });
    _resetCredsCache();
    expect(credentialedCount()).toBe(2);
    expect(resolveToken("a")).toBe("tok");
    expect(resolveToken("b")).toBeUndefined();
  });
});

describe("resolveAccessToken", () => {
  afterEach(() => {
    delete process.env.CONFORMANCE_TOKENS;
    _resetCredsCache();
  });

  it("returns a plain-string credential as-is", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@x/p": "ya29" });
    _resetCredsCache();
    expect(await resolveAccessToken(entry({ packageId: "@x/p" }))).toBe("ya29");
  });

  it("returns undefined when no credential is configured", async () => {
    _resetCredsCache();
    expect(await resolveAccessToken(entry({ packageId: "@x/p" }))).toBeUndefined();
  });

  it("mints + caches a fresh token from a refresh credential", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({
      "@x/p": {
        refresh_token: "r",
        client_id: "cid",
        client_secret: "s",
        token_endpoint_auth_method: "client_secret_post",
        token_endpoint: "https://t/token",
      },
    });
    _resetCredsCache();
    let calls = 0;
    const exchange = (async () => {
      calls++;
      return { raw: { access_token: "fresh" }, parsed: {} };
    }) as never;
    const e = entry({ packageId: "@x/p" });
    expect(await resolveAccessToken(e, { exchange })).toBe("fresh");
    expect(await resolveAccessToken(e, { exchange })).toBe("fresh"); // cached
    expect(calls).toBe(1);
  });

  it("throws when a refresh credential has no token_endpoint and no manifest issuer", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({
      "@x/p": { refresh_token: "r", client_id: "cid" },
    });
    _resetCredsCache();
    await expect(resolveAccessToken(entry({ packageId: "@x/p", manifest: {} }))).rejects.toThrow(
      /token_endpoint or a manifest issuer/,
    );
  });
});

describe("remote manifest accessors", () => {
  it("reads source.remote.url", () => {
    expect(remoteUrl({ source: { kind: "remote", remote: { url: "https://x/mcp" } } })).toBe(
      "https://x/mcp",
    );
    expect(remoteUrl({ source: { kind: "none" } })).toBeUndefined();
    expect(remoteUrl({})).toBeUndefined();
  });

  it("reads tools_policy keys", () => {
    expect(declaredServerTools({ tools_policy: { create_task: {}, get_task: {} } }).sort()).toEqual(
      ["create_task", "get_task"],
    );
    expect(declaredServerTools({})).toEqual([]);
    expect(declaredServerTools({ tools_policy: [] })).toEqual([]);
    // The platform serves an `api_call`: the server's listing never has it.
    expect(
      declaredServerTools({
        auths: { oauth: {}, pat: {} },
        tools_policy: { get_me: {}, api_call__oauth: {} },
        _meta: { "dev.appstrate/api": { auths: { oauth: {}, pat: {} } } },
      }),
    ).toEqual(["get_me"]);
  });
});

describe("authedEndpoint", () => {
  const URL_ = "https://mcp.example.com/mcp";

  it("delivers an api_key in the manifest's header, bare, with no Authorization", () => {
    // The browser-use shape.
    const manifest = {
      auths: {
        api_key: {
          type: "api_key",
          credentials: { schema: { properties: { api_key: {} }, required: ["api_key"] } },
          delivery: {
            http: { in: "header", name: "X-Browser-Use-API-Key", value: "{$credential.api_key}" },
          },
        },
      },
    };
    expect(authedEndpoint(URL_, manifest, "tok")).toMatchObject({
      url: URL_,
      headers: { "X-Browser-Use-API-Key": "tok" },
    });
    expect(authedEndpoint(URL_, manifest, undefined)).toMatchObject({ url: URL_, headers: {} });
  });

  it("still sends an OAuth credential as Authorization: Bearer", () => {
    const manifest = {
      auths: {
        oauth: {
          type: "oauth2",
          delivery: { http: { in: "header", name: "Authorization", prefix: "Bearer " } },
        },
      },
    };
    expect(authedEndpoint(URL_, manifest, "tok").headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("puts a query key on the URL alone, and out of a message quoting it", () => {
    const { url, headers, redact } = authedEndpoint(URL_, queryManifest, "t/k");
    expect(url).toBe(`${URL_}?key=t%2Fk`);
    expect(headers).toEqual({});
    expect(redact(`cannot reach ${url}`)).toBe(`cannot reach ${URL_}?key=REDACTED`);
  });
});

describe("applyAuth", () => {
  const headerManifest = {
    auths: {
      primary: {
        type: "oauth2",
        delivery: { http: { in: "header", name: "Authorization", prefix: "Bearer " } },
      },
    },
  };

  it("concatenates the declared prefix verbatim — scheme and composite alike", () => {
    // The probe must send the byte-for-byte header a real run sends, so it
    // applies AFPS §7.6's literal rule rather than normalising spacing. A
    // composite prefix is the case that proves it: trimming + re-spacing used
    // to turn "Token token=" into "Token token= tok", which no run emits.
    expect(
      applyAuth("https://api/x", headerManifest, "tok", "primary")!.headers.Authorization,
    ).toBe("Bearer tok");

    const composite = {
      auths: {
        primary: {
          type: "api_key",
          delivery: { http: { name: "Authorization", prefix: "Token token=" } },
        },
      },
    };
    expect(applyAuth("https://api/x", composite, "tok", "primary")!.headers.Authorization).toBe(
      "Token token=tok",
    );
  });

  it("sends an api_key with no declared prefix bare — never a Bearer no run sends", () => {
    // The brevo / fathom / shortcut shape.
    const manifest = {
      auths: {
        primary: {
          type: "api_key",
          credentials: { schema: { properties: { api_key: {} } } },
          delivery: { http: { in: "header", name: "api-key", value: "{$credential.api_key}" } },
        },
      },
    };
    const { headers } = applyAuth("https://api/x", manifest, "tok", "primary")!;
    expect(headers["api-key"]).toBe("tok");
  });

  it("renders a templated Basic value with every credential field", () => {
    // The twilio shape: `account_sid:auth_token`, base64-encoded.
    const manifest = {
      auths: {
        primary: {
          type: "api_key",
          credentials: { schema: { properties: { account_sid: {}, auth_token: {} } } },
          delivery: {
            http: {
              name: "Authorization",
              prefix: "Basic ",
              value: "{$credential.account_sid}:{$credential.auth_token}",
              encoding: "base64",
            },
          },
        },
      },
    };
    const { headers } = applyAuth("https://api/x", manifest, "s", "primary")!;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from("s:s").toString("base64")}`);
  });

  it("falls back to the auth type's default delivery", () => {
    const manifest = { auths: { primary: { type: "oauth2" } } };
    expect(applyAuth("https://api/x", manifest, "tok", "primary")!.headers.Authorization).toBe(
      "Bearer tok",
    );
  });

  it("delivers a query key on the URL, the bare request without it", () => {
    const request = applyAuth("https://api/x?a=1", queryManifest, "tok", "primary")!;
    expect(request.url).toBe("https://api/x?a=1&key=tok");
    expect(request.bare.url).toBe("https://api/x?a=1");
    expect(JSON.stringify([request.headers, request.bare])).not.toContain("tok");
  });

  it("returns null when the auth delivers no HTTP credential", () => {
    expect(applyAuth("https://api/x", {}, "tok", "primary")).toBeNull();
    const envOnly = {
      auths: { primary: { type: "custom", delivery: { env: { TOKEN: { value: "x" } } } } },
    };
    expect(applyAuth("https://api/x", envOnly, "tok", "primary")).toBeNull();
  });
});

describe("requiredCredentialFields", () => {
  it("lists the fields the credential schema requires", () => {
    const manifest = {
      auths: { primary: { credentials: { schema: { required: ["account_sid", "auth_token"] } } } },
    };
    expect(requiredCredentialFields(manifest, "primary")).toEqual(["account_sid", "auth_token"]);
    expect(requiredCredentialFields({}, "primary")).toEqual([]);
  });
});

describe("checkAuthRejection", () => {
  const PROBE = "https://api.brevo.com/v3/account";
  // A fake provider: routes by path, answers by whether its credential header
  // arrived. `routesBeforeAuth` models brevo/shortcut/twilio (any path → 401).
  function provider(opts: {
    header?: string;
    probeStatus?: number;
    routesBeforeAuth?: boolean;
    sameBodyWithoutCredential?: boolean;
  }): typeof fetch {
    const { header = "api-key", probeStatus = 401 } = opts;
    return (async (url: string, init?: RequestInit) => {
      const sent = new Headers(init?.headers).has(header);
      const known = url === PROBE;
      if (!known && !opts.routesBeforeAuth)
        return new Response('{"error":"not found"}', { status: 404 });
      if (!sent && !opts.sameBodyWithoutCredential) {
        return new Response('{"message":"authentication not found in headers"}', { status: 401 });
      }
      return new Response('{"message":"Key not found"}', { status: probeStatus });
    }) as unknown as typeof fetch;
  }
  // @appstrate/brevo is a seeded probe.
  const brevo = entry({
    packageId: "@appstrate/brevo",
    manifest: {
      auths: {
        primary: {
          type: "api_key",
          delivery: { http: { name: "api-key", value: "{$credential.api_key}" } },
        },
      },
    },
  });

  it("INFO with delivery and path both verified", async () => {
    const f = await checkAuthRejection(brevo, { fetchImpl: provider({}) });
    expect(f.map((x) => x.severity)).toEqual(["info"]);
    expect(f[0]!.message).toContain("`api-key` header read by the provider");
    expect(f[0]!.message).toContain("path verified");
  });

  it("says 'host only' when the provider authenticates before routing", async () => {
    const f = await checkAuthRejection(brevo, { fetchImpl: provider({ routesBeforeAuth: true }) });
    expect(f[0]!.severity).toBe("info");
    expect(f[0]!.message).toContain("host only");
  });

  it("FAILs when the provider never read the manifest's header (witness: wrong name)", async () => {
    // The provider expects X-Api-Key; the manifest delivers api-key → the
    // probe's answer is the no-credential answer.
    const f = await checkAuthRejection(brevo, { fetchImpl: provider({ header: "X-Api-Key" }) });
    expect(f[0]!.severity).toBe("fail");
    expect(f[0]!.message).toContain("never read the `api-key` header");
  });

  it("reports delivery as unconfirmable for a probe marked sameResponseWithoutCredential", async () => {
    const fathom = entry({
      packageId: "@appstrate/fathom",
      manifest: {
        auths: {
          primary: {
            type: "api_key",
            delivery: { http: { name: "X-Api-Key", value: "{$credential.api_key}" } },
          },
        },
      },
    });
    const same = (async (url: string) =>
      new Response(null, {
        status: url.includes("canary") ? 404 : 401,
      })) as unknown as typeof fetch;
    const f = await checkAuthRejection(fathom, { fetchImpl: same });
    expect(f[0]!.severity).toBe("info");
    expect(f[0]!.message).toContain("unconfirmable");
  });

  it("compares JSON bodies regardless of key order", async () => {
    let n = 0;
    // Same no-credential body twice, keys reordered — must not read as "differs".
    const reorder = (async (url: string, init?: RequestInit) => {
      if (url.includes("canary")) return new Response("{}", { status: 404 });
      const body = n++ % 2 ? '{"a":1,"b":2}' : '{"b":2,"a":1}';
      void init;
      return new Response(body, { status: 401 });
    }) as unknown as typeof fetch;
    const f = await checkAuthRejection(brevo, { fetchImpl: reorder });
    expect(f[0]!.severity).toBe("fail");
  });

  it("FAILs when the path is gone or the invalid credential is accepted", async () => {
    for (const probeStatus of [404, 410, 200]) {
      const f = await checkAuthRejection(brevo, { fetchImpl: provider({ probeStatus }) });
      expect(f.map((x) => x.severity)).toEqual(["fail"]);
    }
  });

  it("WARNs on an inconclusive status or a network error", async () => {
    const f = await checkAuthRejection(brevo, { fetchImpl: provider({ probeStatus: 500 }) });
    expect(f[0]!.severity).toBe("warn");
    const boom = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    expect((await checkAuthRejection(brevo, { fetchImpl: boom }))[0]!.severity).toBe("warn");
  });

  it("sends the invalid credential through the manifest's delivery, and only there", async () => {
    const seen: Headers[] = [];
    const capture = (async (_u: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response(null, { status: 401 });
    }) as unknown as typeof fetch;
    await checkAuthRejection(brevo, { fetchImpl: capture });
    expect(seen.filter((h) => h.get("api-key") === INVALID_BEARER)).toHaveLength(2);
    expect(seen.filter((h) => !h.has("api-key"))).toHaveLength(1);
    expect(seen.some((h) => h.has("authorization"))).toBe(false);
  });

  it("probes a query key on the URL, against the same URL without it", async () => {
    const seen: string[] = [];
    const byQuery = (async (url: string) => {
      seen.push(url);
      if (url.includes("canary")) return new Response(null, { status: 404 });
      return new Response(url.includes("key=") ? "bad key" : "no key", { status: 401 });
    }) as unknown as typeof fetch;
    const f = await checkAuthRejection(
      entry({ packageId: "@appstrate/brevo", manifest: queryManifest }),
      { fetchImpl: byQuery },
    );
    expect(f[0]!.message).toContain("`key` query parameter read by the provider");
    expect(seen).toContain(PROBE);
    expect(seen).toContain(`${PROBE}?key=${encodeURIComponent(INVALID_BEARER)}`);
  });

  it("skips a probe marked rejectsInvalid:false, and an unprobed package", async () => {
    const slack = entry({
      packageId: "@appstrate/slack",
      manifest: { auths: { primary: { type: "oauth2" } } },
    });
    expect(await checkAuthRejection(slack, { fetchImpl: provider({}) })).toEqual([]);
    expect(await checkAuthRejection(entry({ packageId: "@appstrate/linear" }))).toEqual([]);
  });

  it("FAILs a probed package whose manifest delivers no header", async () => {
    const f = await checkAuthRejection(entry({ packageId: "@appstrate/brevo", manifest: {} }), {
      fetchImpl: provider({}),
    });
    expect(f[0]!.severity).toBe("fail");
  });
});

describe("checkIdentitySource", () => {
  const oauth = (auth: Record<string, unknown>) =>
    entry({
      packageId: "@appstrate/x",
      manifest: { auths: { primary: { type: "oauth2", ...auth } } },
    });

  it("WARNs an oauth2 auth with no identity source at all", () => {
    const f = checkIdentitySource(oauth({}));
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("warn");
    expect(f[0]!.message).toContain('"default"');
  });

  it("accepts identity_claims, userinfo_endpoint or issuer", () => {
    expect(checkIdentitySource(oauth({ identity_claims: { account_id: "$.id" } }))).toEqual([]);
    expect(checkIdentitySource(oauth({ userinfo_endpoint: "https://x/me" }))).toEqual([]);
    expect(checkIdentitySource(oauth({ issuer: "https://x" }))).toEqual([]);
  });

  it("ignores non-oauth2 auths and an empty mapping counts as none", () => {
    const apiKey = entry({
      packageId: "@appstrate/x",
      manifest: { auths: { primary: { type: "api_key" } } },
    });
    expect(checkIdentitySource(apiKey)).toEqual([]);
    expect(checkIdentitySource(oauth({ identity_claims: {} }))).toHaveLength(1);
  });
});

describe("checkIdentityClaimKeys", () => {
  const withAuth = (auth: Record<string, unknown>) =>
    entry({ packageId: "@appstrate/x", manifest: { auths: { primary: auth } } });

  it("FAILs a camelCase identity_claims key or login identity_outputs name", () => {
    const f = [
      ...checkIdentityClaimKeys(
        withAuth({ type: "api_key", identity_claims: { account_id: "$.id", avatarUrl: "$.a" } }),
      ),
      ...checkIdentityClaimKeys(
        withAuth({ type: "custom", connect: { login: { identity_outputs: ["userId"] } } }),
      ),
    ];
    expect(f.map((x) => [x.severity, x.message.split(":")[0]])).toEqual([
      ["fail", "auths.primary.identity_claims.avatarUrl"],
      ["fail", "auths.primary.connect.login.identity_outputs.0"],
    ]);
  });

  it("accepts snake_case keys and auths without claims", () => {
    expect(
      checkIdentityClaimKeys(withAuth({ type: "oauth2", identity_claims: { account_id: "$.id" } })),
    ).toEqual([]);
    expect(checkIdentityClaimKeys(withAuth({ type: "oauth2" }))).toEqual([]);
  });
});

describe("checkScopeEcho", () => {
  const GOOGLE = "https://accounts.google.com";
  const USERINFO_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
  const USERINFO_PROFILE = "https://www.googleapis.com/auth/userinfo.profile";
  const oauth = (auth: Record<string, unknown>) =>
    entry({
      packageId: "@appstrate/x",
      manifest: { auths: { primary: { type: "oauth2", issuer: GOOGLE, ...auth } } },
    });

  it("FAILs a Google auth requesting email without the echo alias", () => {
    const f = checkScopeEcho(
      oauth({ required_scopes: ["openid", "email"], scope_catalog: [{ value: "email" }] }),
    );
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("fail");
    expect(f[0]!.message).toContain("primary");
    expect(f[0]!.message).toContain(`{ "value": "${USERINFO_EMAIL}", "implies": ["email"] }`);
  });

  it("accepts the alias, including a transitive implies chain", () => {
    expect(
      checkScopeEcho(
        oauth({
          required_scopes: ["email"],
          scope_catalog: [{ value: "email" }, { value: USERINFO_EMAIL, implies: ["email"] }],
        }),
      ),
    ).toEqual([]);
    expect(
      checkScopeEcho(
        oauth({
          required_scopes: ["email"],
          scope_catalog: [
            { value: "email" },
            { value: "mid", implies: ["email"] },
            { value: USERINFO_EMAIL, implies: ["mid"] },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("checks the profile rewrite too", () => {
    const f = checkScopeEcho(oauth({ required_scopes: ["profile"] }));
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain(USERINFO_PROFILE);
  });

  it("checks a scope declared only in scope_catalog", () => {
    const f = checkScopeEcho(oauth({ required_scopes: [], scope_catalog: [{ value: "email" }] }));
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain('"email"');
  });

  it("ignores unlisted issuers, issuer-less and non-oauth2 auths", () => {
    const other = oauth({ issuer: "https://idp.example", required_scopes: ["email"] });
    expect(checkScopeEcho(other)).toEqual([]);
    expect(checkScopeEcho(oauth({ issuer: undefined, required_scopes: ["email"] }))).toEqual([]);
    const apiKey = entry({
      packageId: "@appstrate/x",
      manifest: {
        auths: { primary: { type: "api_key", issuer: GOOGLE, required_scopes: ["email"] } },
      },
    });
    expect(checkScopeEcho(apiKey)).toEqual([]);
  });
});

describe("checkAuthLiveness", () => {
  const okFetch = (status: number): typeof fetch =>
    (async () => new Response(null, { status })) as unknown as typeof fetch;
  // @appstrate/brevo is a seeded probe.
  const probed = entry({
    packageId: "@appstrate/brevo",
    manifest: {
      auths: {
        primary: {
          type: "oauth2",
          delivery: { http: { name: "Authorization", prefix: "Bearer " } },
        },
      },
    },
  });

  afterEach(() => {
    delete process.env.CONFORMANCE_TOKENS;
    _resetCredsCache();
  });

  it("returns [] for an uncovered package (no probe)", async () => {
    const f = await checkAuthLiveness(entry({ packageId: "@appstrate/linear" }), {
      fetchImpl: okFetch(200),
    });
    expect(f).toEqual([]);
  });

  it("WARNs when a probe exists but no credential is configured", async () => {
    _resetCredsCache();
    const f = await checkAuthLiveness(probed, { fetchImpl: okFetch(200) });
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("warn");
    expect(f[0]!.message).toContain("no credential");
  });

  it("INFO on expected status with a credential", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/brevo": "tok" });
    _resetCredsCache();
    const f = await checkAuthLiveness(probed, { fetchImpl: okFetch(200) });
    expect(f[0]!.severity).toBe("info");
  });

  it("FAILs on an unexpected status (token rejected)", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/brevo": "bad" });
    _resetCredsCache();
    const f = await checkAuthLiveness(probed, { fetchImpl: okFetch(401) });
    expect(f[0]!.severity).toBe("fail");
    expect(f[0]!.message).toContain("401");
  });

  it("reports a transport error without the query key its message quotes", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/brevo": "s3cret" });
    _resetCredsCache();
    const f = await checkAuthLiveness(
      entry({ packageId: "@appstrate/brevo", manifest: queryManifest }),
      {
        fetchImpl: (async (url: string) => {
          throw new Error(`cannot reach ${url}`);
        }) as unknown as typeof fetch,
      },
    );
    expect(f[0]!.message).toContain("key=REDACTED");
    expect(f[0]!.message).not.toContain("s3cret");
  });

  it("WARNs instead of probing an auth that needs several credential fields", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/twilio": "tok" });
    _resetCredsCache();
    const twilio = entry({
      packageId: "@appstrate/twilio",
      manifest: {
        auths: {
          primary: {
            type: "api_key",
            credentials: { schema: { required: ["account_sid", "auth_token"] } },
          },
        },
      },
    });
    const f = await checkAuthLiveness(twilio, { fetchImpl: okFetch(200) });
    expect(f[0]!.severity).toBe("warn");
    expect(f[0]!.message).toContain("account_sid, auth_token");
  });

  it("WARNs on a network error", async () => {
    process.env.CONFORMANCE_TOKENS = JSON.stringify({ "@appstrate/brevo": "tok" });
    _resetCredsCache();
    const boom = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    const f = await checkAuthLiveness(probed, { fetchImpl: boom });
    expect(f[0]!.severity).toBe("warn");
  });
});

describe("snapshot", () => {
  it("slugifies a package id to a filesystem-safe name", () => {
    expect(snapshotSlug("@appstrate/notion-mcp")).toBe("_appstrate_notion-mcp");
  });

  it("writes the full tool surface sorted by name and reads it back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "conformance-snap-"));
    try {
      await writeSnapshot(dir, "@x/p", [
        { name: "b", description: "second", inputSchema: { type: "object" } },
        { name: "a", description: "first", inputSchema: { type: "number" } },
      ]);
      const back = await readSnapshot(dir, "@x/p");
      expect(back?.packageId).toBe("@x/p");
      expect(back?.tools.map((t) => t.name)).toEqual(["a", "b"]); // sorted
      expect(back?.tools[0]).toEqual({
        name: "a",
        description: "first",
        inputSchema: { type: "number" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("readSnapshot returns null when absent", async () => {
    expect(await readSnapshot(tmpdir(), "@x/does-not-exist-xyz")).toBeNull();
  });
});

describe("oauth-metadata — candidate discovery", () => {
  // Probe SHAPES are owned by `buildDiscoveryProbes` in @appstrate/connect and
  // covered there; what matters here is that this check delegates to it rather
  // than rebuilding it, and labels the result issuer-trusted.
  it("delegates issuer probes to the connect engine's builder", () => {
    const candidates = metadataCandidates({ type: "oauth2", issuer: "https://auth.example.com" });
    expect(candidates.map((c) => c.url)).toEqual(buildDiscoveryProbes("https://auth.example.com"));
    expect(candidates.every((c) => c.trust === "issuer")).toBe(true);
  });

  it("covers the RFC 8414 inserted form for a path-bearing issuer", () => {
    const urls = metadataCandidates({ type: "oauth2", issuer: "https://example.com/tenant" }).map(
      (c) => c.url,
    );
    expect(urls).toContain("https://example.com/.well-known/oauth-authorization-server/tenant");
    expect(urls).toContain("https://example.com/tenant/.well-known/openid-configuration");
  });

  it("emits no duplicate URL", () => {
    const urls = metadataCandidates({
      type: "oauth2",
      issuer: "https://auth.example.com",
      token_endpoint: "https://api.example.com/oauth/token",
    }).map((c) => c.url);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it("puts the issuer candidates ahead of the probed ones and never duplicates a URL", () => {
    const candidates = metadataCandidates({
      type: "oauth2",
      issuer: "https://auth.example.com",
      token_endpoint: "https://auth.example.com/oauth/token",
    });
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.trust === "issuer")).toBe(true);
  });

  it("ignores a malformed token_endpoint instead of throwing", () => {
    expect(metadataCandidates({ type: "oauth2", token_endpoint: "not a url" })).toEqual([]);
  });

  it("yields nothing when the auth declares neither issuer nor token_endpoint", () => {
    expect(metadataCandidates({ type: "oauth2" })).toEqual([]);
  });
});

describe("oauth-metadata — manifest vs published metadata", () => {
  const META = "https://auth.example.com/.well-known/openid-configuration";

  it("passes a declared auth method the AS lists as supported", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint_auth_method: "client_secret_basic" },
      { token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"] },
      META,
      "issuer",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("info");
  });

  // The exact defect that shipped: a manifest declaring `client_secret_post`
  // against an AS that only accepts HTTP Basic. The redirect succeeds and the
  // token exchange fails with `invalid_client`.
  it("fails an issuer-bound auth method the AS does not support", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint_auth_method: "client_secret_post" },
      { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
      META,
      "issuer",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("fail");
    expect(findings[0]!.message).toContain("invalid_client");
  });

  it("only warns for an auth-method contradiction on a probed document", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint_auth_method: "client_secret_post" },
      { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
      META,
      "probed",
    );
    expect(findings[0]!.severity).toBe("warn");
    expect(findings[0]!.message).toContain("may describe a different authorization server");
  });

  // RFC 6749 §2.3.1 makes HTTP Basic the method every AS must accept, and it is
  // also the platform default when a manifest omits the field — so an omitted
  // declaration must be checked as `client_secret_basic`, not skipped.
  it("checks an omitted auth method as client_secret_basic", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2" },
      { token_endpoint_auth_methods_supported: ["client_secret_post"] },
      META,
      "issuer",
    );
    expect(findings[0]!.severity).toBe("fail");
    expect(findings[0]!.message).toContain("client_secret_basic");
  });

  it("says nothing about the auth method when the AS publishes no list", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint_auth_method: "client_secret_post" },
      {},
      META,
      "issuer",
    );
    expect(findings).toEqual([]);
  });

  it("fails an endpoint that contradicts an issuer-bound document", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint: "https://old.example.com/token" },
      { token_endpoint: "https://auth.example.com/token" },
      META,
      "issuer",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("fail");
    expect(findings[0]!.message).toContain("token_endpoint");
  });

  // Every endpoint mismatch this check ever reported from a probed document was
  // a document describing a DIFFERENT authorization server on the same host.
  // A warning an operator dismisses every week teaches them to dismiss the
  // file, so the comparison does not run there at all.
  it("says nothing about endpoints on a probed document", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", token_endpoint: "https://old.example.com/token" },
      { token_endpoint: "https://auth.example.com/token" },
      META,
      "probed",
    );
    expect(findings).toEqual([]);
  });

  // The userinfo hint is an opportunity, not an accusation — it holds for
  // whichever authorization server the document describes, so it survives on a
  // probed document where the equality checks do not.
  it("still surfaces a missing identity mechanism from a probed document", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2" },
      { userinfo_endpoint: "https://auth.example.com/userinfo" },
      META,
      "probed",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("warn");
  });

  it("warns when the provider offers userinfo and the manifest declares no identity mechanism", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2" },
      { userinfo_endpoint: "https://auth.example.com/userinfo" },
      META,
      "issuer",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("warn");
    expect(findings[0]!.message).toContain("Connexion N");
  });

  // An auth mapping `identity_claims` onto `id_token` claims resolves an
  // account without ever calling userinfo — every Google integration here does
  // exactly that — so demanding the endpoint too would be pure noise.
  it("stays silent about userinfo when identity_claims are declared", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", identity_claims: { account_id: "$.email" } } as never,
      { userinfo_endpoint: "https://auth.example.com/userinfo" },
      META,
      "issuer",
    );
    expect(findings).toEqual([]);
  });

  it("stays silent about fields the document does not publish", () => {
    const findings = compareAuth(
      "@test/pkg",
      "primary",
      { type: "oauth2", authorization_endpoint: "https://auth.example.com/authorize" },
      {},
      META,
      "issuer",
    );
    expect(findings).toEqual([]);
  });
});

describe("oauth-metadata — issuer binding (shared with the connect engine)", () => {
  it("binds a document whose issuer claim matches the declared one", () => {
    expect(discoveryIssuerMatches("https://auth.example.com", "https://auth.example.com")).toBe(
      true,
    );
  });

  it("ignores a trailing slash on either side", () => {
    expect(discoveryIssuerMatches("https://auth.example.com/", "https://auth.example.com")).toBe(
      true,
    );
    expect(discoveryIssuerMatches("https://auth.example.com", "https://auth.example.com/")).toBe(
      true,
    );
  });

  it("refuses a document describing a different issuer", () => {
    expect(discoveryIssuerMatches("https://other.example.com", "https://auth.example.com")).toBe(
      false,
    );
  });

  // RFC 8414 §3.2 makes `issuer` REQUIRED. Accepting a document that omits it
  // would let an unrelated or malformed file be treated as authoritative — and
  // issuer trust is exactly what turns a contradiction into a `fail` that opens
  // an issue against a manifest that may well be correct.
  it("refuses a document with no issuer claim at all", () => {
    expect(discoveryIssuerMatches(undefined, "https://auth.example.com")).toBe(false);
    expect(discoveryIssuerMatches("", "https://auth.example.com")).toBe(false);
    expect(discoveryIssuerMatches(null, "https://auth.example.com")).toBe(false);
    expect(discoveryIssuerMatches(42, "https://auth.example.com")).toBe(false);
  });
});

describe("identity-endpoint — declaration reading", () => {
  it("collects every declared userinfo_endpoint with its auth key", () => {
    expect(
      declaredIdentityEndpoints({
        auths: {
          primary: { type: "oauth2", userinfo_endpoint: "https://api.example.com/me" },
          pat: { type: "api_key" },
        },
      }),
    ).toEqual([{ authKey: "primary", url: "https://api.example.com/me" }]);
  });

  it("yields nothing when no auth declares one", () => {
    expect(declaredIdentityEndpoints({ auths: { primary: { type: "oauth2" } } })).toEqual([]);
  });

  it("tolerates a missing or foreign auths shape", () => {
    expect(declaredIdentityEndpoints({})).toEqual([]);
    expect(declaredIdentityEndpoints({ auths: "nope" })).toEqual([]);
    expect(declaredIdentityEndpoints({ auths: { primary: null } })).toEqual([]);
  });
});

describe("identity-endpoint — probe classification", () => {
  const probe = (status: number) =>
    classifyIdentityProbe("@test/pkg", "primary", "https://api.example.com/me", status);

  // 403 is read the same way as 401 even though it is ambiguous — Reddit
  // returns it for a datacenter-IP block, not for the token. Both readings
  // agree on the only claim made here: something serves this path.
  it("treats a refusal as proof the endpoint is live", () => {
    expect(probe(401).severity).toBe("info");
    expect(probe(403).severity).toBe("info");
  });

  // The failure this check exists for: a renamed or retired path degrades every
  // connection to accountId "default" without raising anything.
  it("fails a status that means the path is wrong", () => {
    for (const status of [404, 405, 410]) {
      const finding = probe(status);
      expect(finding.severity).toBe("fail");
      expect(finding.message).toContain("default");
    }
  });

  it("fails a 2xx — an invalid token must never be served content", () => {
    expect(probe(200).severity).toBe("fail");
    expect(probe(204).severity).toBe("fail");
  });

  // A third party being down is not a manifest defect, and a check that fails
  // the run on someone else's outage gets muted.
  it("only warns on a status that proves nothing", () => {
    expect(probe(500).severity).toBe("warn");
    expect(probe(429).severity).toBe("warn");
    expect(probe(302).severity).toBe("warn");
  });

  it("names the endpoint it probed in every finding", () => {
    for (const status of [401, 404, 200, 500]) {
      expect(probe(status).message).toContain("https://api.example.com/me");
      expect(probe(status).check).toBe("identity-endpoint");
    }
  });
});

describe("refresh-strategy", () => {
  const oauth = (auth: Record<string, unknown>): SystemPackageEntry =>
    entry({
      packageId: "@appstrate/probe",
      manifest: { auths: { primary: { type: "oauth2", ...auth } } },
    });

  it("accepts an authorize-time offline param (Google / Dropbox / Reddit shape)", () => {
    for (const params of [
      { access_type: "offline", prompt: "consent" },
      { token_access_type: "offline" },
      { duration: "permanent" },
    ]) {
      const [finding] = checkRefreshStrategy(oauth({ authorization_params: params }));
      expect(finding!.severity).toBe("info");
    }
  });

  // The first version accepted ANY non-empty authorization_params as evidence,
  // so a manifest carrying only `prompt` passed while requesting no offline
  // access at all — the same "looks like it declares something" failure the
  // check exists to catch.
  it("rejects an authorize param that does not request offline access", () => {
    for (const params of [
      { prompt: "select_account" },
      { access_type: "online" },
      { duration: "temporary" },
      { token_access_type: "legacy" },
    ]) {
      const [finding] = checkRefreshStrategy(oauth({ authorization_params: params }));
      expect(finding!.severity).toBe("fail");
    }
  });

  it("accepts an offline scope in every spelling providers use", () => {
    for (const scope of ["offline_access", "offline", "offline.access"]) {
      const [finding] = checkRefreshStrategy(oauth({ required_scopes: ["read", scope] }));
      expect(finding!.severity).toBe("info");
    }
  });

  it("accepts an explicit _meta declaration", () => {
    for (const refresh_token_issuance of ["default", "not_supported"]) {
      const [finding] = checkRefreshStrategy(
        oauth({ _meta: { "dev.appstrate/oauth": { refresh_token_issuance } } }),
      );
      expect(finding!.severity).toBe("info");
    }
  });

  // The ceiling is an equality, not an upper bound, so the live list and the
  // live constant are the only inputs this can be tested against — there is
  // no seam to inject a hypothetical list through, and there should not be:
  // the value being pinned IS the checked-in pair.
  it("holds the backlog at exactly its ceiling", () => {
    expect(UNVERIFIED.size).toBe(UNVERIFIED_CEILING);
    expect(checkBacklogCeiling()).toEqual([]);
  });

  // A 30th waiver, with the ceiling left alone: the shape of a new integration
  // taking the easy way out.
  it("fails when the backlog grows past its ceiling", () => {
    const [finding] = checkBacklogCeiling(UNVERIFIED_CEILING + 1, UNVERIFIED_CEILING);
    expect(finding!.severity).toBe("fail");
    expect(finding!.message).toContain("above its ceiling");
    expect(finding!.message).toContain("raising UNVERIFIED_CEILING");
  });

  // The half a `<=` bound waved through: real work done, ceiling not moved,
  // and a free seat left behind for the next silent waiver.
  it("fails when an entry is verified away but the ceiling is not lowered", () => {
    const [finding] = checkBacklogCeiling(UNVERIFIED_CEILING - 1, UNVERIFIED_CEILING);
    expect(finding!.severity).toBe("fail");
    expect(finding!.message).toContain("1 free seat(s)");
    expect(finding!.message).toContain(`UNVERIFIED_CEILING = ${UNVERIFIED_CEILING - 1}`);
  });

  // The whole point: a manifest that says nothing about offline access is the
  // @appstrate/dropbox / @appstrate/youtube shape, and it must not pass.
  it("fails an auth that declares no refresh strategy at all", () => {
    const [finding] = checkRefreshStrategy(oauth({ required_scopes: ["files.read"] }));
    expect(finding!.severity).toBe("fail");
    expect(finding!.message).toContain("no refresh strategy");
  });

  it("treats an unrecognised _meta refresh value as absent, not as a waiver", () => {
    const [finding] = checkRefreshStrategy(
      oauth({ _meta: { "dev.appstrate/oauth": { refresh_token_issuance: "n/a" } } }),
    );
    expect(finding!.severity).toBe("fail");
  });

  it("ignores empty authorization_params — an empty object asks for nothing", () => {
    const [finding] = checkRefreshStrategy(oauth({ authorization_params: {} }));
    expect(finding!.severity).toBe("fail");
  });

  it("skips non-oauth2 auths entirely", () => {
    const apiKey = entry({ manifest: { auths: { primary: { type: "api_key" } } } });
    expect(checkRefreshStrategy(apiKey)).toEqual([]);
  });

  it("downgrades a listed backlog entry to a warning", () => {
    const listed = [...UNVERIFIED][0]!;
    const [packageId, authKey] = listed.split(":") as [string, string];
    const backlogged = entry({
      packageId,
      manifest: { auths: { [authKey]: { type: "oauth2", required_scopes: ["read"] } } },
    });
    const [finding] = checkRefreshStrategy(backlogged);
    expect(finding!.severity).toBe("warn");
    expect(finding!.message).toContain("unverified backlog");
  });

  it("fails a backlog entry that no longer matches any auth", () => {
    const findings = checkUnverifiedBacklog([]);
    expect(findings.length).toBe(UNVERIFIED.size);
    expect(findings.every((f) => f.severity === "fail")).toBe(true);
    expect(findings[0]!.message).toContain("stale UNVERIFIED entry");
  });
});

describe("connection variables (AFPS §7.12)", () => {
  const templated = (defaultUrl?: string) =>
    entry({
      packageId: "@appstrate/forge",
      manifest: {
        variables: {
          schema: {
            type: "object",
            properties: {
              base_url: { type: "string", ...(defaultUrl ? { default: defaultUrl } : {}) },
            },
            required: ["base_url"],
          },
        },
      },
    });

  afterEach(() => {
    delete process.env.CONFORMANCE_VARIABLES;
    __resetConformanceVariables();
  });

  it("renders a template with the variable's default", () => {
    expect(
      renderForConformance(templated("https://forge.example.com"), "{$variable.base_url}/mcp"),
    ).toEqual({
      url: "https://forge.example.com/mcp",
    });
  });

  it("lets CONFORMANCE_VARIABLES override the default", () => {
    process.env.CONFORMANCE_VARIABLES = JSON.stringify({
      "@appstrate/forge": { base_url: "https://git.corp.example" },
    });
    expect(conformanceVariables(templated("https://forge.example.com"))).toEqual({
      base_url: "https://git.corp.example",
    });
  });

  it("skips, naming the variable, when it has no value", () => {
    const rendered = renderForConformance(templated(), "{$variable.base_url}/mcp");
    expect("skip" in rendered && rendered.skip).toContain("base_url");
  });

  it("returns a literal URL unchanged", () => {
    expect(renderForConformance(templated(), "https://mcp.example.com/mcp")).toEqual({
      url: "https://mcp.example.com/mcp",
    });
  });
});

describe("oauth-metadata — dynamically registered public client", () => {
  it("warns rather than fails when the AS omits 'none' but registers clients", () => {
    const findings = compareAuth(
      "@test/pkg",
      "oauth",
      { type: "oauth2", token_endpoint_auth_method: "none" },
      {
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        registration_endpoint: "https://auth.example.com/oauth/register",
      },
      "https://auth.example.com/.well-known/oauth-authorization-server",
      "issuer",
    );
    expect(findings.map((f) => f.severity)).toEqual(["warn"]);
  });
});
