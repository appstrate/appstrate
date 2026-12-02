// SPDX-License-Identifier: Apache-2.0

/**
 * The scope form of "+ Ajouter": one checklist in groups. The `required_scopes`
 * baseline is locked under "always requested", the scopes of the default tools
 * start ticked in their own group, the rest of the catalog follows. The agent
 * quick-fill view shows the chosen agents as chips, names what one is missing,
 * and says how its agent list loads or fails.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { render } from "../../../test/render.tsx";
import type { IntegrationManifestView } from "../../../hooks/use-integrations.ts";
import { ConnectScopesForm } from "../connect-scopes-dialog.tsx";
import { AgentQuickFillMenu } from "../agent-quick-fill.tsx";
import { scopeChoiceFor } from "../connect-scope-choice.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const MANIFEST = {
  auths: {
    google: {
      type: "oauth2",
      required_scopes: ["openid", "gmail.readonly"],
      scope_catalog: [
        { value: "openid", label: "Identité" },
        { value: "gmail.readonly", label: "Lire les courriels" },
        { value: "gmail.compose", label: "Rédiger des brouillons" },
        { value: "gmail.send", label: "Envoyer des courriels" },
      ],
    },
  },
} as unknown as IntegrationManifestView;

const CHOICE = scopeChoiceFor(MANIFEST.auths?.google);
if (!CHOICE) throw new Error("expected a choice");
const TARGET = { packageId: "@acme/gmail", authKey: "google", manifest: MANIFEST, choice: CHOICE };

function renderForm(): string {
  return render(<ConnectScopesForm formId="f" onSubmit={() => {}} {...TARGET} />);
}

const T = (key: string) => i18n.t(`settings:integration.auth.scopeChoice.${key}`);
const checked = (html: string, id: string) =>
  new RegExp(
    `aria-checked="true"[^>]*(id|data-testid)="${id}"|(id|data-testid)="${id}"[^>]*aria-checked="true"`,
  ).test(html);

describe("ConnectScopesForm", () => {
  it("shows the baseline as locked, ticked rows under their own heading", () => {
    const html = renderForm();
    expect(html).toContain(T("groupAlways"));
    expect(html).toContain("Lire les courriels");
    expect(checked(html, "f-openid")).toBe(true);
    // Not a choice: the locked rows carry no option test id.
    expect(html).not.toContain('data-testid="f-openid"');
  });

  it("lists the rest of the catalog as the other permissions, unticked", () => {
    const html = renderForm();
    expect(html).toContain(T("groupOther"));
    expect(html).not.toContain(T("groupDefaultTools"));
    expect(html).toContain('data-testid="f-gmail.send"');
    expect(checked(html, "f-gmail\\.send")).toBe(false);
  });

  it("groups the scopes of the integration's default tools, ticked from the start", () => {
    const manifest = {
      ...MANIFEST,
      default_tools: ["send_email"],
      tools_policy: { send_email: { required_scopes: { google: ["gmail.send"] } } },
    } as typeof MANIFEST;
    const html = render(
      <ConnectScopesForm formId="f" onSubmit={() => {}} {...TARGET} manifest={manifest} />,
    );
    expect(html).toContain(T("groupDefaultTools"));
    expect(checked(html, "f-gmail\\.send")).toBe(true);
    expect(html.indexOf(T("groupDefaultTools"))).toBeLessThan(html.indexOf(T("groupOther")));
  });

  it("names the single group plainly, and says an empty choice requests nothing", () => {
    const manifest = {
      auths: { google: { ...MANIFEST.auths!.google, required_scopes: undefined } },
    } as unknown as IntegrationManifestView;
    const choice = scopeChoiceFor(manifest.auths?.google);
    if (!choice) throw new Error("expected a choice");
    const html = render(
      <ConnectScopesForm
        formId="f"
        onSubmit={() => {}}
        {...TARGET}
        manifest={manifest}
        choice={choice}
      />,
    );
    expect(html).toContain(T("groupAll"));
    expect(html).not.toContain(T("groupAlways"));
    expect(html).toContain(T("nothingRequested"));
  });

  it("does not warn about an empty choice while the baseline is requested", () => {
    expect(renderForm()).not.toContain(T("nothingRequested"));
  });
});

describe("AgentQuickFillMenu", () => {
  const AGENTS = [{ agent_package_id: "@acme/triage", display_name: "Tri" }];

  type Props = Parameters<typeof AgentQuickFillMenu>[0];

  function renderMenu(list: Partial<Props["list"]> = {}, selected: Props["selected"] = []): string {
    return render(
      <AgentQuickFillMenu
        authKey="google"
        list={{ data: AGENTS, isLoading: false, error: null, ...list }}
        picking={false}
        selected={selected}
        onAdd={() => {}}
        onRemove={() => {}}
      />,
    );
  }

  it("offers the agents behind an action button, with no chip before a choice", () => {
    const html = renderMenu();
    expect(html).toContain('data-testid="connect-scopes-agent-google"');
    expect(html).toContain(T("fillForAgent"));
    expect(html).not.toContain("connect-scopes-agent-google-chip");
  });

  it("shows a chosen agent as a chip that can be removed", () => {
    const html = renderMenu({}, [{ id: "@acme/triage", name: "Tri", missing: [] }]);
    expect(html).toContain('data-testid="connect-scopes-agent-google-chip-@acme/triage"');
    expect(html).toContain(
      i18n.t("settings:integration.auth.scopeChoice.removeAgent", { agent: "Tri" }),
    );
    expect(html).not.toContain("connect-scopes-agent-google-missing");
  });

  it("names the scopes a chosen agent is missing", () => {
    const html = renderMenu({}, [
      { id: "@acme/triage", name: "Tri", missing: ["Envoyer des courriels"] },
    ]);
    expect(html).toContain(
      i18n.t("settings:integration.auth.scopeChoice.agentMissing", {
        agent: "Tri",
        scopes: "Envoyer des courriels",
        interpolation: { escapeValue: false },
      }),
    );
  });

  it("says the agent list is loading, then that it failed", () => {
    expect(renderMenu({ data: [], isLoading: true })).toContain(i18n.t("common:loading"));
    const failed = renderMenu({ data: [], error: new Error("boom") });
    expect(failed).toContain('data-testid="connect-scopes-agent-google-error"');
    expect(failed).not.toContain('data-testid="connect-scopes-agent-google"');
  });

  it("renders nothing when no agent of the space declares the integration", () => {
    expect(renderMenu({ data: [] })).toBe("");
  });
});
