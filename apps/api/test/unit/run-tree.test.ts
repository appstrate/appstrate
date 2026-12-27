// SPDX-License-Identifier: Apache-2.0

/**
 * The rules of a run tree that need no database (`services/run-tree.ts`): the scope an inline
 * child may hold against its parent's (each row of `childScopeRefusal`'s table), the child's
 * deadline, and what a spawn spec gives a run.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { PLATFORM_INTEGRATION_ID, type ResolvedConnectionMap } from "@appstrate/core/integration";
import type { ApiAccess } from "@appstrate/core/api-access";
import type { Bundle, PackageIdentity } from "@appstrate/afps-runtime/bundle";
import {
  agentSkills,
  bundleSkills,
  childDeadline,
  childScopeRefusal,
  inheritDependencies,
  secondsLeft,
  specApiAccess,
  specTools,
  type HostedRunTreeScope,
  type ParentScope,
  type RunTreeScope,
  holdRunTreeScope,
  hostedRunTreeScope,
  holdsTool,
  loopHoldings,
} from "../../src/services/run-tree.ts";

const GMAIL = "@acme/gmail";
const SLACK = "@acme/slack";

function connection(connectionId: string): ResolvedConnectionMap[string][number] {
  return {
    connectionId,
    source: "member_pin",
    label: connectionId,
    accountId: `acct-${connectionId}`,
  };
}

function scope(overrides: Partial<RunTreeScope> = {}): RunTreeScope {
  return {
    integrationVersions: { [GMAIL]: { version: "1.2.0", source: "version" } },
    tools: new Map([[GMAIL, new Set(["search", "send"])]]),
    apiAccess: new Map(),
    skills: new Set(["@acme/summarize@1.0.0"]),
    connections: { [GMAIL]: [connection("conn_a")] },
    ...overrides,
  };
}

function codeOf(parent: ParentScope, child: RunTreeScope): string | null {
  return childScopeRefusal(parent, child)?.code ?? null;
}

describe("childScopeRefusal", () => {
  it("names, in each refusal, the key to change", () => {
    const at = (child: Partial<RunTreeScope>, parent: Partial<RunTreeScope> = {}) =>
      childScopeRefusal(scope(parent), scope(child))?.message;
    const versions = (version: string) => ({
      integrationVersions: { [GMAIL]: { version, source: "version" as const } },
    });
    const tools = `\`manifest.integrations_configuration["${GMAIL}"].tools\``;
    expect(at({}, { integrationVersions: {} })).toContain("`manifest.dependencies.integrations`");
    expect(at({ skills: new Set(["@acme/x@1.0.0"]) })).toContain("`manifest.dependencies.skills`");
    expect(at(versions("2.0.0"))).toContain(`\`manifest.dependencies.integrations["${GMAIL}"]\``);
    expect(at({ skills: new Set(["@acme/summarize@2.0.0"]) })).toContain(
      '`manifest.dependencies.skills["@acme/summarize"]`',
    );
    expect(at({ tools: new Map([[GMAIL, new Set(["delete"])]]) })).toContain(tools);
    expect(at({ tools: new Map([[GMAIL, "*"]]) })).toContain(tools);
    expect(at({ connections: { [GMAIL]: [connection("conn_b")] } })).toContain(
      `\`connection_overrides["${GMAIL}"]\``,
    );
  });

  describe("of a launcher in another space, or a chat message", () => {
    const SANDBOX = "@appstrate/sandbox";
    const apart = (parent: Partial<ParentScope> = {}): ParentScope => ({
      ...scope(parent),
      apart: new Set([SANDBOX]),
    });
    const resolved = (...ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { version: "9.0.0", source: "version" as const }]));

    it("compares neither the skills, nor the versions, nor what is part of every run", () => {
      const child = scope({
        integrationVersions: resolved(GMAIL, SANDBOX),
        tools: new Map<string, Set<string> | "*">([
          [GMAIL, new Set(["search"])],
          [SANDBOX, "*"],
        ]),
        apiAccess: new Map([[SANDBOX, {}]]),
        connections: { [SANDBOX]: [connection("conn_s")] },
        skills: new Set(["@acme/other@1.0.0"]),
      });
      expect(codeOf(apart(), child)).toBeNull();
      expect(codeOf(scope(), child)).toBe("run_tree_integration_not_held");
    });

    it("refuses an integration, a tool, an `api_call` or a connection it lacks", () => {
      const at = (child: Partial<RunTreeScope>) => codeOf(apart(), scope(child));
      expect(at({ integrationVersions: resolved(GMAIL, SLACK) })).toBe(
        "run_tree_integration_not_held",
      );
      expect(at({ tools: new Map([[GMAIL, "*"]]) })).toBe("run_tree_tool_not_held");
      expect(at({ apiAccess: new Map([[GMAIL, {}]]) })).toBe("run_tree_api_access_not_held");
      expect(at({ connections: { [GMAIL]: [connection("conn_b")] } })).toBe(
        "run_tree_connection_not_held",
      );
    });

    it("refuses a tool its space blocks, unless the child's blocks it too", () => {
      const every = (...blocked: string[]) =>
        scope({ tools: new Map([[GMAIL, { withheld: new Set(blocked) }]]) });
      const parent = apart(every("send"));
      expect(codeOf(parent, every("send", "delete"))).toBeNull();
      expect(codeOf(parent, every("delete"))).toBe("run_tree_tool_not_held");
      expect(codeOf(parent, scope({ tools: new Map([[GMAIL, "*"]]) }))).toBe(
        "run_tree_tool_not_held",
      );
      expect(codeOf(parent, scope({ tools: new Map([[GMAIL, new Set(["send"])]]) }))).toBe(
        "run_tree_tool_not_held",
      );
      expect(codeOf(parent, scope({ tools: new Map([[GMAIL, new Set(["search"])]]) }))).toBeNull();
      // One space, one set of blocks: a child there is never wider for them.
      expect(codeOf(every("send"), scope({ tools: new Map([[GMAIL, "*"]]) }))).toBeNull();
    });

    it("says to propose what is missing where it can, else to say so", () => {
      const lacking = scope({ integrationVersions: resolved(GMAIL, SLACK) });
      const proposing = apart({
        tools: new Map([[PLATFORM_INTEGRATION_ID, new Set(["propose_settings"])]]),
      });
      expect(childScopeRefusal(proposing, lacking)?.message).toContain(
        "`appstrate_platform__propose_settings`",
      );
      expect(childScopeRefusal(apart(), lacking)?.message).toContain("say so in your answer");
    });
  });

  it("passes a child holding exactly what its parent holds, or less", () => {
    expect(codeOf(scope(), scope())).toBeNull();
    expect(
      codeOf(
        scope(),
        scope({
          tools: new Map([[GMAIL, new Set(["search"])]]),
          skills: new Set(),
          connections: {},
        }),
      ),
    ).toBeNull();
  });

  it("refuses an integration the parent does not declare", () => {
    const child = scope({
      integrationVersions: {
        [GMAIL]: { version: "1.2.0", source: "version" },
        [SLACK]: { version: "1.0.0", source: "version" },
      },
    });
    expect(codeOf(scope(), child)).toBe("run_tree_integration_not_held");
  });

  it("refuses an integration resolved at another version or source", () => {
    expect(
      codeOf(
        scope(),
        scope({ integrationVersions: { [GMAIL]: { version: "1.3.0", source: "version" } } }),
      ),
    ).toBe("run_tree_version_mismatch");
    expect(
      codeOf(
        scope(),
        scope({ integrationVersions: { [GMAIL]: { version: null, source: "draft" } } }),
      ),
    ).toBe("run_tree_version_mismatch");
  });

  it("refuses tools of an integration the parent starts without", () => {
    const parent = scope({ tools: new Map() });
    expect(codeOf(parent, scope())).toBe("run_tree_tool_not_held");
  });

  it("refuses every tool of an integration when the parent holds a list", () => {
    expect(codeOf(scope(), scope({ tools: new Map([[GMAIL, "*"]]) }))).toBe(
      "run_tree_tool_not_held",
    );
  });

  it("refuses a tool the parent does not hold", () => {
    const child = scope({ tools: new Map([[GMAIL, new Set(["search", "delete"])]]) });
    const refusal = childScopeRefusal(scope(), child);
    expect(refusal?.code).toBe("run_tree_tool_not_held");
    expect(refusal?.message).toContain("'delete'");
  });

  it("passes any tool list under a parent holding every tool", () => {
    const parent = scope({ tools: new Map([[GMAIL, "*"]]) });
    expect(codeOf(parent, scope({ tools: new Map([[GMAIL, "*"]]) }))).toBeNull();
    expect(codeOf(parent, scope())).toBeNull();
  });

  describe("an `api_call` limit", () => {
    const READ = ["GET", "HEAD"] as const;
    const FILES = "https://api.acme.test/files/**";
    const refusal = (parent: ApiAccess | null, child: ApiAccess) =>
      childScopeRefusal(
        scope({ apiAccess: new Map(parent ? [[GMAIL, parent]] : []) }),
        scope({ apiAccess: new Map([[GMAIL, child]]) }),
      );

    it.each<[string, ApiAccess, ApiAccess]>([
      ["any limit under a parent with none", {}, { methods: ["POST"], uris: [FILES] }],
      ["no limit under a parent with none", {}, {}],
      [
        "the parent's",
        { methods: [...READ], uris: [FILES] },
        { methods: [...READ], uris: [FILES] },
      ],
      ["a narrower one", { methods: [...READ] }, { methods: ["GET"], uris: [FILES] }],
    ])("passes %s", (_, parent, child) => {
      expect(refusal(parent, child)).toBeNull();
    });

    it.each<[string, ApiAccess | null, ApiAccess, "methods" | "uris"]>([
      ["no limit", { methods: [...READ] }, {}, "methods"],
      [
        "a method the parent lacks",
        { methods: [...READ] },
        { methods: ["GET", "POST"] },
        "methods",
      ],
      ["no uris", { methods: [...READ], uris: [FILES] }, { methods: ["GET"] }, "uris"],
      ["a uri within the parent's", { uris: [FILES] }, { uris: [`${FILES}/a`] }, "uris"],
      ["any call when the parent's limit is unreadable", { methods: [], uris: [] }, {}, "methods"],
      ["any call when the parent has none", null, { methods: ["GET"] }, "methods"],
    ])("refuses %s", (_, parent, child, axis) => {
      const error = refusal(parent, child);
      expect(error).toMatchObject({ status: 403, code: "run_tree_api_access_not_held" });
      expect(error?.message).toContain(`on \`${axis}\``);
      // Leaving the key out helps only where the parent has a limit to give.
      expect(error?.message.includes("to take yours")).toBe(!!parent?.[axis]?.length);
    });

    it("says what the parent allows and which key to change", () => {
      const message = refusal({ methods: [...READ] }, { methods: ["POST"] })?.message;
      expect(message).toContain(`'${GMAIL}'`);
      expect(message).toContain("allows GET, HEAD only");
      expect(message).toContain(
        `\`manifest.integrations_configuration["${GMAIL}"]._meta["dev.appstrate/api"]\``,
      );
    });
  });

  it("refuses a connection the parent is not bound to", () => {
    const child = scope({ connections: { [GMAIL]: [connection("conn_b")] } });
    expect(codeOf(scope(), child)).toBe("run_tree_connection_not_held");
    expect(codeOf(scope({ connections: null }), scope())).toBe("run_tree_connection_not_held");
  });

  it("refuses a skill at another version, and a skill the parent does not have", () => {
    expect(codeOf(scope(), scope({ skills: new Set(["@acme/summarize@2.0.0"]) }))).toBe(
      "run_tree_version_mismatch",
    );
    expect(codeOf(scope(), scope({ skills: new Set(["@acme/translate@1.0.0"]) }))).toBe(
      "run_tree_skill_not_held",
    );
  });
});

describe("inheritDependencies", () => {
  const PLATFORM = "@appstrate/platform";
  const inherit = (
    manifest: Record<string, unknown>,
    parent: Partial<RunTreeScope> = {},
    drafts: string[] = [],
    configuration: Record<string, unknown> = {},
    agentSkills: HostedRunTreeScope["agentSkills"] = new Map([
      ["@acme/summarize", { version: "1.0.0", loaded: true }],
    ]),
  ) =>
    inheritDependencies(
      manifest,
      { ...scope(parent), configuration, agentSkills },
      new Set(drafts),
    );

  it("gives a manifest that names no dependency its parent's, at its parent's versions", () => {
    const completed = {
      display_name: "Child",
      dependencies: {
        integrations: { [GMAIL]: "1.2.0" },
        skills: { "@acme/summarize": "1.0.0" },
      },
      integrations_configuration: { [GMAIL]: { tools: ["search", "send"] } },
      skills_configuration: {},
    };
    for (const dependencies of [undefined, {}, { integrations: {}, skills: {} }]) {
      expect(inherit({ display_name: "Child", ...(dependencies ? { dependencies } : {}) })).toEqual(
        completed,
      );
    }
  });

  it("takes the rest of its parent's configuration but `required`, where its own fields win", () => {
    const held = { scopes: ["read", "write"], auth_key: "oauth" };
    const configured = (own?: Record<string, unknown>) =>
      inherit(own ? { integrations_configuration: { [GMAIL]: own } } : {}, {}, [], {
        [GMAIL]: { ...held, tools: "*", required: true },
      }).integrations_configuration;
    const tools = ["search", "send"];
    expect(configured()).toEqual({ [GMAIL]: { ...held, tools } });
    expect(configured({ scopes: ["read"] })).toEqual({
      [GMAIL]: { ...held, tools, scopes: ["read"] },
    });
  });

  it("holds a skill its parent does not load whole on demand, unless its own fields say so", () => {
    const held = new Map([
      ["@acme/summarize", { version: "1.0.0", loaded: true }],
      ["@acme/yearly", { version: "2.0.0", loaded: false }],
    ]);
    expect(inherit({}, {}, [], {}, held).skills_configuration).toEqual({
      "@acme/yearly": { on_demand: true },
    });
    const own = { "@acme/yearly": { on_demand: false }, "@acme/summarize": { on_demand: true } };
    expect(inherit({ skills_configuration: own }, {}, [], {}, held).skills_configuration).toEqual(
      own,
    );
  });

  const member = (identity: PackageIdentity, manifest: Record<string, unknown>, flags = "") => ({
    identity,
    manifest,
    files: new Map([["SKILL.md", new TextEncoder().encode(`---\nname: x\n${flags}---\n`)]]),
    integrity: "sha256-stub",
  });
  const bundleOf = (root: ReturnType<typeof member>, ...members: (typeof root)[]): Bundle => ({
    bundleFormatVersion: "1.0",
    root: root.identity,
    packages: new Map([root, ...members].map((m) => [m.identity, m])),
    integrity: "sha256-stub",
  });

  it("gives no skill its parent is not told of, unless its parent's agent declares it", () => {
    const hidden = "disable-model-invocation: true\n";
    const declaring = (skills: Record<string, string>) =>
      agentSkills(
        bundleOf(
          member("@acme/agent@1.0.0", { type: "agent", dependencies: { skills } }),
          member("@acme/quote@1.0.0", {
            type: "skill",
            dependencies: { skills: { "@acme/rounding": "^1", "@acme/internal": "^1" } },
          }),
          member("@acme/rounding@1.0.0", { type: "skill" }),
          member("@acme/internal@1.0.0", { type: "skill" }, hidden),
        ),
      );
    const child = inherit({}, {}, [], {}, declaring({ "@acme/quote": "^1" }));
    expect(child.dependencies).toMatchObject({
      skills: { "@acme/quote": "1.0.0", "@acme/rounding": "1.0.0" },
    });
    expect(child.dependencies).not.toHaveProperty(["skills", "@acme/internal"]);
    expect(child.skills_configuration).toEqual({ "@acme/rounding": { on_demand: true } });

    const declared = declaring({ "@acme/quote": "^1", "@acme/internal": "^1" });
    expect(inherit({}, {}, [], {}, declared).dependencies).toHaveProperty(
      ["skills", "@acme/internal"],
      "1.0.0",
    );
  });

  it("gives, of a skill its parent's tree holds at two versions, the one its parent uses", () => {
    const bundle = bundleOf(
      member("@acme/agent@1.0.0", {
        type: "agent",
        dependencies: { skills: { "@acme/tone": "^2", "@acme/house": "^1" } },
      }),
      member("@acme/tone@2.0.0", { type: "skill" }),
      member("@acme/house@1.0.0", { type: "skill" }),
      member("@acme/tone@1.0.0", { type: "skill" }),
    );
    expect(inherit({}, {}, [], {}, agentSkills(bundle)).dependencies).toMatchObject({
      skills: { "@acme/tone": "2.0.0", "@acme/house": "1.0.0" },
    });
    // The child's tree holds both as its parent's does.
    expect(bundleSkills(bundle).size).toBe(3);
  });

  it("gives a manifest that names integrations its parent's tools of those, its own list winning", () => {
    const parent = {
      integrationVersions: {},
      tools: new Map([
        [GMAIL, new Set(["search", "send"])],
        [PLATFORM, new Set(["log", "start_run", "cancel_run"])],
      ]),
    };
    const dependencies = { integrations: { [PLATFORM]: "^1.0.0", [SLACK]: "^1.0.0" } };
    expect(inherit({ dependencies }, parent)).toEqual({
      dependencies,
      integrations_configuration: { [PLATFORM]: { tools: ["log"] } },
    });
    const own = { [PLATFORM]: { tools: ["start_run"] } };
    expect(
      inherit({ dependencies, integrations_configuration: own }, parent).integrations_configuration,
    ).toEqual(own);
  });

  it("leaves a manifest that names only skills, or is malformed, as it is", () => {
    for (const manifest of [
      { dependencies: { skills: { "@acme/summarize": "^1.0.0" } } },
      { dependencies: { integrations: [] } },
      { dependencies: "none" },
      { integrations_configuration: [] },
      { skills_configuration: [] },
    ]) {
      expect(inherit(manifest)).toBe(manifest);
    }
  });

  it("takes every tool as every tool, and a definition with no version as any", () => {
    const parent = {
      integrationVersions: {
        [GMAIL]: { version: null, source: "draft" as const },
        [SLACK]: { version: null, source: "system" as const },
      },
      tools: new Map<string, ReadonlySet<string> | "*">([
        [GMAIL, "*"],
        [SLACK, new Set(["post"])],
      ]),
    };
    expect(inherit({}, parent, [GMAIL, "@acme/summarize"])).toEqual({
      dependencies: {
        integrations: { [GMAIL]: "*", [SLACK]: "*" },
        skills: { "@acme/summarize": "*" },
      },
      integrations_configuration: { [GMAIL]: { tools: "*" }, [SLACK]: { tools: ["post"] } },
      skills_configuration: {},
    });
  });

  it("leaves out an integration its parent runs without, and `start_run` with `cancel_run`", () => {
    const parent = (platform: string[]) => ({
      integrationVersions: {
        [PLATFORM]: { version: null, source: "system" as const },
        [SLACK]: { version: "1.0.0", source: "version" as const },
      },
      tools: new Map([[PLATFORM, new Set(platform)]]),
    });
    const inheritFrom = (platform: string[], manifest = {}) =>
      inherit(manifest, parent(platform), [], {}, new Map());
    expect(inheritFrom(["start_run", "cancel_run", "log"])).toEqual({
      dependencies: { integrations: { [PLATFORM]: "*" }, skills: {} },
      integrations_configuration: { [PLATFORM]: { tools: ["log"] } },
      skills_configuration: {},
    });
    expect(inheritFrom(["start_run"])).toEqual({
      dependencies: { integrations: {}, skills: {} },
      integrations_configuration: {},
      skills_configuration: {},
    });
    const selecting = { integrations_configuration: { [PLATFORM]: { tools: ["start_run"] } } };
    expect(inheritFrom(["start_run"], selecting)).toEqual({
      dependencies: { integrations: { [PLATFORM]: "*" }, skills: {} },
      ...selecting,
      skills_configuration: {},
    });
  });
});

describe("a child's deadline", () => {
  const now = 1_000_000;

  it("falls ten seconds before its parent's, which can still conclude", () => {
    expect(childDeadline(now + 600_000, now)).toBe(now + 590_000);
  });

  it("refuses a child when that leaves it less than a second", () => {
    expect(() => childDeadline(now + 10_900, now)).toThrow(
      expect.objectContaining({ code: "run_tree_deadline_passed" }),
    );
  });

  it("cuts a timeout to the whole seconds left before it, down to none", () => {
    expect(secondsLeft(60, undefined, now)).toBe(60);
    expect(secondsLeft(60, now + 600_000, now)).toBe(60);
    expect(secondsLeft(600, now + 90_500, now)).toBe(90);
    expect(secondsLeft(600, now + 900, now)).toBe(0);
    expect(secondsLeft(600, now - 5_000, now)).toBe(0);
  });
});

describe("specTools", () => {
  const spec = (overrides: Partial<IntegrationSpawnSpec>): IntegrationSpawnSpec =>
    ({ integrationId: GMAIL, ...overrides }) as IntegrationSpawnSpec;

  it("holds the allowlist less what the space blocks or the manifest hides", () => {
    const tools = specTools([
      spec({ toolAllowlist: ["search", "send", "delete"], blockedTools: ["delete"] }),
    ]);
    expect(tools.get(GMAIL)).toEqual(new Set(["search", "send"]));
  });

  it("does not hold a tool whose definition was never approved: it is never exposed", () => {
    const approvedToolFingerprints = { search: ["sha"], send: [] };
    const tools = specTools([
      spec({ toolAllowlist: ["search", "send"], approvedToolFingerprints }),
    ]);
    expect(tools.get(GMAIL)).toEqual(new Set(["search"]));
  });

  it("holds the platform's `api_call`, and the `api_upload` of one that uploads", () => {
    const apiCall = (toolName: string, uploadProtocols?: string[]) => ({
      toolName,
      ...(uploadProtocols ? { uploadProtocols } : {}),
    });
    const apiCalls = [
      apiCall("api_call"),
      apiCall("api_call__files", ["google-resumable"]),
    ] as unknown as IntegrationSpawnSpec["apiCalls"];
    expect(specTools([spec({ toolAllowlist: ["search"], apiCalls })]).get(GMAIL)).toEqual(
      new Set(["search", "api_call", "api_call__files", "api_upload__files"]),
    );
  });

  it("holds every tool but those withheld without an allowlist, its `api_call` served or not", () => {
    const wildcard = spec({
      blockedTools: ["delete"],
      hiddenTools: ["internal", "api_call"],
      approvedToolFingerprints: { search: ["sha"], send: [] },
    });
    const withheld = ["delete", "internal", "api_call", "send"];
    expect(specTools([wildcard]).get(GMAIL)).toEqual({ withheld: new Set(withheld) });
    const apiCalls = [{ toolName: "api_call" }] as unknown as IntegrationSpawnSpec["apiCalls"];
    const held = specTools([{ ...wildcard, apiCalls }]);
    expect(holdsTool(held, GMAIL, "api_call")).toBe(true);
    expect(holdsTool(held, GMAIL, "send")).toBe(false);
    expect(holdsTool(held, GMAIL, "search")).toBe(true);
  });

  it("holds every tool without an allowlist, whatever another spec of it lists", () => {
    const tools = specTools([spec({ toolAllowlist: ["search"] }), spec({})]);
    expect(tools.get(GMAIL)).toBe("*");
  });

  describe("of an integration bound on several connections", () => {
    const reserved = ["api_call__a", "api_call__b", "api_call__c"];
    /** The spec of a connection on `auth`, which serves that auth's `api_call` alone. */
    const on = (auth: string, overrides: Partial<IntegrationSpawnSpec> = {}) =>
      spec({
        hiddenTools: reserved,
        apiCalls: [
          { authKey: auth, toolName: `api_call__${auth}` },
        ] as unknown as IntegrationSpawnSpec["apiCalls"],
        ...overrides,
      });
    const blocked = { blockedTools: ["delete"] };
    const list = { toolAllowlist: ["search", "api_call__a", "api_call__b"] };

    for (const [what, specs, held] of [
      ["two auths", [on("a"), on("b")], { withheld: new Set(["api_call__c"]) }],
      ["every auth", [on("a"), on("b"), on("c")], "*"],
      [
        "two accounts of one auth",
        [on("a"), on("a")],
        { withheld: new Set(["api_call__b", "api_call__c"]) },
      ],
      [
        "two auths, a tool blocked in the space",
        [on("a", blocked), on("b", blocked)],
        { withheld: new Set(["delete", "api_call__c"]) },
      ],
      [
        "two auths, one spec with a list",
        [on("a", { ...blocked, toolAllowlist: ["search"] }), on("b", blocked)],
        { withheld: new Set(["delete", "api_call__c"]) },
      ],
      [
        "two auths, both with a list",
        [on("a", list), on("b", list)],
        new Set(["search", "api_call__a", "api_call__b"]),
      ],
      ["one auth, with a list naming two", [on("a", list)], new Set(["search", "api_call__a"])],
    ] as const) {
      it(`withholds what every spec withholds, whatever their order: ${what}`, () => {
        for (const ordered of [specs, specs.toReversed()]) {
          expect(specTools(ordered).get(GMAIL)).toEqual(held);
        }
      });
    }
  });
});

describe("loopHoldings", () => {
  it("holds a chat message's integrations, which launch no child of a tree", () => {
    const held = { tools: new Map([[GMAIL, "*" as const]]), apiAccess: new Map() };
    const release = holdRunTreeScope("run_message", held);
    expect(loopHoldings("run_message")).toBe(held);
    expect(() => hostedRunTreeScope("run_message")).toThrow("launches child runs");
    release();
    expect(() => loopHoldings("run_message")).toThrow("launches child runs");
  });
});

describe("specApiAccess", () => {
  it("holds the limit of each integration serving `api_call`, `{}` when it has none", () => {
    const spec = (integrationId: string, apiCalls?: object[]) =>
      ({ integrationId, apiCalls }) as unknown as IntegrationSpawnSpec;
    const limited = { toolName: "api_call", apiAccess: { methods: ["GET"] } };
    expect(
      specApiAccess([
        spec(GMAIL, [limited]),
        spec(SLACK, [{ toolName: "api_call" }]),
        spec("@acme/notes"),
      ]),
    ).toEqual(
      new Map<string, ApiAccess>([
        [GMAIL, { methods: ["GET"] }],
        [SLACK, {}],
      ]),
    );
  });
});
