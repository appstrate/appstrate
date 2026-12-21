// SPDX-License-Identifier: Apache-2.0

/**
 * The guided addition from an MCP server URL: the creation hand-off offers it first for an
 * integration only, the review lists what this space already reaches at that address, the publish
 * step names the version it publishes, the tools step decides on the server's tools in one go, and
 * the end says what agents can really call.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installThemeEnv } from "../../test/theme-env.ts";
import type { DiscoveryResult } from "../../lib/integration-wizard.ts";
import type { TestIdProps } from "../../test/testid-walker.tsx";
import type { BatchTool, ToolBatch } from "../../lib/tool-batch-decision.ts";

installThemeEnv({ location: { origin: "https://app.example.test" } });

const { CreationHandoffChoices } = await import("../creation-handoff-modal.tsx");
const { ReviewStep } = await import("../integration-wizard/review-step.tsx");
const { PublishForm, PublishStep } = await import("../integration-wizard/publish-step.tsx");
const { ReadyStep } = await import("../integration-wizard/ready-step.tsx");
const { ToolsStep } = await import("../integration-wizard/tools-step.tsx");
const { useToolBatchReview } = await import("../../hooks/use-tool-batch-review.ts");
const { render: renderAt } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { findElement } = await import("../../test/testid-walker.tsx");
const { ApiError } = await import("../../api/errors.ts");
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

describe("the publish step", () => {
  const choice = (over: { pending?: boolean; draftMoved?: boolean } = {}) =>
    render(
      <PublishForm
        proposal={null}
        includeDocs
        onIncludeDocsChange={noop}
        version="1.0.0"
        onSubmit={noop}
        pending={over.pending ?? false}
        saveError={null}
        publishError={null}
        draftMoved={over.draftMoved ?? false}
      />,
    );
  it("declares no tool to pick and names the version it publishes", () => {
    const html = choice();
    expect(html).not.toContain("integration-wizard-tool-");
    expect(html).toContain("Publier la version 1.0.0");
  });

  it("says the draft moved after a publish refused with 412, and offers the full submit again", () => {
    expect(choice()).not.toContain("integration-wizard-draft-moved");
    const html = choice({ draftMoved: true });
    expect(html).toContain("integration-wizard-draft-moved");
    expect(html).toContain("Publier la version 1.0.0");
  });

  it("offers the server's instructions as INTEGRATION.md, with the truncation warning", () => {
    const html = render(
      <PublishForm
        proposal={{
          instructions: "# Acme\nCall search first.",
          warnings: [{ code: "instructions_truncated", message: "cut" }],
        }}
        includeDocs
        onIncludeDocsChange={noop}
        version="1.0.0"
        onSubmit={noop}
        pending={false}
        saveError={null}
        publishError={null}
      />,
    );
    expect(html).toContain(agentsFr["integrationWizard.publish.docs"]);
    expect(html).toContain(agentsFr["integrationWizard.publish.docsPreview"]);
    expect(html).toContain(agentsFr["integrationEditor.discover.warning.instructions_truncated"]);
    expect(choice()).not.toContain(agentsFr["integrationWizard.publish.docs"]);
  });
});

describe("the publish step, where the reader cannot write the home", () => {
  const source = {
    kind: "remote",
    remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
  };
  const draft = { name: "@org/acme", version: "1.0.0", display_name: "Acme", source };

  it("asks a caller who cannot write the home for nothing", () => {
    const html = render(
      <PublishStep
        packageId="@org/acme"
        draft={
          { id: "@org/acme", manifest: draft, home_writable: false } as unknown as Parameters<
            typeof PublishStep
          >[0]["draft"]
        }
        version="1.0.0"
        onPublished={noop}
      />,
    );
    expect(html).toContain(agentsFr["integrationWizard.publish.notWritable"]);
    expect(html).not.toContain("integration-wizard-publish");
  });

  it("names the reader's role in the home when that role cannot publish, with « Mon accès »", () => {
    const home = {
      ...testSpace("spc_a", ["integrations:read"], "Default"),
      role: { preset_role: "operator", name: "operator" },
    };
    const html = renderInSpace(
      <PublishStep
        packageId="@org/acme"
        draft={
          {
            id: "@org/acme",
            manifest: draft,
            home_writable: false,
            home_space_id: "spc_a",
          } as unknown as Parameters<typeof PublishStep>[0]["draft"]
        }
        version="1.0.0"
        onPublished={noop}
      />,
      { spanning: false, queryClient: memberSpaceClient([home]) },
    );
    expect(html).toContain(
      "Votre rôle (Opérateur) ne permet pas de publier cette intégration. Demandez à un administrateur de l'espace.",
    );
    expect(html).toContain('href="/o/acme/me/access?spaceRights=spc_a"');
    expect(html).not.toContain(agentsFr["integrationWizard.publish.notWritable"]);
  });
});

describe("the tools step", () => {
  type Props = Parameters<typeof ToolsStep>[0];
  const batchTool = (name: string): BatchTool => ({
    name,
    description: null,
    readOnly: false,
    approved: null,
    permissions: undefined,
    items: [{ name, fingerprint: `fp-${name}`, definition: { name }, approved: null }],
  });
  const SNAPSHOT: NonNullable<Props["snapshot"]> = {
    summary: null,
    connectionLabel: null,
    refreshBlock: null,
    readWithoutConnection: false,
    refreshWithoutConnection: false,
  };
  const idle: Props["decision"] = {
    isPending: false,
    data: undefined,
    variables: undefined,
    mutate: noop,
  };
  const shown = (batch: ToolBatch): Props["review"] => ({
    ...batch,
    unticked: new Set(),
    onChange: noop,
  });
  const propsOf = (phase: Props["phase"], over: Partial<Props>): Props => ({
    phase,
    review: shown({ tools: [], undecidable: [] }),
    policyError: null,
    futureApproved: false,
    scoped: false,
    snapshot: SNAPSHOT,
    read: { isPending: false, error: null, run: noop },
    decision: idle,
    onLater: noop,
    ...over,
  });
  const step = (phase: Props["phase"], over: Partial<Props> = {}) =>
    render(<ToolsStep {...propsOf(phase, over)} />);
  const two = { tools: [batchTool("search"), batchTool("delete")], undecidable: [] };
  const later = agentsFr["integrationWizard.tools.later"];
  const tag = (html: string, testId: string) =>
    new RegExp(`<[a-z]+ [^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";

  it("offers every waiting tool ticked, for every space, or to decide later", () => {
    const html = step("waiting", { review: shown(two) });
    expect(tag(html, "tool-batch-tick-search")).toContain('aria-checked="true"');
    expect(html).toContain("tous les espaces de l’organisation");
    expect(html).toContain("Approuver 2 outils");
    expect(tag(html, "integration-wizard-approve")).not.toMatch(/ (data-)?disabled=/);
    expect(html).toContain(later);
    // Nothing unticked: nothing is announced as blocked.
    expect(html).not.toContain("integration-wizard-consequence");
  });

  it("asks for the tools to come only where the organization still reviews them", () => {
    const future = agentsFr["integrationWizard.tools.future"];
    const freezes = agentsFr["integrationTools.review.scope"];
    const html = step("waiting", { review: shown(two) });
    expect(tag(html, "integration-wizard-consequence")).toBe("");
    expect(html).toContain(future);
    expect(html).toContain(freezes);
    const auto = step("waiting", { review: shown(two), futureApproved: true });
    expect(auto).not.toContain(future);
    expect(auto).not.toContain(freezes);
  });

  it("says what the read behind the tools on screen may have left out, and only then", () => {
    const partial: Props["snapshot"] = {
      ...SNAPSHOT,
      summary: {
        connection_id: null,
        listed_at: "2026-12-15T10:00:00.000Z",
        truncated: true,
        added: 0,
        missing: 0,
        modified: 0,
      },
      readWithoutConnection: true,
    };
    const notes = [
      agentsFr["integrationTools.strip.withoutConnection"],
      agentsFr["integrationTools.snapshot.truncated"],
    ];
    const said = (phase: Props["phase"], snapshot: Props["snapshot"]) => {
      const html = step(phase, { review: shown(two), snapshot });
      return notes.filter((note) => html.includes(note));
    };
    for (const phase of ["waiting", "refused"] as const) {
      expect(said(phase, partial)).toEqual(notes);
      expect(said(phase, SNAPSHOT)).toEqual([]);
    }
    for (const phase of ["reading", "unread", "unavailable"] as const) {
      expect(said(phase, partial)).toEqual([]);
    }
  });

  it("holds the list's place while the server is read, and says so", () => {
    const html = step("reading");
    expect(html).toContain(agentsFr["integrationWizard.tools.reading"]);
    expect(html).toContain("tool-batch-list-skeleton");
    expect(html).not.toContain("integration-wizard-approve");
    expect(html).toContain(later);
  });

  it("offers to read a server never read, and to read it again with the reason it failed", () => {
    const never = step("unread");
    expect(never).toContain(agentsFr["integrationWizard.tools.unread"]);
    expect(never).toContain(agentsFr["integrationWizard.tools.read"]);
    const failed = step("unread", {
      read: {
        isPending: false,
        error: new ApiError("boom", "Le serveur a refusé", 502),
        run: noop,
      },
    });
    expect(failed).toContain(agentsFr["integrationWizard.tools.readFailed"]);
    expect(failed).toContain(agentsFr["integrationTools.snapshot.refresh"]);
    expect(failed).toContain("Le serveur a refusé");
    expect(failed).toContain(later);
  });

  it("says why the server cannot be read, without holding the reader back", () => {
    const html = step("unread", { snapshot: { ...SNAPSHOT, refreshBlock: "no_permission" } });
    expect(html).toContain(agentsFr["serverRead.blocked.no_permission"]);
    expect(html).toContain(later);
  });

  it("keeps the refusals once nothing else waits, and says the rule was not changed", () => {
    const refused = [{ name: "search", code: "tool_hidden" as const }];
    const decided = (rule?: "auto") =>
      step("refused", {
        decision: {
          ...idle,
          data: { refused },
          variables: { approve: [], block: [], ...(rule ? { rule } : {}) },
        },
      });
    const html = decided("auto");
    expect(html).toContain("tool-batch-refused-tool_hidden");
    expect(html).toContain(agentsFr["integrationWizard.tools.ruleUnchanged"]);
    expect(html).toContain(agentsFr["integrationWizard.tools.continue"]);
    expect(html).not.toContain(later);
    expect(decided()).not.toContain(agentsFr["integrationWizard.tools.ruleUnchanged"]);
  });

  it("says a policy that could not be loaded, and lets the reader go on", () => {
    const html = step("unavailable", { policyError: new ApiError("boom", "Panne", 500) });
    expect(html).toContain("Panne");
    expect(html).toContain(later);
  });

  /** The props of the step's element carrying `prop`. */
  type Controls = (prop: string) => TestIdProps;
  /** The step after `acts`, one per pass: an edit made while it renders re-renders it. */
  const used = (over: Partial<Props>, ...acts: ((control: Controls) => void)[]) => {
    function Probe() {
      const review = useToolBatchReview(two, { isPending: false, submittedAt: 0 });
      const tree = ToolsStep(propsOf("waiting", { review, ...over }));
      acts.shift()?.(
        (prop) => findElement<TestIdProps>(tree, (element) => prop in element.props)!.props,
      );
      return tree;
    }
    return render(<Probe />);
  };
  const untick =
    (...names: string[]) =>
    (control: Controls) =>
      (control("unticked").onChange as (names: Set<string>) => void)(new Set(names));
  const approveFuture = (control: Controls) =>
    (control("checked").onCheckedChange as (on: boolean) => void)(true);
  const click = (control: Controls) => (control("pending").onClick as () => void)();

  it("says what the unticked tools become before the click", () => {
    const html = used({}, untick("delete"));
    expect(html).toContain("1 outil décoché sera bloqué pour toute l’organisation.");
    expect(html).toContain("Approuver 1 outil");
    const none = used({}, untick("search", "delete"));
    expect(none).toContain(agentsFr["integrationWizard.tools.nonePicked"]);
    expect(none).not.toContain("décochés seront bloqués");
    expect(tag(none, "integration-wizard-approve")).toMatch(/ (data-)?disabled=/);
  });

  it("no longer says a changed tool comes back for review once the future ones are approved", () => {
    expect(used({}, approveFuture)).not.toContain(agentsFr["integrationTools.review.scope"]);
  });

  it("unticks the rule for the future tools once a decision is written, not when it failed", () => {
    let written = noop;
    const mutate = ((_decision: unknown, options: { onSuccess: () => void }) => {
      expect(Object.keys(options)).toEqual(["onSuccess"]);
      written = options.onSuccess;
    }) as Props["decision"]["mutate"];
    const decision = { ...idle, mutate };
    const freezes = agentsFr["integrationTools.review.scope"];
    expect(used({ decision }, approveFuture, click)).not.toContain(freezes);
    const refused = (control: Controls) => {
      click(control);
      written();
    };
    expect(used({ decision }, approveFuture, refused)).toContain(freezes);
  });

  it("sends the ticked tools as shown, the others to block, and no rule unless asked", () => {
    const sent: unknown[] = [];
    const mutate = ((decision: unknown) => sent.push(decision)) as Props["decision"]["mutate"];
    used({ decision: { ...idle, mutate } }, untick("delete"), click);
    used({ decision: { ...idle, mutate } }, approveFuture, click);
    const search = { name: "search", fingerprint: "fp-search" };
    expect(sent).toEqual([
      { approve: [search], block: ["delete"] },
      { approve: [search, { name: "delete", fingerprint: "fp-delete" }], block: [], rule: "auto" },
    ]);
  });
});

describe("the ready step", () => {
  type Tools = Parameters<typeof ReadyStep>[0]["tools"];
  const TOOLS = "/o/acme/packages/@org/acme#tools";
  const ready = (tools: Tools) =>
    renderInSpace(
      <ReadyStep
        packageId="@org/acme"
        detail={
          {
            display_name: "Acme",
            manifest: { version: "1.0.0" },
            proxy_connection: { status: "ready", imposed: false },
          } as unknown as Parameters<typeof ReadyStep>[0]["detail"]
        }
        tools={tools}
        detailPath="/o/acme/s/spc_a/integrations/@org/acme"
        toolsPath={TOOLS}
      />,
      { spanning: false, queryClient: memberSpaceClient([testSpace("spc_a", ["agents:write"])]) },
    );
  const said = (html: string) =>
    />(.*)<\/div>/s
      .exec(
        html.split('data-testid="integration-wizard-ready-tools"')[1]!.split("</div>")[0] +
          "</div>",
      )![1]!
      .replace(/<[^>]*>/g, "\n")
      .trim();
  const before = (html: string, first: string, second: string) =>
    html.indexOf(first) >= 0 && html.indexOf(first) < html.indexOf(second);
  const [TOOLS_LINK, AGENT_LINK] = [
    "integration-wizard-open-tools",
    "integration-wizard-use-in-agent",
  ];

  it("says how many tools are available and blocked, and offers an agent first", () => {
    const html = ready({ kind: "decided", available: 5, blocked: 1, waiting: 0 });
    expect(said(html)).toBe("Pour toute l’organisation : 5 outils disponibles, 1 outil bloqué.");
    expect(before(html, AGENT_LINK, TOOLS_LINK)).toBe(true);
    expect(html).toContain(`href="${TOOLS}"`);
  });

  it("says the tools still waiting and puts them before the agent, which has nothing to call", () => {
    const html = ready({ kind: "decided", available: 0, blocked: 0, waiting: 3 });
    expect(said(html)).toBe(
      "3 outils attendent votre décision : aucun agent ne peut les appeler d’ici là.",
    );
    expect(before(html, TOOLS_LINK, AGENT_LINK)).toBe(true);
    const partial = ready({ kind: "decided", available: 1, blocked: 0, waiting: 3 });
    expect(said(partial)).toContain("1 outil disponible");
    expect(said(partial)).toContain("3 outils attendent");
    expect(before(partial, AGENT_LINK, TOOLS_LINK)).toBe(true);
  });

  it("says a server not read, or being read, and claims nothing where nothing is known", () => {
    for (const kind of ["unread", "reading", "readFailed"] as const) {
      const html = ready({ kind });
      expect(said(html)).toBe(agentsFr[`integrationWizard.ready.tools.${kind}`]);
      expect(before(html, TOOLS_LINK, AGENT_LINK)).toBe(true);
    }
    const unknown = ready({ kind: "unknown" });
    expect(said(unknown)).toBe(agentsFr["integrationWizard.ready.tools.unknown"]);
    expect(before(unknown, AGENT_LINK, TOOLS_LINK)).toBe(true);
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
