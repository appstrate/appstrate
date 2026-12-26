// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  validateManifest,
  extractSkillMeta,
  agentManifestSchema,
  AFPS_SCHEMA_VERSION,
} from "../src/validation.ts";
import { agentManifestSchema as afpsAgentManifestSchema } from "@afps-spec/schema";

// ─────────────────────────────────────────────
// Helpers — minimal valid manifests
// ─────────────────────────────────────────────

function validAgentManifest(overrides?: Record<string, unknown>) {
  return {
    name: "@test/my-agent",
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    display_name: "My Agent",
    author: "test",
    ...overrides,
  };
}

function validSkillManifest(overrides?: Record<string, unknown>) {
  return {
    name: "@test/my-skill",
    version: "1.0.0",
    type: "skill",
    ...overrides,
  };
}

// ─────────────────────────────────────────────
// validateManifest
// ─────────────────────────────────────────────

describe("validateManifest", () => {
  it("valid agent manifest", () => {
    const result = validateManifest(validAgentManifest());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.manifest).toBeDefined();
  });

  it("valid skill manifest", () => {
    const result = validateManifest(validSkillManifest());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("invalid manifest — missing name", () => {
    const result = validateManifest(validSkillManifest({ name: undefined }));
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("invalid manifest — missing version", () => {
    const result = validateManifest(validSkillManifest({ version: undefined }));
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("missing type field rejects with a typed Unknown package type error", () => {
    // Without a `type`, validateManifest fails fast with a single typed Zod
    // issue keyed on `type` rather than running the permissive base schema.
    // This makes the dispatcher's contract explicit: `type` is the AFPS
    // discriminator and MUST be one of agent|skill|integration.
    const { type: _, ...noType } = validAgentManifest();
    const result = validateManifest(noType);
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^type:.*Unknown package type/);
  });

  it("empty manifest emits the single dispatcher-level Unknown package type error", () => {
    // The dispatcher fails fast before the base schema runs, so we get one
    // typed error instead of an aggregate of name/version/type misses.
    const result = validateManifest({});
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^type:.*Unknown package type/);
  });

  it("invalid scoped name format", () => {
    const result = validateManifest(validSkillManifest({ name: "bad-name" }));
    expect(result.valid).toBe(false);
    expect(
      result.errors.some((e) => e.includes("@scope/name") || e.includes("@scope/package-name")),
    ).toBe(true);
  });

  it("slug-only name (without scope) is rejected", () => {
    const result = validateManifest(validSkillManifest({ name: "my-skill" }));
    expect(result.valid).toBe(false);
    expect(
      result.errors.some((e) => e.includes("@scope/name") || e.includes("@scope/package-name")),
    ).toBe(true);
  });

  it("invalid semver version", () => {
    const result = validateManifest(validSkillManifest({ version: "not-a-version" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("semver"))).toBe(true);
  });

  it("agent manifest valid without optional default fields", () => {
    // Minimal agent manifest — no dependencies, timeout
    const manifest = {
      name: "@test/minimal",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Minimal Agent",
      author: "test",
      // dependencies, timeout, integrations_configuration intentionally omitted
    };

    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);

    // Zod output should NOT inject defaults anymore
    const m = result.manifest as Record<string, unknown>;
    expect(m.dependencies).toBeUndefined();
    expect(m.timeout).toBeUndefined();
    expect(m.integrations_configuration).toBeUndefined();
  });

  it("agent with dependencies (skills/integrations)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail": "^1.0.0" },
          skills: { "@test/skill": "^1.0.0", "@test/other": "~2.3.0" },
        },
      }),
    );
    expect(result.valid).toBe(true);
    const m = result.manifest as Record<string, unknown>;
    const deps = m.dependencies as Record<string, unknown>;
    expect(deps.skills).toEqual({ "@test/skill": "^1.0.0", "@test/other": "~2.3.0" });
    expect(deps.integrations).toEqual({ "@test/gmail": "^1.0.0" });
  });

  // AFPS retires `dependencies.tools` and `dependencies.providers`. Every reader destructures exactly
  // `{ skills, integrations }`, so a retired spelling is inert — accepting it silently
  // ships an agent whose dependency is never resolved (#1021). Author input rejects,
  // an already-persisted manifest is tolerated.
  it("names the current platform integration when an author supplies runtime_tools", () => {
    const raw = validAgentManifest({ runtime_tools: ["pin"] });
    expect(validateManifest(raw).errors[0]).toContain("@appstrate/platform");
    expect(validateManifest(raw, { retiredDependencyKeys: "tolerate" }).valid).toBe(true);
  });

  it("rejects dependencies.tools on the author path, naming the replacement", () => {
    const result = validateManifest(
      validAgentManifest({ dependencies: { tools: { "@appstrate/report": "^1.0.0" } } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toStartWith("dependencies.tools:");
    expect(result.errors[0]).toContain("source.server");
  });

  it("rejects dependencies.providers on the author path, naming the replacement key", () => {
    const result = validateManifest(
      validAgentManifest({ dependencies: { providers: { "@appstrate/gmail": "^1.0.0" } } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toStartWith("dependencies.providers:");
    expect(result.errors[0]).toContain("dependencies.integrations");
  });

  it("says where a dependency's options go when they stand in place of its version range", () => {
    const integrations = { "@appstrate/sandbox": { version: "^1.0.0", tools: ["bash"] } };
    const skills = { "@acme/tone": { version: "^1.0.0", on_demand: true } };
    const result = validateManifest(validAgentManifest({ dependencies: { integrations, skills } }));
    expect(result.valid).toBe(false);
    const [integration, skill] = ["integrations", "skills"].map((kind) =>
      result.errors.find((error) => error.startsWith(`dependencies.${kind}.`))!,
    );
    expect(integration).toContain('its version range alone, such as "^1.0.0"');
    expect(integration).toContain('go in `integrations_configuration["<package id>"]`');
    expect(skill).toContain('go in `skills_configuration["<package id>"]`');
  });

  for (const placement of ["path", "body", undefined]) {
    it(`names the accepted placements and the way out for delivery.http.in ${placement}`, () => {
      const result = validateManifest({
        type: "integration",
        name: "@acme/keyed",
        version: "1.0.0",
        schema_version: "0.3",
        display_name: "Keyed",
        source: { kind: "none" },
        auths: {
          key: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: { key: { type: "string" } } } },
            authorized_uris: ["https://api.example.com/**"],
            delivery: { http: { in: placement, name: "key", value: "{$credential.key}" } },
          },
        },
        _meta: { "dev.appstrate/api": { auths: { key: {} } } },
      });
      expect(result.errors).toEqual([
        expect.stringMatching(
          /^auths\.key\.delivery\.http\.in: .*"header".*"query".*delivery\.env.*\{\{field\}\}/,
        ),
      ]);
      expect(result.errors[0]).not.toContain("cookie");
    });
  }

  for (const [type, placement, message] of [
    ["api_key", "cookie", /"cookie" is not accepted: a cookie is a request header.*name: "Cookie"/],
    ["oauth2", "query", /"query" is not accepted on an auth of type oauth2: .*RFC 9700/],
    ["basic", "query", /"query" is not accepted on an auth of type basic: .*RFC 7617/],
  ] as const) {
    it(`gives the specific refusal of ${placement} on ${type}`, () => {
      const result = validateManifest({
        type: "integration",
        name: "@acme/keyed",
        version: "1.0.0",
        schema_version: "0.3",
        display_name: "Keyed",
        source: { kind: "none" },
        auths: {
          key: {
            type,
            ...(type === "oauth2"
              ? {
                  authorization_endpoint: "https://auth.example.com/authorize",
                  token_endpoint: "https://auth.example.com/token",
                }
              : {
                  credentials: {
                    schema: { type: "object", properties: { key: { type: "string" } } },
                  },
                }),
            authorized_uris: ["https://api.example.com/**"],
            delivery: {
              http: {
                in: placement,
                name: "key",
                value: `{$credential.${type === "oauth2" ? "access_token" : "key"}}`,
              },
            },
          },
        },
        _meta: { "dev.appstrate/api": { auths: { key: {} } } },
      });
      expect(result.errors).toEqual([expect.stringMatching(message)]);
      expect(result.errors[0]).toStartWith("auths.key.delivery.http.in: ");
    });
  }

  it("rejects every retired dependency key at once", () => {
    const result = validateManifest(
      validAgentManifest({ dependencies: { tools: {}, providers: {}, skills: {} } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  // Not agent-specific: any package type may declare `dependencies`.
  it("rejects a retired dependency key on a non-agent manifest", () => {
    const result = validateManifest(
      validSkillManifest({ dependencies: { tools: { "@test/x": "^1.0.0" } } }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toStartWith("dependencies.tools:");
  });

  // THE anti-regression: a published manifest carrying the retired key is
  // re-validated on every run (`registry-run-resolver`). Rejecting it there
  // would 500 the run of an agent that can never be repaired in place, because
  // a published artifact is immutable + integrity-checked.
  it("tolerates a retired dependency key on the read path, untouched", () => {
    const stored = validAgentManifest({
      dependencies: {
        tools: { "@appstrate/report": "^1.0.0" },
        skills: { "@test/skill": "^1.0.0" },
      },
    });
    const result = validateManifest(stored, { retiredDependencyKeys: "tolerate" });
    expect(result.valid).toBe(true);
    const deps = (result.manifest as Record<string, unknown>).dependencies as Record<
      string,
      unknown
    >;
    // Tolerated means LEFT ALONE — this validator never rewrites stored bytes.
    expect(deps.tools).toEqual({ "@appstrate/report": "^1.0.0" });
    expect(deps.skills).toEqual({ "@test/skill": "^1.0.0" });
  });

  // The fix must not close `dependencies`: AFPS §10 mandates extensibility for
  // objects it does not explicitly close, so an unknown extension key stays legal.
  it("accepts the canonical dependency maps plus an unrelated extension key", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          skills: { "@test/skill": "^1.0.0" },
          integrations: { "@test/gmail": "^1.0.0" },
          _meta: { "dev.appstrate/note": "still legal" },
        },
      }),
    );
    expect(result.valid).toBe(true);
    const deps = (result.manifest as Record<string, unknown>).dependencies as Record<
      string,
      unknown
    >;
    expect(deps._meta).toEqual({ "dev.appstrate/note": "still legal" });
  });

  it("accepts an output schema", () => {
    const result = validateManifest(
      validAgentManifest({
        output: { schema: { type: "object", properties: { x: { type: "string" } } } },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("agent with integrations declared as bare version string (canonical §4.1 form)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("accepts an integration dependency as a bare semver string (AFPS §4.1)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("accepts per-integration config in integrations_configuration with scopes + auth_key (§4.4)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
        integrations_configuration: {
          "@test/gmail-mcp": {
            scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
            auth_key: "oauth",
          },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("keeps a well-formed api_call limit, and refuses a malformed one at its path", () => {
    const withLimit = (limit: unknown) =>
      validateManifest(
        validAgentManifest({
          dependencies: { integrations: { "@test/gmail-mcp": "^1.0.0" } },
          integrations_configuration: {
            "@test/gmail-mcp": { _meta: { "dev.appstrate/api": limit } },
          },
        }),
      );
    const good = withLimit({ methods: ["GET"] });
    expect(good.valid).toBe(true);
    expect(JSON.stringify(good.manifest)).toContain('"methods":["GET"]');
    const bad = withLimit({ methods: ["FETCH"] });
    expect(bad.valid).toBe(false);
    expect(bad.errors.join("\n")).toContain(
      "integrations_configuration.@test/gmail-mcp._meta.dev.appstrate/api.methods.0",
    );
  });

  it("accepts the tools wildcard '*' in integrations_configuration (issue #547)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
        integrations_configuration: {
          "@test/gmail-mcp": { tools: "*", auth_key: "primary" },
        },
      }),
    );
    expect(result.valid).toBe(true);
    const cfg = (
      result.manifest as { integrations_configuration?: Record<string, { tools?: unknown }> }
    ).integrations_configuration;
    expect(cfg?.["@test/gmail-mcp"]?.tools).toBe("*");
  });

  it("accepts an explicit tools array in integrations_configuration", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
        integrations_configuration: {
          "@test/gmail-mcp": { tools: ["send_email", "list_threads"] },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("rejects a non-wildcard string for integrations_configuration tools", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
        integrations_configuration: {
          "@test/gmail-mcp": { tools: "all" as unknown as string[] },
        },
      }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("tools"))).toBe(true);
  });

  it("accepts skill dependency values as bare semver strings (§4.1)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          skills: { "@test/skill": "^1.0.0", "@test/other": "^2.0.0" },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("rejects an integration dependency in object form (§4.1)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: {
            "@test/gmail-mcp": { version: "^1.0.0" } as unknown as string,
          },
        },
      }),
    );
    expect(result.valid).toBe(false);
  });

  it("rejects an integrations_configuration entry with no matching dependency (§4.4)", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          integrations: { "@test/gmail-mcp": "^1.0.0" },
        },
        integrations_configuration: {
          "@test/orphan": { tools: ["x"] },
        },
      }),
    );
    expect(result.valid).toBe(false);
  });

  it("accepts skills_configuration for declared skills only (§4.5)", () => {
    const configured = (skills_configuration: Record<string, unknown>) =>
      validateManifest(
        validAgentManifest({
          dependencies: { skills: { "@test/yearly": "^1.0.0" } },
          skills_configuration,
        }),
      );
    expect(configured({ "@test/yearly": { on_demand: true } }).valid).toBe(true);
    expect(configured({ "@test/yearly": { on_demand: "yes" } }).valid).toBe(false);
    const orphan = configured({ "@test/orphan": { on_demand: true } });
    expect(orphan.valid).toBe(false);
    expect(orphan.errors.join()).toContain(
      'skills_configuration["@test/orphan"] has no matching dependencies.skills["@test/orphan"] entry',
    );
  });

  it("agent with built-in skill using wildcard version", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          skills: { "@appstrate/built-in-skill": "*" },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("rejects a list of skills in dependencies, which is a map", () => {
    const result = validateManifest(
      validAgentManifest({
        dependencies: {
          skills: ["@test/skill"],
        },
      }),
    );
    expect(result.valid).toBe(false);
  });

  // ─── schema_version format validation (AFPS 0.x) ───

  it("rejects schema_version with patch segment (0.1.0)", () => {
    const result = validateManifest(validAgentManifest({ schema_version: "0.1.0" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("schema_version"))).toBe(true);
  });

  it("rejects schema_version without minor segment (0)", () => {
    const result = validateManifest(validAgentManifest({ schema_version: "0" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("schema_version"))).toBe(true);
  });

  it("rejects schema_version with v prefix (v0.1)", () => {
    const result = validateManifest(validAgentManifest({ schema_version: "v0.1" }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("schema_version"))).toBe(true);
  });

  it("rejects schema_version with wrong major (1.0)", () => {
    const result = validateManifest(validAgentManifest({ schema_version: "1.0" }));
    expect(result.valid).toBe(false);
  });

  it("accepts schema_version with higher minor (0.99)", () => {
    const result = validateManifest(validAgentManifest({ schema_version: "0.99" }));
    expect(result.valid).toBe(true);
  });

  // ─── Default manifest validation (all package types) ───

  it("default agent manifest (Hello World) is valid", () => {
    // Mirrors HELLO_WORLD_MANIFEST from strate/apps/api/src/services/default-agent.ts
    const manifest = {
      name: "@test-org/hello-world",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Hello World",
      author: "Appstrate",
      description: "A demo agent",
      keywords: ["demo", "example", "getting-started"],
    };
    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("default agent manifest (agent-service fallback) is valid", () => {
    // Mirrors dbRowToLoadedAgent fallback in strate/apps/api/src/services/agent-service.ts
    // author is empty — tolerated by core for local drafts (AFPS requires it for publication)
    const manifest = {
      name: "@test-org/fallback-agent",
      version: "0.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Fallback",
      author: "",
      description: "",
      dependencies: { integrations: {} },
    };
    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("agent manifest without author is accepted (tolerant local editing)", () => {
    const { author: _, ...noAuthor } = validAgentManifest();
    const result = validateManifest(noAuthor);
    expect(result.valid).toBe(true);
  });

  it("default agent manifest (frontend defaultFormState) is valid", () => {
    // Mirrors assemblePayload output from strate/apps/web/src/components/agent-editor/utils.ts
    const manifest = {
      name: "@test-org/my-agent",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "My Agent",
      description: "An agent",
      author: "user@example.com",
      dependencies: { integrations: {} },
    };
    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("default skill manifest (content-module-factory) is valid", () => {
    // Mirrors makeContentPackageModule("skill") from strate/apps/web
    const manifest = {
      name: "@test-org/my-skill",
      version: "1.0.0",
      type: "skill",
      schema_version: "0.1",
    };
    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("preserves unknown fields at all nesting levels (passthrough)", () => {
    const manifest = {
      ...validAgentManifest(),
      customTopLevel: "preserved",
      timeout: 300,
      dependencies: {
        integrations: { "@test/google": "^1.0.0" },
        skills: {},
        customDepsField: "preserved",
      },
      integrations_configuration: {
        "@test/google": {
          scopes: ["gmail.readonly"],
          customConfigField: true,
        },
      },
    };

    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);
    const m = result.manifest as Record<string, unknown>;
    expect(m.customTopLevel).toBe("preserved");
    expect(m.timeout).toBe(300);

    const deps = m.dependencies as Record<string, unknown>;
    expect(deps.customDepsField).toBe("preserved");

    const cfg = m.integrations_configuration as Record<string, Record<string, unknown>>;
    expect(cfg["@test/google"]!.customConfigField).toBe(true);
  });
});

// ─────────────────────────────────────────────
// validateManifest — the three AFPS package types
// ─────────────────────────────────────────────

describe("validateManifest — JSON Schema dialect (§5)", () => {
  it("reports a schema written in another draft as an issue on that schema", () => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { key: { type: "string" } },
    };
    const issues = [{ path: "input.schema", message: expect.stringContaining("2020-12 only") }];
    expect(validateManifest(validAgentManifest({ input: { schema } }))).toMatchObject({
      valid: false,
      issues,
    });
  });
});

describe("validateManifest — package-type dispatch", () => {
  it("dispatches an integration manifest", () => {
    const r = validateManifest({
      name: "@test/gmail",
      version: "1.0.0",
      type: "integration",
      schema_version: "0.1",
      display_name: "Gmail",
      source: { kind: "remote", remote: { url: "https://x/mcp", transport: "streamable-http" } },
      auths: {
        oauth: {
          type: "oauth2",
          issuer: "https://idp",
          authorized_uris: ["https://api/**"],
          delivery: {
            http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
          },
        },
      },
    });
    expect(r.valid).toBe(true);
  });

  it("dispatches a local integration declaring its server inline", () => {
    const r = validateManifest({
      name: "@test/fetch-json",
      version: "1.0.0",
      type: "integration",
      schema_version: "0.1",
      display_name: "Fetch JSON",
      source: {
        kind: "local",
        server: {
          type: "node",
          entry_point: "server/index.js",
          mcp_config: { command: "node", args: ["server/index.js"] },
        },
      },
    });
    expect(r.valid).toBe(true);
  });
});

// ─────────────────────────────────────────────
// validateManifest — v2 §3.1 common fields
// ─────────────────────────────────────────────

describe("validateManifest — v2 common fields (§3.1)", () => {
  it("accepts a manifest declaring every v2 common field at once", () => {
    const result = validateManifest(
      validSkillManifest({
        long_description: "Detailed prose",
        homepage: "https://example.com",
        documentation: "https://docs.example.com",
        support: "https://example.com/issues",
        icon: "icon.png",
        icons: [{ src: "icon-128.png", size: "128x128", theme: "dark" }],
        screenshots: ["s1.png"],
        privacy_policies: ["https://example.com/privacy"],
        compatibility: { platforms: ["darwin"], runtimes: { node: ">=18" } },
        author: "Jane Doe",
        repository: "https://github.com/test/repo",
        _meta: { "com.example.x": { foo: "bar" } },
      }),
    );
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("author — accepts structured object form", () => {
    const result = validateManifest(
      validSkillManifest({
        author: { name: "Jane Doe", email: "jane@example.com", url: "https://jane.example" },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("author — accepts bare string form", () => {
    const result = validateManifest(validSkillManifest({ author: "Jane Doe" }));
    expect(result.valid).toBe(true);
  });

  it("repository — accepts structured object form", () => {
    const result = validateManifest(
      validSkillManifest({
        repository: {
          type: "git",
          url: "https://github.com/test/repo.git",
          directory: "packages/pkg",
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("repository — accepts bare string form", () => {
    const result = validateManifest(
      validSkillManifest({ repository: "https://github.com/test/repo" }),
    );
    expect(result.valid).toBe(true);
  });

  it("icons — rejects malformed size", () => {
    // The icon-object regex comes from AFPS.
    const result = validateManifest(
      validSkillManifest({ icons: [{ src: "icon.png", size: "not-a-size" }] }),
    );
    expect(result.valid).toBe(false);
  });

  it("_meta — accepts reverse-DNS-namespaced keys (round-trips)", () => {
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "com.example.publisher": { reviewedBy: "ops" },
          "dev.afps.audit": { trail: ["a", "b"] },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("_meta — rejects scalar values under a namespace key (§10.1 strictness)", () => {
    // AFPS §10.1: `_meta.<reverse-dns-key>` MUST be a JSON object. The canonical
    // schema enforces this — the previous appstrate-local laxer copy accepted
    // strings/numbers/booleans which was a spec gap. Audit finding 1.15.
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "dev.appstrate/foo": "string-not-object",
        },
      }),
    );
    expect(result.valid).toBe(false);
  });

  it("_meta — rejects arrays and other non-object values under a namespace key", () => {
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "com.example.x": [1, 2, 3],
        },
      }),
    );
    expect(result.valid).toBe(false);
  });

  it("common-field shapes — accept the canonical agent-full example (drift snapshot)", () => {
    // Audit 1.15 drift gate: the local common-field shapes (authorObject /
    // repositoryObject) must accept anything the canonical AFPS `agentManifestSchema` accepts. We pin a representative
    // sample derived from `afps-spec/examples/agent-full/manifest.json` and
    // assert BOTH schemas validate it. If `@afps-spec/schema` ever tightens one
    // of these shapes (e.g. requires `repository.directory`), the local copy
    // will silently keep accepting the looser shape and this test will catch
    // the divergence on the next CI run.
    const sample = {
      name: "@example/customer-intake",
      version: "1.2.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Customer Intake Assistant",
      description: "Collects inbound requests and prepares a structured summary.",
      keywords: ["workflow", "intake", "support"],
      license: "MIT",
      repository: "https://example.com/afps/customer-intake",
      author: "AFPS Examples",
      icons: [{ src: "icon-128.png", size: "128x128", theme: "dark" as const }],
      compatibility: {
        platforms: ["darwin", "linux"] as Array<"darwin" | "linux">,
        runtimes: { node: ">=18" },
      },
    };

    // Canonical schema must accept it.
    const canonical = afpsAgentManifestSchema.safeParse(sample);
    expect(canonical.success).toBe(true);

    // Local schema (via validateManifest dispatch) must accept it too.
    const local = validateManifest(sample);
    expect(local.valid).toBe(true);
  });

  it("common-field shapes — author/repository object forms parity (drift snapshot)", () => {
    const sample = {
      name: "@example/pkg",
      version: "1.0.0",
      type: "agent" as const,
      schema_version: "0.1",
      display_name: "Pkg",
      author: { name: "Jane", email: "jane@example.com", url: "https://jane.example" },
      repository: {
        type: "git",
        url: "https://github.com/test/repo.git",
        directory: "packages/pkg",
      },
    };
    const canonical = afpsAgentManifestSchema.safeParse(sample);
    expect(canonical.success).toBe(true);

    const local = validateManifest(sample);
    expect(local.valid).toBe(true);
  });

  // ── schema_version MAJOR-policy (§2.4) ──

  it("schema_version — agent schema rejects forward-major (3.0) at the Zod boundary", () => {
    // Per AFPS §2.4, consumers MUST reject manifests whose MAJOR exceeds the
    // highest supported. The lift into the common manifest schema means
    // programmatic `safeParse` calls now fail at the schema boundary, not only
    // at the bundle/DB layer.
    const result = agentManifestSchema.safeParse({
      name: "@test/my-agent",
      version: "1.0.0",
      type: "agent",
      schema_version: "3.0",
      display_name: "My Agent",
      author: "test",
    });
    expect(result.success).toBe(false);
  });

  it("schema_version — agent schema accepts higher MINOR (0.5) as best-effort (§2.4)", () => {
    const result = agentManifestSchema.safeParse({
      name: "@test/my-agent",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.5",
      display_name: "My Agent",
      author: "test",
    });
    expect(result.success).toBe(true);
  });

  it("schema_version — AFPS_SCHEMA_VERSION is a version this build reads back", () => {
    // Pinned so a spec bump is a deliberate edit.
    expect(AFPS_SCHEMA_VERSION).toBe("0.3");
    expect(
      validateManifest(validAgentManifest({ schema_version: AFPS_SCHEMA_VERSION })).valid,
    ).toBe(true);
  });

  // ── _meta strict-reject malformed namespace keys (AFPS 0.1, §2 + §10.1) ──

  it("_meta — hard-rejects malformed namespace key (§2 — malformed key = malformed package)", () => {
    // AFPS 0.1 makes the upstream `metaSchema` STRICT. A key like `nodots/foo`
    // violates Appendix B's META_NAMESPACE_KEY regex (a `/`-prefixed key's
    // namespace must contain at least one `.`), so it is a malformed key — and
    // a malformed key makes the package malformed, which consumers MUST reject
    // (§2). Only WELL-FORMED unknown namespaces are tolerated (§10.1); malformed
    // keys are rejected at parse time, no warning emitted.
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "nodots/foo": { foo: "bar" },
        },
      }),
    );
    expect(result.valid).toBe(false);
    // The rejection must reference the `_meta` path / offending key.
    expect(result.errors.some((e) => e.includes("_meta") || e.includes("nodots/foo"))).toBe(true);
  });

  it("_meta — bare key with no namespace prefix is accepted (matches META_NAMESPACE_KEY)", () => {
    // The Appendix B regex makes the namespace prefix optional; a bare key
    // like `bare-key` is structurally valid (`[A-Za-z0-9._-]+`). No warning,
    // no reject.
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "bare-key": { foo: "bar" },
        },
      }),
    );
    expect(result.valid).toBe(true);
  });

  it("_meta — still hard-rejects the reserved MCP prefixes (§10)", () => {
    // Producers MUST NOT use `mcp/` / `modelcontextprotocol/`. The §10 reservation
    // is strictly stronger than §10.1's "don't reject unknown keys" rule.
    const result = validateManifest(
      validSkillManifest({
        _meta: {
          "mcp/foo": { bar: "baz" },
        },
      }),
    );
    expect(result.valid).toBe(false);
  });
});

// ─────────────────────────────────────────────
// extractSkillMeta
// ─────────────────────────────────────────────

describe("extractSkillMeta", () => {
  it("valid frontmatter", () => {
    const content = `---
name: my-skill
description: A useful skill
---
# Content here`;
    const result = extractSkillMeta(content);
    expect(result.name).toBe("my-skill");
    expect(result.description).toBe("A useful skill");
    expect(result.warnings).toHaveLength(0);
  });

  it("frontmatter with quoted values", () => {
    const content = `---
name: "quoted-name"
description: 'quoted description'
---`;
    const result = extractSkillMeta(content);
    expect(result.name).toBe("quoted-name");
    expect(result.description).toBe("quoted description");
  });

  it("frontmatter without name", () => {
    const content = `---
description: A skill without name
---`;
    const result = extractSkillMeta(content);
    expect(result.name).toBe("");
    expect(result.warnings.some((w) => w.includes("name"))).toBe(true);
  });

  it("no frontmatter", () => {
    const content = "Just some markdown content";
    const result = extractSkillMeta(content);
    expect(result.name).toBe("");
    expect(result.description).toBe("");
    expect(result.warnings.some((w) => w.includes("frontmatter"))).toBe(true);
  });

  // These two lock the delegation to `parseSkillFrontmatter`: a
  // Windows-authored SKILL.md the gate accepts must not read as metadata-less
  // here, and a BOM'd one must read as nothing at all.
  it("reads CRLF line endings", () => {
    const result = extractSkillMeta("---\r\nname: my-skill\r\ndescription: A skill\r\n---\r\nBody");
    expect(result.name).toBe("my-skill");
    expect(result.description).toBe("A skill");
    expect(result.warnings).toHaveLength(0);
  });

  it("reads nothing behind a UTF-8 BOM, exactly as the runtime does", () => {
    const result = extractSkillMeta("\uFEFF---\nname: my-skill\ndescription: A skill\n---\nBody");
    expect(result.name).toBe("");
    expect(result.description).toBe("");
    expect(result.warnings.some((w) => w.includes("frontmatter"))).toBe(true);
  });
});
