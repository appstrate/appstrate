// SPDX-License-Identifier: Apache-2.0

/**
 * The scope form of "+ Ajouter": the requested permissions, the `required_scopes`
 * baseline locked among them, and beside them the tools that need a scope, the
 * default ones ticked from the start. The agent group lists the space's agents
 * as boxes naming what each needs or is missing, and says how the list loads
 * or fails.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import { ConnectScopesForm } from "../connect-scopes-dialog.tsx";
import { AgentScopeList } from "../agent-scope-group.tsx";
import { scopeChoiceFor, toolOptions, type ScopeTarget } from "../connect-scope-choice.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      required_scopes: ["openid", "gmail.readonly"],
      scope_catalog: [
        { value: "openid", label: "Identité", description: "Qui vous êtes" },
        { value: "gmail.readonly", label: "Lire les courriels" },
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        {
          value: "gmail.send",
          label: "Envoyer des courriels",
          description: "Envoi depuis votre compte",
        },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const CHOICE = scopeChoiceFor(MANIFEST.auths?.google);
if (!CHOICE) throw new Error("expected a choice");
const TARGET: ScopeTarget = {
  packageId: "@acme/gmail",
  authKey: "google",
  manifest: MANIFEST,
  choice: CHOICE,
  tools: [],
};

const WITH_TOOLS = {
  ...TARGET,
  manifest: {
    ...MANIFEST,
    default_tools: ["send_email"],
    tools_policy: {
      send_email: { required_scopes: { google: ["gmail.send"] } },
      forward_email: { required_scopes: { google: ["gmail.send"] } },
      draft_email: { required_scopes: { google: ["gmail.compose"] } },
    },
  } as unknown as IntegrationManifestView,
  tools: [{ name: "send_email" }, { name: "forward_email" }, { name: "draft_email" }],
};

function renderForm(target: ScopeTarget = TARGET): string {
  return render(
    <ConnectScopesForm formId="f" options={toolOptions(target)} onSubmit={() => {}} {...target} />,
  );
}

const T = (key: string, options: Record<string, unknown> = {}) =>
  i18n.t(`settings:integration.auth.scopeChoice.${key}`, options);
const checked = (html: string, id: string) =>
  new RegExp(
    `aria-checked="true"[^>]*(id|data-testid)="${id}"|(id|data-testid)="${id}"[^>]*aria-checked="true"`,
  ).test(html);

describe("ConnectScopesForm", () => {
  it("shows the baseline as locked, ticked rows of the requested permissions", () => {
    const html = renderForm();
    expect(html).toContain(T("groupRequested"));
    expect(html).toContain(T("always"));
    expect(checked(html, "f-openid")).toBe(true);
    // Not a choice: the locked rows carry no option test id.
    expect(html).not.toContain('data-testid="f-openid"');
  });

  it("offers the scopes alone, unticked, when no tool needs one", () => {
    const html = renderForm();
    expect(html).toContain(T("help"));
    expect(html).not.toContain(T("groupDefaultTools"));
    expect(checked(html, "f-gmail\\.send")).toBe(false);
  });

  it("starts on the default tools: each ticked, its scope requested and attributed", () => {
    const html = renderForm(WITH_TOOLS);
    expect(html).toContain(T("helpTools"));
    expect(html).toContain(T("groupDefaultTools"));
    expect(checked(html, "f-tool-send_email")).toBe(true);
    expect(checked(html, "f-gmail\\.send")).toBe(true);
    expect(html).toContain(T("forSources", { sources: "send_email" }));
  });

  it("shows a scope's own description with the reason a source needs it", () => {
    const html = renderForm(WITH_TOOLS);
    const reason = T("forSources", { sources: "send_email" });
    expect(html).toContain(`Envoi depuis votre compte · ${reason}`);
  });

  it("counts the requested permissions beside the tools, for a phone", () => {
    expect(renderForm(WITH_TOOLS)).toContain(T("requestedCount", { count: 3 }));
    expect(renderForm()).not.toContain('data-testid="f-requested-count"');
  });

  it("shows a locked row's description before the always label", () => {
    expect(renderForm()).toContain(`Qui vous êtes · ${T("always")}`);
  });

  it("says a tool left unticked is included once its scopes are requested", () => {
    const html = renderForm(WITH_TOOLS);
    expect(checked(html, "f-tool-forward_email")).toBe(false);
    expect(html).toContain('data-testid="f-tool-forward_email-included"');
    expect(html).not.toContain('data-testid="f-tool-draft_email-included"');
    expect(html).toContain(T("alsoUnlocks", { count: 1 }));
  });

  it("says an empty choice requests nothing when no scope is always requested", () => {
    const manifest = {
      auths: { google: { ...MANIFEST.auths!.google, required_scopes: undefined } },
    } as unknown as IntegrationManifestView;
    const choice = scopeChoiceFor(manifest.auths?.google);
    if (!choice) throw new Error("expected a choice");
    const html = renderForm({ ...TARGET, manifest, choice });
    expect(html).not.toContain(T("always"));
    expect(html).toContain(T("nothingRequested"));
  });

  it("does not warn about an empty choice while the baseline is requested", () => {
    expect(renderForm()).not.toContain(T("nothingRequested"));
  });
});

describe("AgentScopeList", () => {
  type Props = Parameters<typeof AgentScopeList>[0];
  const ROW: Props["rows"][number] = {
    id: "@acme/triage",
    name: "Tri",
    needs: ["Envoyer des courriels"],
    checked: false,
    missing: [],
  };
  const BOX = "connect-scopes-agent-google-@acme/triage";

  function renderList(rows: Props["rows"] = [ROW], list: Partial<Props["list"]> = {}): string {
    return render(
      <AgentScopeList
        authKey="google"
        list={{ isLoading: false, error: null, ...list }}
        rows={rows}
        onToggle={() => {}}
      />,
    );
  }

  it("lists each agent as an unticked box naming what it needs", () => {
    const html = renderList();
    expect(html).toContain(T("groupAgents"));
    expect(html).toContain("Envoyer des courriels");
    expect(checked(html, BOX)).toBe(false);
  });

  it("ticks a chosen agent, and names what it is missing instead of what it needs", () => {
    const html = renderList([{ ...ROW, checked: true, missing: ["Envoyer des courriels"] }]);
    expect(checked(html, BOX)).toBe(true);
    expect(html).toContain(`data-testid="${BOX}-missing"`);
  });

  it("says an agent needs nothing beyond what is always requested", () => {
    expect(renderList([{ ...ROW, needs: [] }])).toContain(T("agentNeedsNothing"));
  });

  it("disables the box of an agent that needs nothing", () => {
    expect(renderList([{ ...ROW, needs: [] }])).toMatch(
      /disabled=""[^>]*id="connect-scopes-agent-google-@acme\/triage"|id="connect-scopes-agent-google-@acme\/triage"[^>]*disabled=""/,
    );
  });

  it("locks an agent whose declaration is not read yet", () => {
    expect(renderList([{ ...ROW, needs: undefined }])).toMatch(
      /disabled=""[^>]*id="connect-scopes-agent-google-@acme\/triage"|id="connect-scopes-agent-google-@acme\/triage"[^>]*disabled=""/,
    );
  });

  it("says the agent list is loading, then that it failed", () => {
    expect(renderList([], { isLoading: true })).toContain(i18n.t("common:loading"));
    expect(renderList([], { error: new Error("boom") })).toContain(
      'data-testid="connect-scopes-agent-google-error"',
    );
  });

  it("renders nothing when no agent of the space declares the integration", () => {
    expect(renderList([])).toBe("");
  });
});
