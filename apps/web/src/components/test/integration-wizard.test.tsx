// SPDX-License-Identifier: Apache-2.0

/**
 * The guided addition from an MCP server URL: the creation hand-off offers it first for an
 * integration only, the review lists what this space already reaches at that address, and the
 * tools step is one choice (review each tool, or trust the server) and the version it publishes.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { DiscoveryResult } from "../../lib/integration-wizard.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
});

const { CreationHandoffChoices } = await import("../creation-handoff-modal.tsx");
const { ReviewStep } = await import("../integration-wizard/review-step.tsx");
const { ToolsChoice, ToolsStep } = await import("../integration-wizard/tools-step.tsx");
const { render: renderAt } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;
const agentsFr = (await import("../../locales/fr/agents.json")).default;
const commonFr = (await import("../../locales/fr/common.json")).default;

/** The wizard is the Studio's, in a space: its steps build that space's addresses. */
const WIZARD_ADDRESS = "/o/acme/s/spc_a/integrations/new/mcp";
const render = (node: ReactElement, options: Parameters<typeof renderAt>[1] = {}) =>
  renderAt(node, { initialEntries: [WIZARD_ADDRESS], ...options });

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const noop = () => {};

describe("the creation hand-off", () => {
  it("offers the MCP URL first for an integration, then the same manual way as every type", () => {
    const html = render(
      <CreationHandoffChoices
        resource="integration"
        onFromUrl={noop}
        onManual={noop}
        onChat={noop}
        onImport={noop}
      />,
    );
    const url = html.indexOf(settingsFr["creation.fromUrl.title"]);
    const manual = html.indexOf(settingsFr["creation.manual.title"]);
    expect(url).toBeGreaterThanOrEqual(0);
    expect(manual).toBeGreaterThan(url);
    expect(html).toContain(settingsFr["creation.manual.description"]);
    expect(html).toContain(settingsFr["creation.chat.title"]);
    expect(html).toContain(settingsFr["creation.import.title"]);
  });

  it("keeps a skill's choices as they were", () => {
    const html = render(
      <CreationHandoffChoices resource="skill" onManual={noop} onChat={noop} onImport={noop} />,
    );
    expect(html).not.toContain(settingsFr["creation.fromUrl.title"]);
    expect(html).toContain(settingsFr["creation.manual.title"]);
  });
});

const discovery = {
  manifest: {
    display_name: "Acme",
    name: "@org/acme",
    source: {
      kind: "remote",
      remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
    },
    auths: { oauth: { type: "oauth2", token_endpoint_auth_method: "none" } },
  },
  icon_source: null,
  provenance: { "/display_name": "detected", "/name": "guessed", "/auths/oauth": "detected" },
  warnings: [],
  existing: [{ integration_package_id: "@org/acme-old", display_name: "Acme (ancienne)" }],
} as unknown as DiscoveryResult;

describe("the review", () => {
  const review = () =>
    render(
      <ReviewStep
        result={discovery}
        edits={{ display_name: "Acme", name: "@org/acme" }}
        onEditsChange={noop}
        signInWhenNeeded
        onSignInWhenNeededChange={noop}
        requiredScopes={{}}
        onRequiredScopesChange={noop}
        icon={undefined}
        onCreate={noop}
        creating={null}
        createError={null}
        onManual={noop}
      />,
      { initialEntries: [WIZARD_ADDRESS] },
    );

  it("lists the integration already at this address, with a link, and still offers to create", () => {
    const html = review();
    expect(html).toContain(agentsFr["integrationWizard.review.existing.title"]);
    expect(html).toContain('href="/o/acme/s/spc_a/integrations/@org/acme-old"');
    expect(html).toContain("Acme (ancienne)");
    expect(html).toContain(agentsFr["integrationWizard.review.create"]);
  });

  it("says how an account connects and what creating does, without the transport", () => {
    const html = review();
    expect(html).toContain(agentsFr["integrationWizard.review.auth.oauthAuto"]);
    expect(html).toContain(agentsFr["integrationWizard.review.effect"]);
    expect(html).toContain(agentsFr["integrationWizard.review.detected"]);
    expect(html).toContain(agentsFr["integrationWizard.review.guessed"]);
    expect(html).not.toContain("streamable-http");
  });

  it("creates without publishing, and says so", () => {
    const html = review();
    expect(html).toContain(">Créer</button>");
    expect(html).not.toContain("publier</button>");
    expect(agentsFr["integrationWizard.review.effect"]).toContain("Rien n’est publié");
  });

  it("stops marking a name or identifier the user changed as detected or suggested", () => {
    const html = render(
      <ReviewStep
        result={discovery}
        edits={{ display_name: "Mon Acme", name: "@org/mon-acme" }}
        onEditsChange={noop}
        signInWhenNeeded
        onSignInWhenNeededChange={noop}
        requiredScopes={{}}
        onRequiredScopesChange={noop}
        icon={undefined}
        onCreate={noop}
        creating={null}
        createError={null}
        onManual={noop}
      />,
    );
    expect(html).not.toContain(agentsFr["integrationWizard.review.guessed"]);
    // The auth line keeps its own badge.
    expect(html).toContain(agentsFr["integrationWizard.review.detected"]);
  });

  it("offers « Se connecter seulement si nécessaire » only for a server listing its tools without a credential", () => {
    const BOX = agentsFr["integrationWizard.review.signInWhenNeeded"];
    const fromMetadata = [{ code: "authentication_from_metadata", message: "x" }];
    const reviewOf = (result: DiscoveryResult) =>
      render(
        <ReviewStep
          result={result}
          edits={{ display_name: "Acme", name: "@org/acme" }}
          onEditsChange={noop}
          signInWhenNeeded={false}
          onSignInWhenNeededChange={noop}
          requiredScopes={{}}
          onRequiredScopesChange={noop}
          icon={undefined}
          onCreate={noop}
          creating={null}
          createError={null}
          onManual={noop}
        />,
      );
    const anonymous = { ...discovery, warnings: fromMetadata } as unknown as DiscoveryResult;
    const html = reviewOf(anonymous);
    expect(html).toContain(BOX);
    expect(html).toContain(agentsFr["integrationWizard.review.signInWhenNeededHelp"]);
    // A challenged server carries no such warning.
    expect(review()).not.toContain(BOX);
    // Nothing to make optional: no auth, the connection cannot be.
    const { auths: _auths, ...open } = discovery.manifest;
    expect(reviewOf({ ...anonymous, manifest: open })).not.toContain(BOX);
  });

  it("says a server answering without authentication needs no connection, and how its address is kept", () => {
    const { auths: _auths, ...manifest } = discovery.manifest;
    const html = render(
      <ReviewStep
        result={{ ...discovery, manifest }}
        edits={{ display_name: "Acme", name: "@org/acme" }}
        onEditsChange={noop}
        signInWhenNeeded
        onSignInWhenNeededChange={noop}
        requiredScopes={{}}
        onRequiredScopesChange={noop}
        icon={undefined}
        onCreate={noop}
        creating={null}
        createError={null}
        onManual={noop}
      />,
    );
    expect(html).toContain(agentsFr["integrationWizard.review.auth.none"]);
    expect(html).toContain('data-testid="integration-wizard-url-shared"');
    expect(html).toContain("https://mcp.acme.test/mcp");
  });

  it("shows no address notice for a server asking for authentication", () => {
    expect(review()).not.toContain('data-testid="integration-wizard-url-shared"');
  });

  describe("the permissions requested", () => {
    const catalog = [
      { value: "browsers:read", label: "Lire les navigateurs", description: "Lister et observer" },
      { value: "browsers:operate", label: "Piloter un navigateur" },
      { value: "browsers:manage" },
    ];
    const scoped = {
      ...discovery,
      manifest: {
        ...discovery.manifest,
        auths: { oauth: { ...discovery.manifest.auths!.oauth, scope_catalog: catalog } },
      },
    } as unknown as DiscoveryResult;
    const reviewWith = (result: DiscoveryResult, requiredScopes: Record<string, string[]>) =>
      render(
        <ReviewStep
          result={result}
          edits={{ display_name: "Acme", name: "@org/acme" }}
          onEditsChange={noop}
          signInWhenNeeded={false}
          onSignInWhenNeededChange={noop}
          requiredScopes={requiredScopes}
          onRequiredScopesChange={noop}
          icon={undefined}
          onCreate={noop}
          creating={null}
          createError={null}
          onManual={noop}
        />,
      );
    const box = (html: string, value: string) =>
      new RegExp(`<button[^>]*id="integration-wizard-scope-oauth-${value}"[^>]*>`).exec(
        html,
      )?.[0] ?? "";

    it("lists the catalog under the auth line, each box ticked when required", () => {
      const html = reviewWith(scoped, { oauth: ["browsers:read"] });
      expect(html).toContain('data-testid="integration-wizard-scopes-oauth"');
      expect(html).toContain(settingsFr["integration.auth.scopeChoice.groupRequested"]);
      expect(html).toContain(agentsFr["integrationWizard.review.scopes.help"]);
      expect(html.indexOf(agentsFr["integrationWizard.review.auth.oauthAuto"])).toBeLessThan(
        html.indexOf('data-testid="integration-wizard-scopes-oauth"'),
      );
      expect(html).toContain("Lire les navigateurs");
      expect(html).toContain("Lister et observer");
      // A catalog entry without a label shows its value.
      expect(html).toContain(">browsers:manage</span>");
      expect(box(html, "browsers:read")).toContain('aria-checked="true"');
      expect(box(html, "browsers:read")).not.toMatch(/ (data-)?disabled=/);
      expect(box(html, "browsers:operate")).toContain('aria-checked="false"');
      expect(box(html, "browsers:manage")).toContain('aria-checked="false"');
      expect(html).not.toContain('data-testid="integration-wizard-scopes-oauth-none"');
    });

    it("says where the credential goes: the endpoint alone, or every address as a warning", () => {
      const bounded = (uri: string) =>
        ({
          ...discovery,
          manifest: {
            ...discovery.manifest,
            auths: { oauth: { ...discovery.manifest.auths!.oauth, authorized_uris: [uri] } },
          },
        }) as unknown as DiscoveryResult;
      const reach = (html: string) =>
        /<(\w+)[^>]*data-testid="integration-wizard-credential-oauth"[^>]*>/.exec(html)?.[0] ?? "";
      const exact = reviewWith(bounded("https://mcp.acme.test/mcp"), {});
      expect(exact).toContain(
        agentsFr["integrationWizard.review.credential.exact"].replace(
          "{{url}}",
          "https://mcp.acme.test/mcp",
        ),
      );
      expect(reach(exact)).toStartWith("<p");
      const origin = reviewWith(bounded("https://mcp.acme.test/**"), {});
      expect(origin).toContain(
        agentsFr["integrationWizard.review.credential.origin"].replace(
          "{{origin}}",
          "https://mcp.acme.test",
        ),
      );
      expect(reach(origin)).toContain('role="alert"');
    });

    it("says what a connection requests when none is ticked", () => {
      const html = reviewWith(scoped, { oauth: [] });
      expect(html).toContain('data-testid="integration-wizard-scopes-oauth-none"');
      expect(html).toContain(agentsFr["integrationWizard.review.scopes.none"]);
    });

    it("freezes the boxes while creating", () => {
      const html = render(
        <ReviewStep
          result={scoped}
          edits={{ display_name: "Acme", name: "@org/acme" }}
          onEditsChange={noop}
          signInWhenNeeded={false}
          onSignInWhenNeededChange={noop}
          requiredScopes={{ oauth: ["browsers:read"] }}
          onRequiredScopesChange={noop}
          icon={undefined}
          onCreate={noop}
          creating="guided"
          createError={null}
          onManual={noop}
        />,
      );
      expect(box(html, "browsers:read")).toMatch(/ (data-)?disabled=/);
    });

    it("lists nothing for an auth without a catalog, or without an auth", () => {
      expect(review()).not.toContain("integration-wizard-scopes-");
      const { auths: _auths, ...manifest } = discovery.manifest;
      expect(reviewWith({ ...discovery, manifest }, {})).not.toContain(
        "integration-wizard-scopes-",
      );
    });
  });
});

/** The choice's radio, which Radix draws as a `button`. */
const radio = (html: string, mode: "review" | "trust") =>
  new RegExp(`<button[^>]*id="integration-wizard-mode-${mode}"[^>]*>`).exec(html)?.[0] ?? "";
const checked = (html: string, mode: "review" | "trust") =>
  radio(html, mode).includes('aria-checked="true"');

describe("the tools step", () => {
  const choice = (
    trustAll: boolean,
    over: { otherDraftChanges?: boolean; pending?: boolean; draftMoved?: boolean } = {},
  ) =>
    render(
      <ToolsChoice
        trustAll={trustAll}
        onTrustAllChange={noop}
        proposal={null}
        includeDocs
        onIncludeDocsChange={noop}
        otherDraftChanges={over.otherDraftChanges ?? false}
        detailPath="/o/acme/s/spc_a/integrations/@org/acme"
        version="1.1.0"
        onSubmit={noop}
        pending={over.pending ?? false}
        saveError={null}
        publishError={null}
        draftMoved={over.draftMoved ?? false}
      />,
    );
  it("offers the review in each space, by default, and trusting the whole server", () => {
    const html = choice(false);
    expect(html).toContain(agentsFr["integrationWizard.tools.mode.review.label"]);
    expect(html).toContain(agentsFr["integrationWizard.tools.mode.trust.label"]);
    expect(checked(html, "review")).toBe(true);
    expect(checked(html, "trust")).toBe(false);
    expect(checked(choice(true), "trust")).toBe(true);
  });

  it("declares no tool to pick and names the version it publishes", () => {
    const html = choice(false);
    expect(html).not.toContain("integration-wizard-tool-");
    expect(html).toContain("Publier la version 1.1.0");
  });

  it("warns that the draft's other unpublished changes ship with it", () => {
    expect(choice(false)).not.toContain("integration-wizard-draft-changes");
    const html = choice(false, { otherDraftChanges: true });
    expect(html).toContain("integration-wizard-draft-changes");
    expect(html).toContain('href="/o/acme/s/spc_a/integrations/@org/acme"');
  });

  it("says the draft moved after a publish refused with 412, and offers the full submit again", () => {
    expect(choice(false)).not.toContain("integration-wizard-draft-moved");
    const html = choice(false, { draftMoved: true });
    expect(html).toContain("integration-wizard-draft-moved");
    expect(html).toContain("Publier la version 1.1.0");
  });

  it("offers the server's instructions as INTEGRATION.md, with the truncation warning", () => {
    const html = render(
      <ToolsChoice
        trustAll={false}
        onTrustAllChange={noop}
        proposal={{
          instructions: "# Acme\nCall search first.",
          warnings: [{ code: "instructions_truncated", message: "cut" }],
        }}
        includeDocs
        onIncludeDocsChange={noop}
        version="1.1.0"
        onSubmit={noop}
        pending={false}
        saveError={null}
        publishError={null}
        otherDraftChanges={false}
        detailPath="/o/acme/s/spc_a/integrations/@org/acme"
      />,
    );
    expect(html).toContain(agentsFr["integrationWizard.tools.docs"]);
    expect(html).toContain(agentsFr["integrationWizard.tools.docsPreview"]);
    expect(html).toContain(agentsFr["integrationEditor.discover.warning.instructions_truncated"]);
    expect(choice(false)).not.toContain(agentsFr["integrationWizard.tools.docs"]);
  });

  it("freezes the choice while saving", () => {
    // The fieldset disables every control it holds.
    expect(choice(false)).not.toMatch(/<fieldset[^>]*disabled/);
    expect(choice(false, { pending: true })).toMatch(/<fieldset[^>]*disabled/);
  });
});

describe("the tools step, resumed", () => {
  const source = {
    kind: "remote",
    remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
  };
  const step = (draft: Record<string, unknown>, hasUnarchivedChanges: boolean) =>
    render(
      <ToolsStep
        packageId="@org/acme"
        draft={
          {
            id: "@org/acme",
            manifest: draft,
            home_writable: true,
            has_unarchived_changes: hasUnarchivedChanges,
            etag: '"3"',
          } as unknown as Parameters<typeof ToolsStep>[0]["draft"]
        }
        version="1.1.0"
        published
      />,
    );
  const draft = { name: "@org/acme", version: "1.1.0", display_name: "Acme", source };

  it("follows the server flag has_unarchived_changes: the publication ships the whole draft", () => {
    expect(step(draft, true)).toContain("integration-wizard-draft-changes");
    const clean = step(draft, false);
    expect(clean).toContain("integration-wizard-publish");
    expect(clean).not.toContain("integration-wizard-draft-changes");
  });

  it("starts on the choice an earlier save wrote", () => {
    const html = step({ ...draft, allow_undeclared_tools: true }, false);
    expect(checked(html, "trust")).toBe(true);
  });

  it("asks a caller who cannot write the home for nothing", () => {
    const html = render(
      <ToolsStep
        packageId="@org/acme"
        draft={
          { id: "@org/acme", manifest: draft, home_writable: false } as unknown as Parameters<
            typeof ToolsStep
          >[0]["draft"]
        }
        version="1.1.0"
        published
      />,
    );
    expect(html).toContain(agentsFr["integrationWizard.tools.notWritable"]);
    expect(html).not.toContain("integration-wizard-publish");
  });

  it("names the reader's role in the home when that role cannot publish, with « Mon accès »", () => {
    const home = {
      ...testSpace("spc_a", ["integrations:read"], "Default"),
      role: { preset_role: "operator", name: "operator" },
    };
    const html = renderInSpace(
      <ToolsStep
        packageId="@org/acme"
        draft={
          {
            id: "@org/acme",
            manifest: draft,
            home_writable: false,
            home_space_id: "spc_a",
          } as unknown as Parameters<typeof ToolsStep>[0]["draft"]
        }
        version="1.1.0"
        published
      />,
      { spanning: false, queryClient: memberSpaceClient([home]) },
    );
    expect(html).toContain(
      "Votre rôle (Opérateur) ne permet pas de publier cette intégration. Demandez à un administrateur de l'espace.",
    );
    expect(html).toContain('href="/o/acme/me/access?spaceRights=spc_a"');
    expect(html).not.toContain(agentsFr["integrationWizard.tools.notWritable"]);
  });
});

const { InactiveStep } = await import("../integration-wizard/inactive-step.tsx");
const { ConnectStep } = await import("../integration-wizard/connect-step.tsx");

/** The working space, where the reader is an Opérateur. */
const OPERATOR_HERE = {
  ...testSpace("spc_a", ["integrations:read"], "Default"),
  role: { preset_role: "operator", name: "operator" },
};

describe("the inactive step, when the integration cannot be switched on", () => {
  type Flow = Parameters<typeof InactiveStep>[0]["flow"];
  const inactive = (flow: Partial<Flow>) =>
    renderInSpace(
      <InactiveStep
        name="Acme"
        flow={{
          mayActivate: false,
          loading: false,
          refusal: null,
          pending: false,
          activate: noop,
          ...flow,
        }}
      />,
      { spanning: false, queryClient: memberSpaceClient([OPERATOR_HERE]) },
    );

  it("blames the role when the server's verdict is the activation grant", () => {
    const html = inactive({ refusal: "activate" });
    expect(html).toContain(
      "Votre rôle (Opérateur) ne permet pas d’activer cette intégration. Demandez à un administrateur de l'espace.",
    );
  });

  it("says the server's other verdict, naming no role: the package is not placed here", () => {
    const html = inactive({ refusal: "notPlaced" });
    expect(html).not.toContain("Votre rôle");
    expect(html).toContain(commonFr["library.cannotShareHere"]);
  });

  it("holds a line while the verdict loads, never an empty section nor a refusal", () => {
    const html = inactive({ loading: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('role="note"');
  });

  it("says it cannot be switched on here when no verdict names why", () => {
    expect(inactive({})).toContain(agentsFr["integrationWizard.inactive.cannotActivate"]);
  });
});

describe("the connect step, when the role refuses", () => {
  const detail = (status: string, manifest: object = { auths: { key: { type: "api_key" } } }) =>
    ({
      manifest,
      auths: [],
      proxy_connection: { status, imposed: false },
    }) as unknown as Parameters<typeof ConnectStep>[0]["detail"];
  const connect = (status: string, space: object = OPERATOR_HERE, manifest?: object) =>
    renderInSpace(
      <ConnectStep
        packageId="@org/acme"
        detail={detail(status, manifest)}
        onContinueWithoutAccount={noop}
      />,
      {
        spanning: false,
        queryClient: memberSpaceClient([space]),
      },
    );

  it("links « Mon accès » beside a blocker that is the role's", () => {
    const html = connect("not_permitted");
    expect(html).toContain(
      "Votre rôle (Opérateur) ne permet pas de lire les outils du serveur avec votre compte. Demandez à un administrateur de l'espace.",
    );
    expect(html).toContain('href="/o/acme/me/access?spaceRights=spc_a"');
  });

  it("CONTROL: links nothing beside a blocker the role has no part in", () => {
    expect(connect("proxy_closed")).not.toContain('href="/o/acme/me/access');
  });

  it("offers « Continuer sans compte » for a draft not yet published whose connection is optional", () => {
    const remote = {
      source: { kind: "remote", remote: { url: "https://mcp.acme.test/mcp" } },
      auths: { oauth: { type: "oauth2" } },
    };
    const optional = {
      ...remote,
      _meta: { "dev.appstrate/connection": { requirement: "optional" } },
    };
    const html = connect("not_published", OPERATOR_HERE, optional);
    expect(html).toContain(agentsFr["integrationWizard.connect.withoutAccount"]);
    expect(html).toContain(agentsFr["integrationWizard.connect.descriptionOptional"]);
    expect(html).not.toContain(agentsFr["integrationWizard.connect.description"]);
    const required = connect("not_published", OPERATOR_HERE, remote);
    expect(required).not.toContain(agentsFr["integrationWizard.connect.withoutAccount"]);
    expect(required).toContain(agentsFr["integrationWizard.connect.description"]);
  });

  it("without the right to connect, says a member who may can finish the addition", () => {
    const html = connect("ok");
    expect(html).toContain(
      "Votre rôle (Opérateur) ne permet pas de connecter un compte. Demandez à un administrateur de l'espace. Un membre qui le peut pourra connecter le sien et terminer cet ajout.",
    );
  });

  it("keeps the blocker's own sentence where the role is not blamed: it holds the permission", () => {
    const holding = {
      ...OPERATOR_HERE,
      permissions: ["integrations:read", "credential-proxy:call-own"],
    };
    const html = connect("not_permitted", holding);
    expect(html).toContain(agentsFr["integrationWizard.connect.blocker.notPermittedGeneric"]);
    expect(html).not.toContain("Indisponible");
    expect(html).not.toContain('href="/o/acme/me/access');
  });

  it("keeps its own sentence, with no dangling last one, where no role is known", () => {
    const html = connect("ok", { ...OPERATOR_HERE, role: null });
    expect(html).toContain(agentsFr["integrationWizard.connect.noPermissionGeneric"]);
    expect(html).not.toContain("Indisponible");
  });
});
