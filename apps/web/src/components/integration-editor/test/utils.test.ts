// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { findUnboundedInjectedCredentials } from "@appstrate/core/integration";
import { defaultIntegrationManifest } from "../../agent-editor/utils";
import {
  changeAuthType,
  changeCredentialFields,
  getAuths,
  getSource,
  getToolsPolicy,
  emptyAuth,
  isRemoteSourceUrl,
  placeDelivery,
  setAuths,
  setSource,
  setToolsPolicy,
  unstoredDeliveryFields,
  AUTH_TYPES,
  type AuthState,
  type AuthType,
} from "../utils";

describe("integration-editor source", () => {
  it("round-trips a remote source", () => {
    const m = setSource(
      {},
      {
        kind: "remote",
        remoteUrl: "https://x.test/mcp/v1",
        serverType: "node",
        entryPoint: "",
        command: "",
        args: [],
      },
    );
    expect((m.source as any).kind).toBe("remote");
    expect((m.source as any).remote.url).toBe("https://x.test/mcp/v1");
    const back = getSource(m);
    expect(back.kind).toBe("remote");
    expect(back.remoteUrl).toBe("https://x.test/mcp/v1");
  });

  const local = {
    kind: "local" as const,
    remoteUrl: "",
    serverType: "node",
    entryPoint: "server/index.ts",
    command: "bun",
    args: ["server/index.ts", "--stdio"],
  };

  it("emits the inline run declaration of a local source", () => {
    expect(setSource({}, local)).toEqual({
      source: {
        kind: "local",
        server: {
          type: "node",
          entry_point: "server/index.ts",
          mcp_config: { command: "bun", args: ["server/index.ts", "--stdio"] },
        },
      },
    });
  });

  it("round-trips a local source", () => {
    expect(getSource(setSource({}, local))).toEqual(local);
  });

  it("omits `args` when there are none", () => {
    const m = setSource({}, { ...local, args: [] });
    expect((m.source as any).server.mcp_config).toEqual({ command: "bun" });
  });

  it("keeps `mcp_config.env`, `tools` and unknown keys when the form edits its own fields", () => {
    const stored = {
      source: {
        kind: "local",
        server: {
          type: "node",
          entry_point: "old.js",
          mcp_config: {
            command: "node",
            args: ["old.js"],
            env: { LOG_LEVEL: "debug" },
            platform_overrides: { win32: { command: "node.exe" } },
          },
          tools: [{ name: "ssh_exec", description: "Run a command" }],
          x_extra: 1,
        },
      },
    };
    const next = setSource(stored, {
      ...getSource(stored),
      serverType: "python",
      entryPoint: "server.py",
      command: "python3",
      args: [],
    });
    expect((next.source as any).server).toEqual({
      type: "python",
      entry_point: "server.py",
      mcp_config: {
        command: "python3",
        env: { LOG_LEVEL: "debug" },
        platform_overrides: { win32: { command: "node.exe" } },
      },
      tools: [{ name: "ssh_exec", description: "Run a command" }],
      x_extra: 1,
    });
  });

  it("drops the local declaration when the kind moves to remote", () => {
    const m = setSource(setSource({}, local), {
      ...local,
      kind: "remote",
      remoteUrl: "https://x.test/mcp",
    });
    expect((m.source as any).server).toBeUndefined();
  });

  it("keeps a server type the form does not list, and rewrites it only when changed", () => {
    const manifest = { source: { kind: "local", server: { type: "deno", entry_point: "x" } } };
    const source = getSource(manifest);
    expect(source.serverType).toBe("deno");
    expect((setSource(manifest, source).source as any).server.type).toBe("deno");
    expect((setSource(manifest, { ...source, serverType: "node" }).source as any).server.type).toBe(
      "node",
    );
  });

  const remote = (remoteUrl: string) => ({
    kind: "remote" as const,
    remoteUrl,
    serverType: "node",
    entryPoint: "",
    command: "",
    args: [] as string[],
  });

  it("gives a new integration's auth the source host as its allowlist, once the URL names one", () => {
    const typed = ["https://", "https://exa", "https://example.com/mcp"].reduce(
      (m, url) => setSource(m, remote(url)),
      defaultIntegrationManifest("acme"),
    );
    expect((typed.auths as any).primary.authorized_uris).toEqual(["https://example.com/**"]);
    expect(findUnboundedInjectedCredentials(typed)).toEqual([]);
  });

  it("gives a URL-form template's auth the variable's own allowlist", () => {
    const typed = ["{$variable.base_url}", "{$variable.base_url}/api/v4/mcp"].reduce(
      (m, url) => setSource(m, remote(url)),
      defaultIntegrationManifest("acme"),
    );
    expect((typed.auths as any).primary.authorized_uris).toEqual(["{$variable.base_url}/**"]);
    expect(findUnboundedInjectedCredentials(typed)).toEqual([]);
  });

  it("gives a host-form template's auth its templated origin", () => {
    const m = setSource(
      defaultIntegrationManifest("acme"),
      remote("https://{$variable.tenant}.example.com/mcp"),
    );
    expect((m.auths as any).primary.authorized_uris).toEqual([
      "https://{$variable.tenant}.example.com/**",
    ]);
    expect(findUnboundedInjectedCredentials(m)).toEqual([]);
  });

  it("follows the source from a literal URL to a template and back", () => {
    const steps = [
      "https://gitlab.com/api/v4/mcp",
      "{$variable.base_url}/api/v4/mcp",
      "https://gitlab.com/api/v4/mcp",
    ];
    const allowlists: unknown[] = [];
    steps.reduce((m, url) => {
      const next = setSource(m, remote(url));
      allowlists.push((next.auths as any).primary.authorized_uris);
      return next;
    }, defaultIntegrationManifest("acme"));
    expect(allowlists).toEqual([
      ["https://gitlab.com/**"],
      ["{$variable.base_url}/**"],
      ["https://gitlab.com/**"],
    ]);
  });

  it("accepts an absolute URL or a URL template as the remote URL, nothing else", () => {
    expect(isRemoteSourceUrl("https://x.test/mcp")).toBe(true);
    expect(isRemoteSourceUrl("{$variable.base_url}/mcp")).toBe(true);
    expect(isRemoteSourceUrl("https://{$variable.tenant}.example.com/mcp")).toBe(true);
    expect(isRemoteSourceUrl("")).toBe(false);
    expect(isRemoteSourceUrl("{$variable.base_url}?x=1")).toBe(false);
    expect(isRemoteSourceUrl("https://api.{$variable.tenant}.com/mcp")).toBe(false);
    expect(isRemoteSourceUrl("{$credential.host}/mcp")).toBe(false);
  });

  it("leaves an allowlist the author wrote", () => {
    const authored = {
      source: { kind: "remote", remote: { url: "https://a.test/mcp" } },
      auths: {
        own: { type: "api_key", authorized_uris: ["https://api.a.test/**"] },
        open: { type: "custom", allow_all_uris: true },
      },
    };
    expect(setSource(authored, remote("https://b.test/mcp")).auths).toEqual(authored.auths);
  });
});

describe("integration-editor auths", () => {
  it("writes an api_key auth with delivery + credentials.schema", () => {
    const m = setAuths({}, [emptyAuth("primary")]);
    const auth = (m.auths as any).primary;
    expect(auth.type).toBe("api_key");
    expect(auth.authorized_uris).toEqual([]);
    expect(auth.delivery.http).toMatchObject({
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "{$credential.api_key}",
    });
    expect(auth.credentials.schema.required).toEqual(["api_key"]);
    expect(auth.credentials.schema.properties.api_key).toEqual({ type: "string", writeOnly: true });
  });

  it("emits allow_all_uris instead of authorized_uris when set", () => {
    const a = { ...emptyAuth("primary"), allowAllUris: true };
    const m = setAuths({}, [a]);
    const auth = (m.auths as any).primary;
    expect(auth.allow_all_uris).toBe(true);
    expect(auth.authorized_uris).toBeUndefined();
  });

  it("round-trips an oauth2 auth with scope_catalog", () => {
    const a = {
      ...emptyAuth("primary"),
      type: "oauth2" as const,
      authorizationEndpoint: "https://x.test/authorize",
      tokenEndpoint: "https://x.test/token",
      requiredScopes: ["read"],
      scopeCatalog: [{ value: "read", label: "Read" }],
      credentialFields: [],
    };
    const m = setAuths({}, [a]);
    const auth = (m.auths as any).primary;
    expect(auth.authorization_endpoint).toBe("https://x.test/authorize");
    expect(auth.scope_catalog).toEqual([{ value: "read", label: "Read" }]);
    expect(auth.credentials).toBeUndefined();

    const back = getAuths(m)[0]!;
    expect(back.type).toBe("oauth2");
    expect(back.requiredScopes).toEqual(["read"]);
    expect(back.scopeCatalog[0]!.value).toBe("read");
  });

  it("drops auths with an empty key, and with none left leaves auths out (AFPS §7.2)", () => {
    const m = setAuths({ auths: { old: { type: "api_key" } } }, [{ ...emptyAuth(""), key: "" }]);
    expect("auths" in m).toBe(false);
  });

  it("preserves unread auth fields on edit (no data loss)", () => {
    const imported = {
      auths: {
        primary: {
          type: "oauth2",
          authorization_endpoint: "https://x.test/authorize",
          token_endpoint: "https://x.test/token",
          authorized_uris: ["https://x.test/**"],
          userinfo_endpoint: "https://x.test/userinfo",
          identity_claims: { email: "$.email" },
          token_endpoint_auth_method: "client_secret_post",
          scope_catalog: [{ value: "read", label: "Read", implies: [] }],
          required_scopes: ["read"],
          delivery: {
            http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
          },
          _meta: { "dev.appstrate/oauth": { scope_separator: " " } },
        },
      },
    };
    // Edit one field via the form round-trip.
    const auths = getAuths(imported);
    auths[0]!.tokenEndpoint = "https://x.test/token2";
    const out = setAuths(imported, auths);
    const a = (out.auths as any).primary;
    expect(a.token_endpoint).toBe("https://x.test/token2");
    // Unread fields survive.
    expect(a.userinfo_endpoint).toBe("https://x.test/userinfo");
    expect(a.identity_claims).toEqual({ email: "$.email" });
    expect(a.token_endpoint_auth_method).toBe("client_secret_post");
    expect(a._meta).toEqual({ "dev.appstrate/oauth": { scope_separator: " " } });
    // scope_catalog.implies preserved via value-merge.
    expect(a.scope_catalog[0].implies).toEqual([]);
  });

  it("preserves delivery.env when editing delivery.http", () => {
    const imported = {
      auths: {
        primary: {
          type: "api_key",
          authorized_uris: ["https://x.test/**"],
          credentials: {
            schema: {
              type: "object",
              required: ["api_key"],
              properties: { api_key: { type: "string", description: "key" } },
            },
          },
          delivery: {
            http: { in: "header", name: "Authorization", value: "{$credential.api_key}" },
            env: { MY_TOKEN: { value: "{$credential.api_key}" } },
          },
        },
      },
    };
    const auths = getAuths(imported);
    auths[0]!.deliveryName = "X-Api-Key";
    const out = setAuths(imported, auths);
    const a = (out.auths as any).primary;
    expect(a.delivery.http.name).toBe("X-Api-Key");
    expect(a.delivery.env).toEqual({ MY_TOKEN: { value: "{$credential.api_key}" } });
    // credential property description preserved.
    expect(a.credentials.schema.properties.api_key.description).toBe("key");
  });

  describe("credentials.schema", () => {
    // `properties` in the order the server returns them (jsonb), `required` in the author's.
    const schema = {
      type: "object",
      required: ["site_url", "api_key"],
      properties: {
        region: { type: "string", title: "Region", enum: ["eu", "us"] },
        api_key: { type: "string", writeOnly: true },
        site_url: { type: "string", format: "uri" },
      },
      additionalProperties: false,
      dependentRequired: { region: ["site_url"] },
      $defs: { host: { type: "string" } },
    };
    const imported = {
      auths: {
        primary: {
          type: "api_key",
          authorized_uris: ["https://x.test/**"],
          credentials: { schema },
        },
      },
    };
    const edit = (patch: Partial<AuthState>, manifest: Record<string, unknown> = imported) =>
      (setAuths(manifest, [{ ...getAuths(manifest)[0]!, ...patch }]).auths as any).primary
        .credentials.schema;

    it("survives an unrelated edit whole, the optional field and the order of `required` included", () => {
      expect(edit({ deliveryName: "X-Api-Key" })).toEqual(schema);
    });

    it("requires a field added in the editor, and only that one", () => {
      const next = edit({ credentialFields: ["region", "api_key", "site_url", "account"] });
      expect(next.required).toEqual(["site_url", "api_key", "account"]);
      expect(next.properties).toEqual({ ...schema.properties, account: { type: "string" } });
    });

    it("drops a removed field from both lists", () => {
      const next = edit({ credentialFields: ["region", "api_key"] });
      expect(next.required).toEqual(["api_key"]);
      expect(Object.keys(next.properties)).toEqual(["region", "api_key"]);
    });

    it("requires nothing of a schema that required nothing", () => {
      const { required: _none, ...optional } = schema;
      const manifest = {
        auths: { primary: { ...imported.auths.primary, credentials: { schema: optional } } },
      };
      expect(edit({ deliveryName: "X-Api-Key" }, manifest).required).toEqual([]);
    });
  });

  it("keeps the credentials and connect block of an oauth2 auth acquired by connect.login", () => {
    const credentials = {
      schema: {
        type: "object",
        required: ["refresh_token"],
        properties: { refresh_token: { type: "string", description: "token" } },
      },
    };
    const connect = {
      login: {
        request: {
          method: "POST",
          url: "https://x.test/token",
          content_type: "application/x-www-form-urlencoded",
          body: "grant_type=refresh_token&refresh_token={{refresh_token}}",
        },
      },
    };
    const imported = {
      auths: {
        primary: {
          type: "oauth2",
          token_endpoint: "https://x.test/token",
          authorized_uris: ["https://x.test/**"],
          credentials,
          connect,
        },
        code: {
          type: "oauth2",
          authorization_endpoint: "https://x.test/authorize",
          token_endpoint: "https://x.test/token",
          authorized_uris: ["https://x.test/**"],
          credentials,
        },
      },
    };
    const auths = getAuths(imported);
    auths[0]!.tokenEndpoint = "https://x.test/token2";
    const out = setAuths(imported, auths).auths as any;
    expect(out.primary.token_endpoint).toBe("https://x.test/token2");
    expect(out.primary.credentials).toEqual(credentials);
    expect(out.primary.connect).toEqual(connect);
    // An authorization-code oauth2 auth still carries no credentials.
    expect(out.code.credentials).toBeUndefined();
  });

  it("keeps an mtls auth mtls across an edit", () => {
    // A type the form does not know is read back as `api_key` and SAVED as one.
    const imported = {
      auths: {
        cert: {
          type: "mtls",
          authorized_uris: ["https://x.test/**"],
          delivery: { files: { "client.pem": { value: "{$credential.cert}" } } },
        },
      },
    };
    const auths = getAuths(imported);
    expect(auths[0]!.type).toBe("mtls");
    auths[0]!.authorizedUris = ["https://y.test/**"];
    const a = (setAuths(imported, auths).auths as any).cert;
    expect(a.type).toBe("mtls");
    expect(a.delivery).toEqual({ files: { "client.pem": { value: "{$credential.cert}" } } });
  });
});

describe("integration-editor auths, what the form does not show", () => {
  // ActiveCampaign's shape, plus the other keys the form leaves to the JSON editor.
  const primary = {
    type: "api_key",
    authorized_uris: ["{$credential.api_url}/**"],
    credentials: {
      schema: {
        type: "object",
        properties: {
          account_name: { type: "string", description: "Account subdomain" },
          api_url: { type: "string", format: "uri", title: "API URL" },
          api_key: { type: "string", writeOnly: true },
        },
        required: ["api_url", "api_key"],
      },
    },
    identity_claims: { account_id: "$.user.id" },
    delivery: {
      http: { in: "header", name: "Api-Token", value: "{$credential.api_key}" },
      env: { API_KEY: { value: "{$credential.api_key}" } },
    },
    _meta: { "dev.appstrate/auth": { required: true } },
  };
  const manifestOf = (auths: Record<string, unknown>) => ({
    auths,
    _meta: {
      "dev.appstrate/package": { author: "Appstrate" },
      "dev.appstrate/api": {
        auths: Object.fromEntries(
          Object.keys(auths).map((key) => [key, { upload_protocols: [`${key}-protocol`] }]),
        ),
      },
    },
  });
  const imported = manifestOf({ primary });

  /** As the section does: rows read once, then each edit written over the last manifest. */
  const edit = (
    manifest: Record<string, unknown>,
    idx: number,
    ...steps: ((a: AuthState) => AuthState)[]
  ) => {
    let rows = getAuths(manifest);
    return steps.reduce((written, step) => {
      rows = rows.map((a, i) => (i === idx ? step(a) : a));
      return setAuths(written, rows);
    }, manifest);
  };
  const type = (text: string) =>
    Array.from(text, (_, i) => (a: AuthState) => ({ ...a, key: text.slice(0, i + 1) }));

  it("follows a new key, typed one letter at a time from an empty field", () => {
    const connect = { login: { request: { method: "POST", url: "https://x.test/token" } } };
    const auth = { ...primary, type: "custom", connect };
    const next = edit(
      manifestOf({ primary: auth }),
      0,
      (a) => ({ ...a, key: "" }),
      ...type("main"),
    );
    expect(next.auths).toEqual({ main: auth });
    expect((next._meta as any)["dev.appstrate/api"].auths).toEqual({
      main: { upload_protocols: ["primary-protocol"] },
    });
  });

  it("stays with its own auth when the key typed passes through another's", () => {
    const other = { ...primary, identity_claims: { account_id: "$.other" } };
    const next = edit(manifestOf({ main: primary, other }), 1, ...type("main2"));
    expect(next).toMatchObject({
      auths: { main: primary, main2: other },
      _meta: {
        "dev.appstrate/api": {
          auths: {
            main: { upload_protocols: ["main-protocol"] },
            main2: { upload_protocols: ["other-protocol"] },
          },
        },
      },
    });
  });

  it("comes back whole from a switch to oauth2", () => {
    const oauth2 = edit(imported, 0, (a) => changeAuthType(a, "oauth2"));
    expect((oauth2.auths as any).primary.credentials).toBeUndefined();
    const back = edit(
      imported,
      0,
      (a) => changeAuthType(a, "oauth2"),
      (a) => changeAuthType(a, "api_key"),
    );
    expect(JSON.stringify(back)).toBe(JSON.stringify(imported));
  });

  it("is forgotten with a removed credential field: added again, it is a new, required one", () => {
    const fields = ["account_name", "api_url", "api_key"];
    const next = edit(
      imported,
      0,
      (a) => changeCredentialFields(a, fields.slice(1)),
      (a) => changeAuthType(a, "oauth2"),
      (a) => changeAuthType(a, "api_key"),
      (a) => changeCredentialFields(a, [...fields.slice(1), "account_name"]),
    );
    const { schema } = (next.auths as any).primary.credentials;
    expect(schema.required).toEqual(["api_url", "api_key", "account_name"]);
    expect(schema.properties).toEqual({
      ...primary.credentials.schema.properties,
      account_name: { type: "string" },
    });
  });
});

describe("integration-editor delivery placement", () => {
  const keyed = (http: Record<string, unknown>, type = "api_key") => ({
    auths: {
      primary: {
        type,
        credentials: {
          schema: {
            type: "object",
            properties: { api_key: { type: "string" } },
            required: ["api_key"],
          },
        },
        authorized_uris: ["https://x.test/**"],
        delivery: { http },
      },
    },
  });
  const query = {
    in: "query",
    name: "key",
    prefix: "v1.",
    value: "{$credential.api_key}",
    encoding: "base64",
    allow_server_override: true,
  };
  const httpOf = (manifest: Record<string, unknown>) =>
    (manifest.auths as any).primary.delivery?.http;

  for (const placement of ["query", "header", "cookie"]) {
    it(`writes back a manifest delivering in "${placement}" byte for byte`, () => {
      const manifest = keyed({ ...query, in: placement });
      expect(JSON.stringify(setAuths(manifest, getAuths(manifest)))).toBe(JSON.stringify(manifest));
    });
  }

  it("keeps the query parameter from api_key to custom", () => {
    const manifest = keyed(query);
    const next = setAuths(manifest, [changeAuthType(getAuths(manifest)[0]!, "custom")]);
    expect(httpOf(next)).toEqual(query);
  });

  for (const type of ["oauth2", "basic"] as const) {
    it(`returns to the header on a switch to ${type}, which allows no query parameter`, () => {
      const manifest = keyed({ ...query, value: "{$credential.token}" });
      const next = setAuths(manifest, [changeAuthType(getAuths(manifest)[0]!, type)]);
      expect(httpOf(next)).toMatchObject({
        in: "header",
        name: "Authorization",
        prefix: type === "oauth2" ? "Bearer " : "Basic ",
        value: "{$credential.token}",
        allow_server_override: true,
      });
    });
  }

  it("drops delivery.http on a switch to mtls", () => {
    const manifest = keyed(query);
    const next = setAuths(manifest, [changeAuthType(getAuths(manifest)[0]!, "mtls")]);
    expect(httpOf(next)).toBeUndefined();
  });

  it("swaps the starting name and prefix with the placement, and back", () => {
    const start = emptyAuth("primary");
    const inQuery = placeDelivery(start, "query");
    expect(httpOf(setAuths({}, [inQuery]))).toEqual({
      in: "query",
      name: "api_key",
      value: "{$credential.api_key}",
    });
    expect(placeDelivery(inQuery, "header")).toEqual(start);
    const oauth2 = getAuths(keyed({ in: "header", name: "Authorization" }, "oauth2"))[0]!;
    expect(placeDelivery(changeAuthType(oauth2, "api_key"), "query")).toMatchObject({
      deliveryName: "api_key",
      deliveryPrefix: "",
    });
  });

  it("shows the prefix the platform sends for a header that declares none, and writes none", () => {
    const http = { in: "header", name: "X-Token", value: "{$credential.access_token}" };
    const row = getAuths(keyed(http, "oauth2"))[0]!;
    expect(row.deliveryPrefix).toBe("Bearer ");
    expect(httpOf(setAuths({}, [{ ...row, deliveryPrefix: "" }]))).toEqual({ ...http, prefix: "" });
  });

  it("keeps a name and a prefix the author wrote when the placement changes", () => {
    const auth = getAuths(keyed({ ...query, in: "header", name: "X-Key" }))[0]!;
    expect(placeDelivery(auth, "query")).toEqual({ ...auth, deliveryPlacement: "query" });
    const named = { ...auth, deliveryName: "api_key", deliveryPrefix: "" };
    expect(placeDelivery(named, "header")).toEqual(named);
  });
});

describe("integration-editor delivery on a type switch", () => {
  const API_KEY = "{$credential.api_key}";
  const authOf = (
    http: Record<string, unknown> | undefined,
    { type = "api_key", fields = ["api_key"], ...rest }: Record<string, unknown> = {},
  ) => ({
    auths: {
      primary: {
        type,
        authorized_uris: ["https://x.test/**"],
        ...(type === "oauth2"
          ? {}
          : {
              credentials: {
                schema: {
                  type: "object",
                  required: fields,
                  properties: Object.fromEntries(
                    (fields as string[]).map((f) => [f, { type: "string", title: `The ${f}` }]),
                  ),
                },
              },
            }),
        delivery: http ? { http } : {},
        ...rest,
      },
    },
  });
  const rowOf = (manifest: Record<string, unknown>) => getAuths(manifest)[0]!;
  /** The auth written after each type in turn. */
  const switched = (manifest: Record<string, unknown>, ...types: AuthType[]) =>
    (setAuths(manifest, [types.reduce(changeAuthType, rowOf(manifest))]).auths as any).primary;

  const started = {
    oauth2: {
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "{$credential.access_token}",
    },
    api_key: { in: "header", name: "Authorization", prefix: "Bearer ", value: API_KEY },
    basic: {
      in: "header",
      name: "Authorization",
      prefix: "Basic ",
      value: "{$credential.username}:{$credential.password}",
      encoding: "base64",
    },
  };

  for (const from of ["api_key", "oauth2", "basic"] as const) {
    for (const to of ["api_key", "oauth2", "basic"] as const) {
      if (from === to) continue;
      it(`restarts a delivery left as it started, from ${from} to ${to}`, () => {
        const manifest = authOf(started[from], { type: from, fields: [] });
        expect(switched(manifest, to).delivery.http).toEqual(started[to]);
      });
    }
  }

  it("starts an API key as a new method does", () => {
    const { deliveryName: name, deliveryPrefix: prefix, deliveryValue: value } = emptyAuth("a");
    expect(started.api_key).toEqual({ in: "header", name, prefix, value });
    expect((defaultIntegrationManifest().auths as any).primary.delivery.http).toEqual(
      started.api_key,
    );
  });

  it("declares a new integration's API key a secret, as an added method does", () => {
    const { auths } = defaultIntegrationManifest() as any;
    expect(auths).toEqual(setAuths({}, [emptyAuth("primary")]).auths);
    expect(auths.primary.credentials.schema.properties).toEqual({
      api_key: { type: "string", writeOnly: true },
    });
  });

  it("restarts the delivery of an integration the editor has just created", () => {
    expect(switched(defaultIntegrationManifest(), "oauth2").delivery.http).toEqual(started.oauth2);
    expect(switched(defaultIntegrationManifest(), "custom", "basic").delivery.http).toEqual(
      started.basic,
    );
  });

  it("gives basic the fields its value names, the password a secret", () => {
    const { schema } = switched(defaultIntegrationManifest(), "basic").credentials;
    expect(schema).toEqual({
      type: "object",
      required: ["username", "password"],
      properties: { username: { type: "string" }, password: { type: "string", writeOnly: true } },
    });
    expect(switched(defaultIntegrationManifest(), "oauth2", "basic").credentials.schema).toEqual(
      schema,
    );
    expect(switched(authOf(started.oauth2, { type: "oauth2" }), "api_key").credentials).toEqual({
      schema: {
        type: "object",
        required: ["api_key"],
        properties: { api_key: { type: "string", writeOnly: true } },
      },
    });
  });

  it("drops only the field that nothing names any more", () => {
    const fields = ["host", "api_key", "note"];
    const plain = authOf(started.api_key, { fields });
    expect(Object.keys(switched(plain, "basic").credentials.schema.properties)).toEqual([
      "host",
      "note",
      "username",
      "password",
    ]);
    const inUri = authOf(started.api_key, {
      fields,
      authorized_uris: ["https://x.test/{$credential.api_key}/**"],
    });
    expect(Object.keys(switched(inUri, "basic").credentials.schema.properties)).toEqual([
      ...fields,
      "username",
      "password",
    ]);
  });

  // A header with no prefix is sent with its type's: having none has to be written.
  for (const prefix of ["v1 ", ""]) {
    it(`keeps the header the author named and its prefix "${prefix}", the value following`, () => {
      const http = { in: "header", name: "X-Token", ...(prefix ? { prefix } : {}), value: API_KEY };
      for (const type of ["oauth2", "basic"] as const) {
        const { value, encoding } = { encoding: undefined, ...started[type] };
        expect(switched(authOf(http), type).delivery.http).toEqual({
          in: "header",
          name: "X-Token",
          prefix,
          value,
          encoding,
        });
      }
    });
  }

  it("restarts the prefix with a default header, whatever its case and its scheme", () => {
    for (const http of [
      { in: "header", name: "X-API-Key", value: API_KEY },
      { ...started.api_key, prefix: "Token " },
    ]) {
      expect(switched(authOf(http), "oauth2").delivery.http).toEqual(started.oauth2);
      expect(switched(authOf(http), "basic").delivery.http).toEqual(started.basic);
    }
  });

  it("keeps a delivery that skips injection skipped", () => {
    const env = { KEY: { value: API_KEY } };
    expect(switched(authOf(undefined, { delivery: { env } }), "oauth2").delivery).toEqual({ env });
    const files = { "/cert": { value: "{$credential.client_cert}" } };
    const mtls = authOf(undefined, { type: "mtls", fields: ["client_cert"], delivery: { files } });
    expect(switched(mtls, "api_key").delivery).toEqual({ files });
  });

  it("keeps whole a delivery the author wrote, while the new type holds its fields", () => {
    const http = {
      in: "header",
      name: "Authorization",
      prefix: "Basic ",
      value: "{$credential.email}/token:{$credential.api_key}",
      encoding: "base64",
    };
    const fields = ["email", "api_key"];
    const manifest = authOf(http, { fields });
    for (const type of ["basic", "custom"] as const) {
      const row = changeAuthType(rowOf(manifest), type);
      expect(unstoredDeliveryFields(row)).toEqual([]);
      const written = (setAuths(manifest, [row]).auths as any).primary;
      expect(written).toEqual({ ...manifest.auths.primary, type });
      expect(switched(manifest, "mtls", type)).toEqual(written);
    }
    const key = { in: "header", name: "X-Api-Key", value: API_KEY };
    const custom = authOf(key, { type: "custom" });
    expect(switched(custom, "api_key").delivery.http).toEqual(key);
  });

  it("keeps a value the author wrote and names what the new type does not hold", () => {
    const value = "{$credential.email}/token:{$credential.api_key}";
    const manifest = authOf(
      { in: "header", name: "Authorization", prefix: "Basic ", value, encoding: "base64" },
      { fields: ["email", "api_key"] },
    );
    const row = changeAuthType(rowOf(manifest), "oauth2");
    expect(unstoredDeliveryFields(row)).toEqual(["email", "api_key"]);
    // Without the encoding, which the form does not show: the value typed next would be encoded.
    expect((setAuths(manifest, [row]).auths as any).primary.delivery.http).toEqual({
      ...started.oauth2,
      value,
    });
    const git = authOf(
      { ...started.basic, value: "x-access-token:{$credential.access_token}" },
      { type: "oauth2" },
    );
    expect(unstoredDeliveryFields(changeAuthType(rowOf(git), "api_key"))).toEqual(["access_token"]);
    expect(switched(git, "api_key").credentials.schema.required).toEqual(["api_key"]);
  });

  it("comes back whole from any type, with what each type was given", () => {
    const manifest = authOf(
      { in: "query", name: "key", value: API_KEY, encoding: "base64" },
      { fields: ["host", "api_key"] },
    );
    for (const type of AUTH_TYPES) {
      expect(JSON.stringify(switched(manifest, type, "api_key"))).toBe(
        JSON.stringify(manifest.auths.primary),
      );
    }

    const basic = changeAuthType(rowOf(manifest), "basic");
    const edited = changeCredentialFields({ ...basic, deliveryPrefix: "Token " }, [
      ...basic.credentialFields,
      "tenant",
    ]);
    const back = changeAuthType(changeAuthType(edited, "oauth2"), "api_key");
    expect(JSON.stringify((setAuths(manifest, [back]).auths as any).primary)).toBe(
      JSON.stringify(manifest.auths.primary),
    );
    const again = changeAuthType(
      { ...back, key: "main", authorizedUris: ["https://y.test/**"] },
      "basic",
    );
    expect(again).toMatchObject({
      key: "main",
      authorizedUris: ["https://y.test/**"],
      deliveryPrefix: "Token ",
      credentialFields: ["host", "username", "password", "tenant"],
    });
  });

  it("knows the fields a connection holds, and judges none that a connect flow acquires", () => {
    const token = "{$credential.token}";
    const http = { in: "header", name: "X-Token", value: token };
    const unstored = (rest: Record<string, unknown>) =>
      unstoredDeliveryFields(rowOf(authOf(http, rest)));
    expect(unstored({ fields: ["token"] })).toEqual([]);
    expect(unstored({ fields: ["api_key"] })).toEqual(["token"]);
    expect(unstored({ type: "oauth2" })).toEqual(["token"]);
    const custom = { type: "custom", fields: ["username"] };
    expect(unstored(custom)).toEqual(["token"]);
    expect(unstored({ ...custom, connect: { login: {} } })).toEqual([]);
  });
});

describe("integration-editor tools_policy", () => {
  it("round-trips a tool policy entry", () => {
    const m = setToolsPolicy({}, [
      {
        name: "list_issues",
        requiredScopes: { primary: ["read"], pat: [] },
      },
    ]);
    const tp = (m.tools_policy as any).list_issues;
    // Empty per-auth arrays are dropped; only non-empty kept.
    expect(tp.required_scopes).toEqual({ primary: ["read"] });

    const back = getToolsPolicy(m)[0]!;
    expect(back.name).toBe("list_issues");
    expect(back.requiredScopes).toEqual({ primary: ["read"] });
  });

  it("removes tools_policy entirely when the list is empty", () => {
    const m = setToolsPolicy({ tools_policy: { x: {} } }, []);
    expect(m.tools_policy).toBeUndefined();
  });
});
