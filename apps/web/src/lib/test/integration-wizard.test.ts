// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { defaultIntegrationManifest } from "../../components/agent-editor/utils.ts";
import {
  connectBlocker,
  credentialTargets,
  integrationCreationManifest,
  integrationWizardStep,
  isRemoteSource,
  reviewedManifest,
  withConnectionChoice,
  wizardReview,
  needsWizardFinish,
  docsChoice,
  wizardPublishBody,
  wizardPublishVersion,
  wizardAuthKind,
  wizardCreateBody,
  wizardResumePath,
  type DiscoveryResult,
  offersSignInWhenNeeded,
  offersWithoutAccount,
  toggleRequiredScope,
  withRequiredScopes,
  wizardScopeChoices,
  noToolCallable,
  wizardToolsOutcome,
  wizardToolsPhase,
  type WizardToolsFacts,
} from "../integration-wizard.ts";
import { findInvalidScopeTokens, integrationManifestSchema } from "@appstrate/core/integration";
import { findInvalidConnectionRequirement } from "@appstrate/core/integration";
import { manifestConnectionOptional } from "../integration-server-sync.ts";

const oauth = {
  type: "oauth2",
  token_endpoint_auth_method: "none",
  required_scopes: [],
  authorized_uris: ["https://mcp.acme.test/**"],
};
const proposal = {
  display_name: "Acme",
  name: "@org/acme",
  source: {
    kind: "remote",
    remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
  },
  auths: { oauth },
} as unknown as DiscoveryResult["manifest"];

describe("integrationCreationManifest", () => {
  const defaults = defaultIntegrationManifest("org", "me@acme.test");

  it("replaces the default API key auth with the proposal's and applies the edits", () => {
    const manifest = integrationCreationManifest(defaults, proposal, {
      display_name: " Acme MCP ",
      name: " @org/acme-mcp ",
    });
    expect(manifest.auths).toEqual({ oauth });
    expect(manifest.display_name).toBe("Acme MCP");
    expect(manifest.name).toBe("@org/acme-mcp");
    expect(manifest.source).toEqual(proposal.source);
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.author).toBe("me@acme.test");
    expect(manifest).not.toHaveProperty("icon");
  });

  it("drops the default API key auth for a proposal declaring none (AFPS §7.2)", () => {
    const { auths: _auths, ...open } = proposal;
    const manifest = integrationCreationManifest(defaults, open, open);
    expect(manifest).not.toHaveProperty("auths");
    expect(manifest.source).toEqual(proposal.source);
  });

  it("carries the icon, the proposal's or the re-encoded one", () => {
    const withIcon = { ...proposal, icon: "data:image/png;base64,AAA" };
    expect(integrationCreationManifest(defaults, withIcon, withIcon).icon).toBe(
      "data:image/png;base64,AAA",
    );
    expect(integrationCreationManifest(defaults, proposal, proposal, "data:x").icon).toBe("data:x");
  });

  it("is created by the wizard as a draft only, the manifest sent once", () => {
    const manifest = integrationCreationManifest(defaults, proposal, proposal);
    expect(wizardCreateBody(manifest, "guided")).toEqual({ manifest, publish: false });
    expect(wizardCreateBody(manifest, "guided").manifest.version).toBe("1.0.0");
  });

  it("is created the manual way as the creation dialog creates it, published by the gate", () => {
    const manifest = integrationCreationManifest(defaults, proposal, proposal);
    expect(wizardCreateBody(manifest, "manual")).toEqual({ manifest });
  });
});

const required = { "dev.appstrate/connection": { requirement: "required" } };
/** What discovery proposes for a server listing its tools anonymously: a required connection, as challenged. */
const anonymousDiscovery = {
  manifest: { ...proposal, auths: { oauth }, _meta: required },
  warnings: [{ code: "authentication_from_metadata", message: "x" }],
} as unknown as DiscoveryResult;

describe("an optional connection (sign in when needed)", () => {
  const defaults = defaultIntegrationManifest("org", "me@acme.test");

  it("is offered on `authentication_from_metadata` only, where core reads the checked manifest as optional", () => {
    expect(offersSignInWhenNeeded(anonymousDiscovery)).toBe(true);
    expect(offersSignInWhenNeeded({ ...anonymousDiscovery, warnings: [] })).toBe(false);
    const { auths: _auths, ...open } = anonymousDiscovery.manifest;
    expect(offersSignInWhenNeeded({ ...anonymousDiscovery, manifest: open })).toBe(false);
  });

  it("is unchecked by default: « Créer » sends the proposal as discovered", () => {
    const review = wizardReview(anonymousDiscovery);
    expect(review.signInWhenNeeded).toBe(false);
    const manifest = reviewedManifest(defaults, review);
    expect(manifest).toEqual(
      integrationCreationManifest(defaults, anonymousDiscovery.manifest, review.edits),
    );
    expect(manifest._meta).toEqual(required);
    expect(manifest.auths).toEqual({ oauth });
  });

  it("checked, declares the connection optional and leaves the auths as discovered", () => {
    const manifest = reviewedManifest(defaults, {
      ...wizardReview(anonymousDiscovery),
      signInWhenNeeded: true,
    });
    expect(wizardCreateBody(manifest, "guided")).toEqual({ manifest, publish: false });
    expect(manifest._meta).toEqual({ "dev.appstrate/connection": { requirement: "optional" } });
    expect(manifest.auths).toEqual({ oauth });
    expect(findInvalidConnectionRequirement(manifest)).toEqual([]);
    expect(manifestConnectionOptional(manifest)).toBe(true);
  });

  it("checked, keeps the other _meta keys and the auths", () => {
    const other = { ...oauth, _meta: { "dev.appstrate/oauth": { scope_separator: " " } } };
    const manifest = withConnectionChoice(
      { ...proposal, _meta: { "dev.appstrate/ui": { color: "blue" } }, auths: { other } },
      true,
    );
    expect(manifest._meta).toEqual({
      "dev.appstrate/ui": { color: "blue" },
      "dev.appstrate/connection": { requirement: "optional" },
    });
    expect((manifest.auths as Record<string, unknown>).other).toBe(other);
  });

  it("unchecked, leaves the manifest untouched", () => {
    const manifest = { ...anonymousDiscovery.manifest };
    expect(withConnectionChoice(manifest, false)).toBe(manifest);
  });
});

/** What discovery proposes for a server advertising three scopes: all of them required. */
const browsers = ["browsers:read", "browsers:operate", "browsers:manage"];
const scopedOauth = {
  ...oauth,
  delivery: {
    http: { in: "header", name: "Authorization", value: "Bearer {$credential.access_token}" },
  },
  required_scopes: browsers,
  scope_catalog: browsers.map((value) => ({ value, label: value })),
};
const scopedDiscovery = {
  ...anonymousDiscovery,
  manifest: { ...anonymousDiscovery.manifest, auths: { oauth: scopedOauth } },
} as unknown as DiscoveryResult;

const schemaIssues = (manifest: unknown) =>
  integrationManifestSchema.safeParse(manifest).error?.issues ?? [];

describe("the permissions requested (required_scopes)", () => {
  const defaults = defaultIntegrationManifest("org", "me@acme.test");
  const auth = (manifest: Record<string, unknown>) =>
    (manifest.auths as { oauth: typeof scopedOauth }).oauth;

  it("lists an oauth2 auth's catalog, ticked as discovered", () => {
    expect(wizardScopeChoices(scopedDiscovery.manifest)).toEqual([
      { authKey: "oauth", catalog: scopedOauth.scope_catalog, required: browsers },
    ]);
    expect(wizardReview(scopedDiscovery).requiredScopes).toEqual({ oauth: browsers });
    const manifest = reviewedManifest(defaults, wizardReview(scopedDiscovery));
    expect(auth(manifest).required_scopes).toEqual(browsers);
  });

  it("lists nothing for an auth without a catalog, an API key or no auth", () => {
    expect(wizardScopeChoices(proposal)).toEqual([]);
    expect(wizardReview(anonymousDiscovery).requiredScopes).toEqual({});
    const apiKey = { type: "api_key", scope_catalog: [{ value: "x" }] };
    expect(wizardScopeChoices({ auths: { key: apiKey } })).toEqual([]);
    expect(wizardScopeChoices({})).toEqual([]);
    const manifest = reviewedManifest(defaults, wizardReview(anonymousDiscovery));
    expect(manifest).toEqual(
      integrationCreationManifest(defaults, anonymousDiscovery.manifest, { ...proposal }),
    );
  });

  it("unticked, a scope leaves required_scopes and stays in scope_catalog", () => {
    const review = wizardReview(scopedDiscovery);
    const requiredScopes = toggleRequiredScope(
      toggleRequiredScope(review.requiredScopes, "oauth", "browsers:manage", false),
      "oauth",
      "browsers:operate",
      false,
    );
    expect(requiredScopes).toEqual({ oauth: ["browsers:read"] });
    const manifest = reviewedManifest(defaults, { ...review, requiredScopes });
    expect(wizardCreateBody(manifest, "guided").manifest.auths).toEqual({
      oauth: { ...scopedOauth, required_scopes: ["browsers:read"] },
    });
    expect(schemaIssues(manifest)).toEqual([]);
  });

  it("emits catalog order whatever the order ticked, without duplicates", () => {
    let requiredScopes = toggleRequiredScope({ oauth: [] }, "oauth", "browsers:manage", true);
    requiredScopes = toggleRequiredScope(requiredScopes, "oauth", "browsers:read", true);
    requiredScopes = toggleRequiredScope(requiredScopes, "oauth", "browsers:read", true);
    const manifest = withRequiredScopes({ auths: { oauth: scopedOauth } }, requiredScopes);
    expect(auth(manifest).required_scopes).toEqual(["browsers:read", "browsers:manage"]);
  });

  it("allows none: an empty required_scopes is a valid manifest, the catalog kept whole", () => {
    const review = wizardReview(scopedDiscovery);
    const manifest = reviewedManifest(defaults, { ...review, requiredScopes: { oauth: [] } });
    expect(auth(manifest).required_scopes).toEqual([]);
    expect(auth(manifest).scope_catalog).toEqual(scopedOauth.scope_catalog);
    expect(schemaIssues(manifest)).toEqual([]);
    expect(findInvalidScopeTokens(manifest)).toEqual([]);
    // CONTROL: the schema does judge required_scopes here (⊆ scope_catalog).
    const outside = structuredClone(manifest);
    (outside.auths as { oauth: { required_scopes: string[] } }).oauth.required_scopes = ["x"];
    expect(schemaIssues(outside).map((issue) => issue.path)).toEqual([
      ["auths", "oauth", "required_scopes"],
    ]);
  });

  it("combines with « Se connecter seulement si nécessaire »: both apply", () => {
    const manifest = reviewedManifest(defaults, {
      ...wizardReview(scopedDiscovery),
      signInWhenNeeded: true,
      requiredScopes: { oauth: ["browsers:read"] },
    });
    expect(manifest._meta).toEqual({ "dev.appstrate/connection": { requirement: "optional" } });
    expect(manifest.auths).toEqual({
      oauth: { ...scopedOauth, required_scopes: ["browsers:read"] },
    });
    expect(findInvalidConnectionRequirement(manifest)).toEqual([]);
    expect(schemaIssues(manifest)).toEqual([]);
  });
});

describe("credentialTargets", () => {
  it("reads an exact address and an origin's every address from `authorized_uris`", () => {
    expect(
      credentialTargets({
        authorized_uris: ["https://h.test/mcp?t=1", "https://h.test/**", 3],
      }),
    ).toEqual([
      { kind: "exact", url: "https://h.test/mcp?t=1" },
      { kind: "origin", origin: "https://h.test" },
    ]);
  });

  it("is empty for an auth bounding nothing", () => {
    expect(credentialTargets({})).toEqual([]);
  });
});

describe("integrationWizardStep — optional connection", () => {
  const draft = {
    remote: true,
    active: true,
    published: false,
    connection: "not_published" as const,
    connected: false,
    withoutAccount: false,
    tools: "settled" as const,
  };

  it("lets a never-published draft move on once the user continues without an account", () => {
    expect(integrationWizardStep(draft)).toBe("connect");
    expect(integrationWizardStep({ ...draft, withoutAccount: true })).toBe("publish");
  });

  it("is ready once published with no account: the wizard reopened does not ask to connect", () => {
    expect(
      integrationWizardStep({ ...draft, published: true, connection: "optional" as const }),
    ).toBe("ready");
  });

  it("offers « Continuer sans compte » before the first publish, as the manifest declares it", () => {
    const remote = {
      source: { kind: "remote", remote: { url: "https://mcp.example.test/mcp" } },
      auths: { oauth: { type: "oauth2" } },
    };
    const optional = {
      ...remote,
      _meta: { "dev.appstrate/connection": { requirement: "optional" } },
    };
    expect(offersWithoutAccount("not_published", optional)).toBe(true);
    expect(offersWithoutAccount("not_published", remote)).toBe(false);
    expect(offersWithoutAccount("none", optional)).toBe(false);
  });
});

describe("wizardAuthKind", () => {
  it("tells an automatic OAuth client from one an administrator registers", () => {
    expect(wizardAuthKind(oauth)).toBe("oauthAuto");
    expect(wizardAuthKind({ ...oauth, token_endpoint_auth_method: "client_secret_post" })).toBe(
      "oauthAdmin",
    );
    expect(wizardAuthKind({ type: "api_key" })).toBe("apiKey");
    expect(wizardAuthKind({ type: "basic" })).toBe("other");
  });
});

describe("integrationWizardStep", () => {
  it("reads the step from the package alone", () => {
    const facts = {
      remote: true,
      active: true,
      published: true,
      connection: "ready" as const,
      connected: true,
      withoutAccount: false,
      tools: "settled" as const,
    };
    expect(integrationWizardStep({ ...facts, remote: false })).toBe("notRemote");
    expect(integrationWizardStep({ ...facts, connection: "none" })).toBe("connect");
    expect(integrationWizardStep(facts)).toBe("ready");
    // Whatever the tools: nothing is decided before a version is published.
    expect(integrationWizardStep({ ...facts, published: false })).toBe("publish");
  });

  it("goes from connecting to the publication on a draft never published", () => {
    const draft = {
      remote: true,
      active: true,
      published: false,
      connection: "none" as const,
      connected: true,
      withoutAccount: false,
      tools: "settled" as const,
    };
    expect(integrationWizardStep(draft)).toBe("connect");
    expect(integrationWizardStep({ ...draft, connection: "ready" })).toBe("publish");
  });

  it("is not ready while no usable connection exists", () => {
    const facts = {
      remote: true,
      active: true,
      published: true,
      connection: "none" as const,
      connected: true,
      withoutAccount: false,
      tools: "settled" as const,
    };
    expect(integrationWizardStep(facts)).toBe("connect");
  });
});

describe("integrationWizardStep — never published", () => {
  const facts = {
    remote: true,
    active: true,
    published: false,
    connection: "not_published" as const,
    connected: false,
    withoutAccount: false,
    tools: "settled" as const,
  };

  it("reads whether an account exists, since the verdict hides it", () => {
    expect(integrationWizardStep(facts)).toBe("connect");
    expect(integrationWizardStep({ ...facts, connected: true })).toBe("publish");
  });

  it("offers to connect, with no blocker", () => {
    expect(connectBlocker({ status: "not_published", imposed: false })).toEqual({
      blocker: "none",
      offerConnect: true,
    });
  });
});

describe("integrationWizardStep — governed connection", () => {
  const facts = {
    remote: true,
    active: true,
    published: true,
    connection: "ready" as const,
    connected: true,
    withoutAccount: false,
    tools: "settled" as const,
  };

  it("proceeds on the proxy's verdict alone: ready, or a choice left to each call", () => {
    expect(integrationWizardStep(facts)).toBe("ready");
    expect(integrationWizardStep({ ...facts, connection: "must_choose" })).toBe("ready");
  });

  it("skips the connect step of an integration declaring no auths (AFPS §7.2)", () => {
    expect(integrationWizardStep({ ...facts, connection: "not_required" })).toBe("ready");
  });

  it("stays at the connect step on every verdict a call would be refused with", () => {
    for (const connection of [
      "none",
      "needs_reconnection",
      "not_permitted",
      "default_unavailable",
      "unusable",
      "proxy_closed",
    ] as const) {
      expect(integrationWizardStep({ ...facts, connection })).toBe("connect");
    }
  });
});

describe("integrationWizardStep — the tools", () => {
  const facts = {
    remote: true,
    active: true,
    published: true,
    connection: "ready" as const,
    connected: true,
    withoutAccount: false,
  };

  it("holds the published integration at the tools while something is asked of the reader", () => {
    for (const tools of ["reading", "unread", "unavailable", "waiting", "refused"] as const) {
      expect(integrationWizardStep({ ...facts, tools })).toBe("tools");
      expect(integrationWizardStep({ ...facts, tools, published: false })).toBe("publish");
    }
  });

  it("needs a connection to read the server, none to decide on what it listed", () => {
    const without = { ...facts, connection: "none" as const, connected: false };
    for (const tools of ["reading", "waiting", "refused", "unavailable"] as const) {
      expect(integrationWizardStep({ ...without, tools })).toBe("tools");
      expect(integrationWizardStep({ ...without, tools, published: false })).toBe("connect");
    }
    // Not known yet: no connection is asked for before it is.
    expect(integrationWizardStep({ ...without, tools: "loading" })).toBe("loading");
    expect(integrationWizardStep({ ...without, tools: "unread" })).toBe("connect");
    expect(integrationWizardStep({ ...without, tools: "settled" })).toBe("connect");
  });

  it("is not ready while it does not know yet", () => {
    expect(integrationWizardStep({ ...facts, tools: "loading" })).toBe("loading");
  });
});

describe("wizardToolsPhase", () => {
  const waiting: WizardToolsFacts = {
    decides: true,
    governed: true,
    settling: false,
    read: "idle",
    listed: true,
    policy: { rule: "review", waiting: 2 },
    refused: false,
    later: false,
  };
  const phase = (over: Partial<WizardToolsFacts> = {}) => wizardToolsPhase({ ...waiting, ...over });
  const nothing = { rule: "review", waiting: 0 } as const;

  it("asks while tools wait, a reload included", () => {
    expect(phase()).toBe("waiting");
  });

  it("asks nothing of a reader who does not decide, of an open or unlistable catalog, nor later", () => {
    const policy = "loading" as const;
    expect(phase({ decides: false, policy })).toBe("settled");
    expect(phase({ governed: false, policy })).toBe("settled");
    expect(phase({ later: true })).toBe("settled");
    expect(phase({ later: true, read: "pending" })).toBe("settled");
  });

  it("is settled once every tool is decided", () => {
    expect(phase({ policy: nothing })).toBe("settled");
  });

  it("knows nothing before the policy, or before the detail of a version just published", () => {
    expect(phase({ policy: "loading" })).toBe("loading");
    expect(phase({ settling: true })).toBe("loading");
    expect(phase({ settling: true, decides: false })).toBe("loading");
  });

  it("reads until the tools are there, whatever is loading behind", () => {
    expect(phase({ read: "pending", policy: "loading", settling: true })).toBe("reading");
    expect(phase({ read: "pending", policy: nothing, listed: false })).toBe("reading");
    // The read failed first: the step keeps its place until the policy says what is left.
    expect(phase({ read: "failed", policy: "loading" })).toBe("reading");
  });

  it("offers to read a server never listed, unless its tools are allowed as they come", () => {
    expect(phase({ listed: false, policy: nothing })).toBe("unread");
    expect(phase({ listed: false, policy: nothing, read: "failed" })).toBe("unread");
    expect(phase({ listed: false, policy: { rule: "auto", waiting: 0 } })).toBe("settled");
    // Another space's listing already brought tools to decide on.
    expect(phase({ listed: false })).toBe("waiting");
  });

  it("says a policy that cannot be loaded", () => {
    expect(phase({ policy: "failed" })).toBe("unavailable");
  });

  it("keeps the step on the refusals of the last decision", () => {
    expect(phase({ refused: true, policy: nothing })).toBe("refused");
    expect(phase({ refused: true })).toBe("waiting");
    expect(phase({ refused: true, policy: nothing, later: true })).toBe("settled");
  });
});

describe("wizardToolsOutcome", () => {
  const policy = (...statuses: ("available" | "missing" | "pending" | "blocked")[]) => ({
    tools: statuses.map((organization_status, index) => ({
      name: `t${index}`,
      // The space's verdict is not the organization's: never the one counted.
      status: "missing" as const,
      organization_status,
      unblocked_status: "missing" as const,
      admitted_by_auto: false,
      origin: "listed" as const,
      modified: false,
      approval: null,
      block: null,
    })),
  });
  const outcome = (over: Partial<Parameters<typeof wizardToolsOutcome>[0]> = {}) =>
    wizardToolsOutcome({ policy: policy(), open: false, listed: true, read: "idle", ...over });

  it("counts the organization's decisions, a tool no longer listed left out", () => {
    const counted = outcome({
      policy: policy("available", "available", "blocked", "pending", "missing"),
    });
    expect(counted).toEqual({ kind: "decided", available: 2, blocked: 1, waiting: 1 });
    expect(noToolCallable(counted)).toBe(false);
    expect(noToolCallable(outcome({ policy: policy("blocked", "pending") }))).toBe(true);
  });

  it("tells a server never read from one listing nothing: neither has a tool to call", () => {
    expect(outcome({ listed: false })).toEqual({ kind: "unread" });
    expect(outcome()).toEqual({ kind: "none" });
    expect(noToolCallable(outcome({ listed: false }))).toBe(true);
    expect(noToolCallable(outcome())).toBe(true);
  });

  it("tells a server being read, and one that could not be, from one never read", () => {
    for (const [read, kind] of [
      ["pending", "reading"],
      ["failed", "readFailed"],
    ] as const) {
      const unlisted = outcome({ listed: false, read });
      expect(unlisted).toEqual({ kind });
      expect(noToolCallable(unlisted)).toBe(true);
      // A stored listing answers, whatever became of the last read.
      expect(outcome({ read })).toEqual({ kind: "none" });
      expect(outcome({ policy: undefined, listed: false, read })).toEqual({ kind: "unknown" });
    }
  });

  it("claims nothing it does not know, and never that an agent has nothing to call", () => {
    for (const unknown of [
      outcome({ policy: undefined, listed: false }),
      outcome({ listed: null }),
    ]) {
      expect(unknown).toEqual({ kind: "unknown" });
      expect(noToolCallable(unknown)).toBe(false);
    }
    const open = outcome({ open: true, policy: undefined, listed: false });
    expect(open).toEqual({ kind: "open" });
    expect(noToolCallable(open)).toBe(false);
  });
});

describe("connectBlocker", () => {
  it("offers a personal connection only where one can change the verdict", () => {
    expect(connectBlocker({ status: "none", imposed: false })).toEqual({
      blocker: "none",
      offerConnect: true,
    });
    expect(connectBlocker({ status: "needs_reconnection", imposed: false })).toEqual({
      blocker: "reconnect",
      offerConnect: true,
    });
    expect(connectBlocker({ status: "needs_reconnection", imposed: true })).toEqual({
      blocker: "reconnectImposed",
      offerConnect: false,
    });
    expect(connectBlocker({ status: "not_permitted", imposed: true })).toEqual({
      blocker: "notPermittedImposed",
      offerConnect: false,
    });
    // Not imposed: the caller holds no proxy permission at all.
    expect(connectBlocker({ status: "not_permitted", imposed: false })).toEqual({
      blocker: "notPermitted",
      offerConnect: false,
    });
    expect(connectBlocker({ status: "default_unavailable", imposed: false })).toEqual({
      blocker: "defaultUnavailable",
      offerConnect: false,
    });
    expect(connectBlocker({ status: "unusable", imposed: false })).toEqual({
      blocker: "unusable",
      offerConnect: true,
    });
    expect(connectBlocker({ status: "unusable", imposed: true })).toEqual({
      blocker: "unusableImposed",
      offerConnect: false,
    });
  });

  it("offers no connection in a space that closes the credential proxy, imposed or not", () => {
    for (const imposed of [false, true]) {
      expect(connectBlocker({ status: "proxy_closed", imposed })).toEqual({
        blocker: "proxyClosed",
        offerConnect: false,
      });
    }
  });
});

describe("integrationWizardStep — activation", () => {
  it("is never ready, nor at a later step, while switched off in this space", () => {
    const ready = {
      remote: true,
      active: false,
      published: true,
      connection: "ready" as const,
      connected: true,
      withoutAccount: false,
      tools: "settled" as const,
    };
    expect(integrationWizardStep(ready)).toBe("inactive");
    expect(integrationWizardStep({ ...ready, connection: "none" })).toBe("inactive");
    expect(integrationWizardStep({ ...ready, remote: false })).toBe("notRemote");
    expect(integrationWizardStep({ ...ready, active: true })).toBe("ready");
  });
});

describe("isRemoteSource", () => {
  it("handles only a remote MCP source", () => {
    expect(isRemoteSource({ source: proposal.source })).toBe(true);
    expect(
      isRemoteSource({
        source: {
          kind: "local",
          server: { type: "node", entry_point: "server/index.js", mcp_config: { command: "node" } },
        },
      }),
    ).toBe(false);
    expect(isRemoteSource({ source: { kind: "none" } })).toBe(false);
  });
});

describe("wizardPublishVersion", () => {
  it("publishes the draft's own version, when it is one", () => {
    expect(wizardPublishVersion("1.0.0")).toBe("1.0.0");
    expect(wizardPublishVersion("next")).toBeNull();
    expect(wizardPublishVersion(3)).toBeNull();
  });
});

describe("wizardPublishBody", () => {
  const draft = { name: "@org/acme", version: "1.0.0", tools_policy: { kept: {} } };

  it("declares nothing: no tool, no default selection, no wildcard", () => {
    const { manifest } = wizardPublishBody(draft, { version: "1.0.0" });
    expect(manifest).toEqual(draft);
    expect(manifest).not.toHaveProperty("allow_undeclared_tools");
    expect(manifest).not.toHaveProperty("default_tools");
  });

  it("writes no file unless the server's instructions are kept", () => {
    expect(wizardPublishBody(draft, { version: "1.1.0" })).not.toHaveProperty("operations");
    const body = wizardPublishBody(draft, {
      version: "1.0.0",
      instructions: "# Acme",
    });
    expect(body.operations).toEqual([{ op: "write", path: "INTEGRATION.md", text: "# Acme" }]);
    expect(wizardPublishBody(draft, { version: "1.0.0", removeDocs: true }).operations).toEqual([
      { op: "delete", path: "INTEGRATION.md" },
    ]);
  });

  it("fills only the identity the draft left empty, and never tools", () => {
    const { manifest } = wizardPublishBody(
      { ...draft, display_name: "Mine", description: "" },
      {
        version: "1.0.0",
        proposed: { display_name: "Server", description: "From server", tools_policy: { x: {} } },
      },
    );
    expect(manifest.display_name).toBe("Mine");
    expect(manifest.description).toBe("From server");
    expect(manifest.tools_policy).toEqual({ kept: {} });
  });
});

describe("docsChoice", () => {
  it("writes the instructions while included", () => {
    expect(docsChoice({ include: true, instructions: "# Doc", written: false })).toEqual({
      instructions: "# Doc",
      removeDocs: false,
      written: true,
    });
  });

  it("deletes the file only when this session wrote it and the user declined it since", () => {
    expect(docsChoice({ include: false, instructions: "# Doc", written: true })).toEqual({
      instructions: null,
      removeDocs: true,
      written: false,
    });
    expect(docsChoice({ include: false, instructions: "# Doc", written: false })).toEqual({
      instructions: null,
      removeDocs: false,
      written: false,
    });
  });

  it("touches nothing when the server sent no instructions", () => {
    expect(docsChoice({ include: true, instructions: null, written: false })).toEqual({
      instructions: null,
      removeDocs: false,
      written: false,
    });
  });
});

describe("needsWizardFinish", () => {
  const remote = { source: { kind: "remote", remote: { url: "https://mcp.acme.test/mcp" } } };
  const facts = { manifest: remote, published: false, homeWritable: true, canOpenWizard: true };

  it("offers to finish a writable remote integration still unpublished", () => {
    expect(needsWizardFinish(facts)).toBe(true);
  });

  it("stays quiet once a version is published, whatever tools it declares", () => {
    expect(needsWizardFinish({ ...facts, published: true })).toBe(false);
  });

  it("stays quiet for a local source or a read-only caller", () => {
    const local = {
      source: {
        kind: "local",
        server: { type: "node", entry_point: "server/index.js", mcp_config: { command: "node" } },
      },
    };
    expect(needsWizardFinish({ ...facts, manifest: local })).toBe(false);
    expect(needsWizardFinish({ ...facts, homeWritable: false })).toBe(false);
  });

  it("offers nothing to a writer of the home who cannot open the wizard in this space", () => {
    // Home A writable, viewed from space B where the caller only reads integrations.
    expect(needsWizardFinish({ ...facts, homeWritable: true, canOpenWizard: false })).toBe(false);
  });
});

describe("wizardResumePath", () => {
  it("encodes the package id", () => {
    expect(wizardResumePath("/o/acme/s/spc_a/integrations/new/mcp", "@org/acme")).toBe(
      "/o/acme/s/spc_a/integrations/new/mcp?package=%40org%2Facme",
    );
  });
});
