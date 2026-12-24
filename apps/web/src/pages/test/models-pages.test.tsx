// SPDX-License-Identifier: Apache-2.0

/**
 * Settings › Models and Moi ici › Mes clés de modèles, rendered for the role that opens them. React Query
 * fires a query when ANY observer is enabled, so the credentials observers are recorded through
 * `QueryCache.build`: a member who may only read models must not fetch them. Menus and the open
 * row's panel are portalled or folded, so a row is read collapsed: its label, summary, state and
 * the repair it offers.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient, type QueryCache } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";
import settingsFr from "../../locales/fr/settings.json";
import type { ModelConfigInfo } from "../../lib/model-configs.ts";
import type {
  ModelProviderCredentialInfo,
  ProviderRegistryEntry,
} from "../../hooks/use-model-provider-credentials.ts";
import type { OrgModelInfo } from "../../hooks/use-models.ts";
import type { ConnectionDeeds } from "../../components/model-configs/connection-actions.ts";
import { orgModelFixture as model } from "../../test/org-model-fixture.ts";
import { connectionFixture, modelConfigFixture } from "../../test/model-config-fixtures.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
});

const { OrgSettingsModelsPage } = await import("../org-settings/models.tsx");
const { MeModelsPage } = await import("../me/models.tsx");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { render } = await import("../../test/render.tsx");
const { ModelConfigRow } = await import("../../components/model-configs/model-config-row.tsx");
const { formatDay, formatTime } = await import("../../lib/format-date.ts");
const { connectChoices } = await import("../../lib/model-configs.ts");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG_ID = "org_a";
const ME = "usr_me";
const ORG_SCOPE = { params: { header: { "X-Org-Id": ORG_ID } } };
const CREDENTIALS_PATH = "/api/model-provider-credentials";

const ANTHROPIC = {
  providerId: "anthropic",
  displayName: "Anthropic",
  iconUrl: "anthropic",
  apiShape: "anthropic-messages",
  defaultBaseUrl: "https://api.anthropic.com",
  baseUrlOverridable: false,
  authMode: "api_key",
  featured: true,
  live_model_search: false,
  models: [{ id: "claude-sonnet-4-5", featured: true }],
} as unknown as ProviderRegistryEntry;

const SERVED = modelConfigFixture();
const UNSERVED = modelConfigFixture({
  id: "cfg_2",
  providerId: "mistral",
  provider_name: "Mistral",
  label: "Mistral",
  org_connection: "none",
  accepts: [{ providerId: "anthropic", displayName: "Anthropic", authMode: "api_key" }],
});
const BY_MEMBERS = modelConfigFixture({
  id: "cfg_3",
  providerId: "openai",
  provider_name: "OpenAI",
  label: "OpenAI",
  provided_by: "members",
  org_connection: "none",
  personal_connection_count: 3,
  accepts: [{ providerId: "anthropic", displayName: "Anthropic", authMode: "api_key" }],
});
const SONNET = model({ id: "mdl_sonnet", label: "Claude Sonnet", is_default: true });
const SYSTEM = model({
  id: "mdl_sys",
  label: "Modèle système",
  source: "built-in",
  config_id: null,
  billed_to: "system",
});

/** A quota of `scope` exhausted until `offsetMs` from now, and that moment as the row reads it. */
function exhausted(scope: "connection" | "model", offsetMs = 3_600_000) {
  const until = new Date(Date.now() + offsetMs).toISOString();
  return {
    quota_exhausted: { until, scope },
    /** `at`: the word between the day and the time, in the language on screen. */
    resumes: (at: string) => `${formatDay(until, "short", null)} ${at} ${formatTime(until)}`,
  };
}

const MEMBER = ["models:read"];
const ADMIN = [
  "models:read",
  "models:write",
  "models:delete",
  "model-provider-credentials:read",
  "model-provider-credentials:write",
  "model-provider-credentials:connect",
];

/** Every `enabled` an observer registered for `path`, in render order. */
function observerEnabledFlags(cache: QueryCache, path: string): unknown[] {
  const flags: unknown[] = [];
  const build = cache.build.bind(cache);
  spyOn(cache, "build").mockImplementation((client, options, state) => {
    if (options.queryKey[1] === path) flags.push((options as { enabled?: unknown }).enabled);
    return build(client, options, state);
  });
  return flags;
}

function renderPage(
  page: "settings" | "me",
  permissions: string[],
  data: {
    configs?: ModelConfigInfo[];
    models?: OrgModelInfo[];
    credentials?: ModelProviderCredentialInfo[];
  } = {},
): { html: string; credentialFlags: unknown[] } {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  queryClient.setQueryData(
    ["orgs"],
    [
      {
        id: ORG_ID,
        name: "Acme",
        slug: "acme",
        role: permissions.length > 1 ? "admin" : "member",
        permissions,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  );
  queryClient.setQueryData(["get", "/api/model-configs", ORG_SCOPE], {
    data: data.configs ?? [SERVED, UNSERVED],
  });
  queryClient.setQueryData(["get", "/api/models", ORG_SCOPE], {
    data: data.models ?? [SONNET, SYSTEM],
  });
  queryClient.setQueryData(["get", CREDENTIALS_PATH, ORG_SCOPE], {
    data: data.credentials ?? [connectionFixture()],
  });
  queryClient.setQueryData(["get", "/api/model-provider-credentials/registry", ORG_SCOPE], {
    data: [ANTHROPIC],
  });
  const credentialFlags = observerEnabledFlags(queryClient.getQueryCache(), CREDENTIALS_PATH);
  const orgSnapshot = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { acme: ORG_ID },
  });
  const authSnapshot = spyOn(authStore, "getInitialState").mockReturnValue({
    ...authStore.getInitialState(),
    user: { id: ME, email: "me@example.com", emailVerified: true },
  });
  try {
    const Page = page === "settings" ? OrgSettingsModelsPage : MeModelsPage;
    return {
      html: render(<Page />, { queryClient, initialEntries: ["/o/acme/settings/models"] }),
      credentialFlags,
    };
  } finally {
    orgSnapshot.mockRestore();
    authSnapshot.mockRestore();
  }
}

/** The first row (`data-row`) holding `text`, up to the next row. */
function rowOf(html: string, text: string): string {
  const rows = html.split('data-row="true"').slice(1);
  const row = rows.find((candidate) => candidate.includes(text));
  if (row === undefined) throw new Error(`no row holds "${text}"`);
  return row;
}

describe("Settings › Models, for a member who may only read models", () => {
  const { html, credentialFlags } = renderPage("settings", MEMBER);

  it("registers no enabled observer on the connections", () => {
    expect(credentialFlags.filter((enabled) => enabled !== false)).toEqual([]);
  });

  it("reads the default model as text, with no picker and no page deed", () => {
    expect(html).toContain(settingsFr["modelConfigs.default.label"]);
    expect(html).toContain(SONNET.label);
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain("data-page-actions-trigger");
    expect(html).not.toContain('data-page-action="add-model-config"');
  });

  it("lists every configuration with its state, and the instance's models last", () => {
    expect(rowOf(html, "Anthropic")).toContain(settingsFr["modelConfigs.state.active"]);
    expect(rowOf(html, "Mistral")).toContain(settingsFr["modelConfigs.state.connect"]);
    const systemAt = html.indexOf(settingsFr["modelConfigs.system.label"]);
    expect(systemAt).toBeGreaterThan(html.indexOf("Mistral"));
    expect(html).toContain(settingsFr["modelConfigs.state.system"]);
    expect(html).toContain(SYSTEM.label);
  });

  it("says the organization's connection by its state, with no count it cannot read", () => {
    const row = rowOf(html, "Anthropic");
    expect(row).toContain(`· ${settingsFr["modelConfigs.summary.orgConnection"]}`);
    expect(row).not.toContain("1 connexion de l'organisation");
  });

  it("offers no repair to a member who may not connect", () => {
    expect(rowOf(html, "Mistral")).not.toContain(`>${settingsFr["modelConfigs.connect.action"]}<`);
  });
});

describe("Settings › Models, for an administrator", () => {
  const { html, credentialFlags } = renderPage("settings", ADMIN);

  it("reads the connections, so the gate is the permission", () => {
    expect(credentialFlags.length).toBeGreaterThan(0);
    expect(credentialFlags.every((enabled) => enabled === true)).toBe(true);
  });

  it("chooses the default in a picker, and adds a configuration from the page's button", () => {
    expect(html).toContain('role="combobox"');
    expect(html).toContain('data-page-action="add-model-config"');
  });

  it("says under the default picker when the default is no longer served, and not when it is", () => {
    const title = settingsFr["modelConfigs.default.unserved"].replace("{{model}}", SONNET.label);
    // `billed_to` is the server's verdict: nothing serves the default for the organization.
    const { html: unserved } = renderPage("settings", ADMIN, {
      models: [{ ...SONNET, billed_to: null }, SYSTEM],
    });
    expect(unserved).toContain(title);
    expect(unserved).toContain(settingsFr["modelPicker.reason.orgConnectionMissing"]);
    expect(html).not.toContain(title);
  });

  it("offers « Connecter » on a configuration no organization connection serves", () => {
    expect(rowOf(html, "Mistral")).toContain(`>${settingsFr["modelConfigs.connect.action"]}<`);
    expect(rowOf(html, "Anthropic")).not.toContain(
      `>${settingsFr["modelConfigs.connect.action"]}<`,
    );
  });

  it("summarises a configuration on one line, counting the organization's connections", () => {
    const row = rowOf(html, "Anthropic");
    expect(row).toContain("1 modèle");
    expect(row).toContain("1 connexion de l'organisation");
    expect(rowOf(html, "Mistral")).toContain(settingsFr["modelConfigs.summary.noOrgConnection"]);
  });

  const camille = connectionFixture({
    id: "cred_camille",
    config_id: BY_MEMBERS.id,
    owner_type: "user",
    owner_id: "usr_camille",
    owner_name: "Camille",
    allowed_actions: ["delete"],
  });

  it("marks a configuration each member provides, counting the members connected", () => {
    const { html: members } = renderPage("settings", ADMIN, {
      configs: [SERVED, BY_MEMBERS],
      credentials: [connectionFixture(), camille],
    });
    const row = rowOf(members, "OpenAI");
    expect(row).toContain(settingsFr["modelConfigs.side.membersBadge"]);
    expect(row).toContain("3 membres connectés");
    expect(row).toContain(settingsFr["modelConfigs.state.active"]);
    expect(rowOf(members, "Anthropic")).not.toContain(settingsFr["modelConfigs.side.membersBadge"]);
  });

  it("offers the caller « Reconnecter » for their own dead connection", () => {
    const own = connectionFixture({
      id: "cred_own_dead",
      label: "Mon compte",
      authMode: "oauth2",
      config_id: BY_MEMBERS.id,
      owner_type: "user",
      owner_id: ME,
      needs_reconnection: true,
      allowed_actions: ["reconnect", "delete"],
    });
    const { html } = renderPage("settings", ADMIN, {
      configs: [{ ...BY_MEMBERS, own_connection: "needs_reconnection" }],
      credentials: [own],
    });
    const row = rowOf(html, "OpenAI");
    expect(row).toContain(settingsFr["modelConfigs.state.reconnect"]);
    expect(row).toContain(`>${settingsFr["modelConfigs.connect.reconnect"]}<`);
  });

  it("accepts a model of a members' configuration as the default, saying what it cannot serve", () => {
    const gpt = model({
      id: "mdl_gpt",
      label: "GPT",
      config_id: BY_MEMBERS.id,
      is_default: true,
      billed_to: null,
    });
    const { html: members } = renderPage("settings", ADMIN, {
      configs: [SERVED, BY_MEMBERS],
      models: [{ ...SONNET, is_default: false }, gpt],
    });
    expect(members).toContain(settingsFr["modelConfigs.default.membersProvide"]);
    expect(members).not.toContain(settingsFr["modelPicker.reason.membersProvide"]);
  });

  it("says when there is no configuration yet, with the way to add one", () => {
    const empty = renderPage("settings", ADMIN, { configs: [], models: [SYSTEM] }).html;
    expect(empty).toContain(settingsFr["modelConfigs.empty"]);
    expect(empty).toContain(settingsFr["modelConfigs.add.action"]);
  });
});

describe("Moi ici › Mes clés de modèles", () => {
  const configs = [SERVED, BY_MEMBERS];
  const mine = connectionFixture({
    id: "cred_me",
    label: "Ma clé",
    config_id: BY_MEMBERS.id,
    owner_type: "user",
    owner_id: ME,
    owner_name: "Moi",
  });
  const connect = `>${settingsFr["modelConfigs.connect.action"]}<`;

  it("lists every configuration, one the organization provides with nothing to do", () => {
    const { html } = renderPage("me", ADMIN, { configs, credentials: [] });
    const row = rowOf(html, "Anthropic");
    expect(row).toContain(settingsFr["modelConfigs.me.servedByOrg"]);
    expect(row).not.toContain(settingsFr["modelConfigs.state.connect"]);
    expect(row).not.toContain(connect);
    expect(row).not.toContain("Actions de la connexion");
  });

  it("does not call ready a configuration the organization has not connected", () => {
    const missing = { ...SERVED, org_connection: "none" as const };
    const dead = {
      ...SERVED,
      id: "cfg_dead",
      label: "Morte",
      org_connection: "needs_reconnection" as const,
    };
    const { html } = renderPage("me", ADMIN, {
      configs: [missing, dead],
      credentials: [],
    });
    const row = rowOf(html, "Anthropic");
    expect(row).toContain(settingsFr["modelConfigs.me.servedByOrgMissing"]);
    expect(row).toContain(settingsFr["modelConfigs.state.connect"]);
    expect(row).not.toContain(connect);
    const deadRow = rowOf(html, "Morte");
    expect(deadRow).toContain(settingsFr["modelConfigs.me.servedByOrgDead"]);
    expect(deadRow).toContain(settingsFr["modelConfigs.state.reconnect"]);
  });

  it("asks to connect one's own on a configuration each member provides", () => {
    const { html } = renderPage("me", ADMIN, { configs, credentials: [] });
    const row = rowOf(html, "OpenAI");
    expect(row).toContain(settingsFr["modelConfigs.me.servedByNone"]);
    expect(row).toContain(settingsFr["modelConfigs.state.connect"]);
    expect(row).toContain(connect);
  });

  it("names the caller's own connection once they have one, with its menu", () => {
    const { html } = renderPage("me", ADMIN, { configs, credentials: [mine] });
    const row = rowOf(html, "OpenAI");
    expect(row).toContain(
      settingsFr["modelConfigs.me.servedByMine"].replace("{{account}}", "Ma clé"),
    );
    expect(row).toContain("Actions de la connexion « Ma clé »");
    expect(row).not.toContain(connect);
  });

  it("names a subscription by the account it is paired with", () => {
    const subscription = { ...mine, authMode: "oauth2" as const, oauth_email: "moi@example.com" };
    const { html } = renderPage("me", ADMIN, { configs, credentials: [subscription] });
    expect(rowOf(html, "OpenAI")).toContain("Ma connexion · moi@example.com");
  });

  it("says until when the quota of the caller's connection is exhausted", () => {
    const { quota_exhausted, resumes } = exhausted("connection");
    const row = (over: Partial<ModelProviderCredentialInfo>) =>
      rowOf(
        renderPage("me", ADMIN, { configs, credentials: [{ ...mine, ...over }] }).html,
        "OpenAI",
      );
    expect(row({ quota_exhausted })).toContain(`>Quota épuisé jusqu'au ${resumes("à")}<`);
    expect(row({ quota_exhausted })).not.toContain(`>${settingsFr["modelConfigs.state.active"]}<`);
    const past = exhausted("connection", -60_000).quota_exhausted;
    expect(row({ quota_exhausted: past })).not.toContain("Quota épuisé");
    expect(row({ quota_exhausted: past })).toContain(
      `>${settingsFr["modelConfigs.state.active"]}<`,
    );
  });

  it("tells a member who may not connect why, with no way to connect", () => {
    const { html } = renderPage("me", MEMBER, { configs, credentials: [] });
    const row = rowOf(html, "OpenAI");
    expect(row).not.toContain(connect);
    expect(row).not.toContain(settingsFr["modelConfigs.me.servedByNone"]);
    expect(row).toContain(settingsFr["modelConfigs.me.servedByNoneAskAdmin"]);
  });

  it("flags every personal connection left on a configuration the organization provides as unused", () => {
    const leftover = (id: string, label: string) =>
      connectionFixture({
        id,
        label,
        owner_type: "user",
        owner_id: ME,
        owner_name: "Moi",
        allowed_actions: ["delete"],
      });
    const { html } = renderPage("me", ADMIN, {
      configs,
      credentials: [leftover("cred_left", "Ma vieille clé"), leftover("cred_left_2", "Mon compte")],
    });
    const row = rowOf(html, "Anthropic");
    expect(row).toContain(settingsFr["modelConfigs.me.servedByOrg"]);
    expect(row).toContain(settingsFr["modelConfigs.connections.unused"]);
    expect(row).toContain(
      settingsFr["modelConfigs.me.unused_other"].replace(
        "{{labels}}",
        "Ma vieille clé, Mon compte",
      ),
    );
    // One menu for the row, a deletion per leftover (portalled: its trigger is what renders).
    expect(row).toContain("Actions de « Anthropic »");
  });
});

describe("Settings › Models, a configuration whose organization connection is dead", () => {
  const config = { ...SERVED, org_connection: "needs_reconnection" as const };
  const reconnect = settingsFr["modelConfigs.connect.reconnect"];

  it("offers a new connection when the caller cannot read the dead one", () => {
    const { html } = renderPage("settings", ADMIN, { configs: [config], credentials: [] });
    const row = rowOf(html, "Anthropic");
    expect(row).not.toContain(`>${reconnect}<`);
    expect(row).toContain(`>${settingsFr["modelConfigs.connect.action"]}<`);
  });
});

describe("A configuration row, open", () => {
  const noop = () => {};
  const deeds: ConnectionDeeds = {
    onRename: async () => {},
    onReplace: noop,
    onSuspend: noop,
    onDelete: noop,
  };
  const orgKey = connectionFixture({ id: "k1", label: "Clé équipe" });
  const orgSub = connectionFixture({
    id: "k2",
    label: "Compte équipe",
    authMode: "oauth2",
    oauth_email: "team@example.com",
    allowed_actions: ["reconnect", "delete"],
  });
  const deadSub = connectionFixture({
    id: "k3",
    label: "Compte mort",
    authMode: "oauth2",
    needs_reconnection: true,
    allowed_actions: ["reconnect"],
  });
  const readOnly = connectionFixture({ id: "k4", label: "Clé lecture", allowed_actions: [] });
  const member = connectionFixture({
    id: "k5",
    label: "Clé de Camille",
    owner_type: "user",
    owner_id: "usr_camille",
    owner_name: "Camille",
    allowed_actions: ["delete"],
  });

  function renderRow(
    org: ModelProviderCredentialInfo[],
    personal: ModelProviderCredentialInfo[] = [],
    over: { config?: ModelConfigInfo } = {},
  ): string {
    const config = over.config ?? SERVED;
    return render(
      <ModelConfigRow
        config={config}
        provider={ANTHROPIC}
        models={[SONNET]}
        connections={{ org, personal }}
        orgConnectionCount={org.length}
        can={{ writeModels: true, deleteModels: true }}
        open
        onOpenChange={noop}
        onConnect={
          connectChoices(config, [ANTHROPIC], { org: true, personal: false }, []).length > 0
            ? noop
            : undefined
        }
        onChooseModels={noop}
        onOpenModel={noop}
        onRename={async () => {}}
        onEditEndpoint={noop}
        onDelete={noop}
        onChangeProvidedBy={noop}
        connectionDeeds={deeds}
      />,
    );
  }
  const menuOf = (label: string) => `Actions de la connexion « ${label} »`;

  it("offers each connection a menu only where its allowed actions give it something", () => {
    const html = renderRow([orgKey, orgSub, readOnly]);
    expect(html).toContain(menuOf("Clé équipe"));
    expect(html).toContain(menuOf("Compte équipe"));
    expect(html).not.toContain(menuOf("Clé lecture"));
  });

  it("shows the members' connections, by their owner, to the caller who reads them", () => {
    const html = renderRow([orgKey], [member]);
    expect(html).toContain("Camille");
    expect(html).toContain(menuOf("Clé de Camille"));
  });

  it("flags a dead subscription to reconnect", () => {
    const html = renderRow([deadSub], [], {
      config: { ...SERVED, org_connection: "needs_reconnection" },
    });
    expect(html).toContain("Compte mort");
    expect(html).toContain(`>${settingsFr["modelConfigs.connect.reconnect"]}<`);
  });

  it("numbers the connections in service in the order they are tried, and says the rule", () => {
    const html = renderRow([
      { ...orgSub, serving_rank: 1 },
      { ...orgKey, serving_rank: 2 },
      { ...readOnly, suspended: true, serving_rank: null },
    ]);
    expect(html).toContain(settingsFr["modelConfigs.connections.order"]);
    expect(html).toContain('title="Essayée en position 1"');
    expect(html).toContain('title="Essayée en position 2"');
    expect(html).not.toContain('title="Essayée en position 3"');
    expect(html).toContain(`>${settingsFr["modelConfigs.state.suspended"]}<`);
  });

  it("says until when a connection's quota is exhausted, whole or for one model", async () => {
    const whole = exhausted("connection");
    const one = exhausted("model");
    const active = `>${settingsFr["modelConfigs.connections.active"]}<`;
    const row = ({ quota_exhausted }: typeof whole) =>
      rowOf(renderRow([{ ...orgKey, label: "Clé épuisée", quota_exhausted }]), "Clé épuisée");

    expect(row(whole)).toContain(`>Quota épuisé jusqu'au ${whole.resumes("à")}<`);
    expect(row(whole)).not.toContain(active);
    expect(row(one)).toContain(`>Quota épuisé pour un modèle jusqu'au ${one.resumes("à")}<`);
    expect(row(one)).not.toContain(active);

    await i18nModule.default.changeLanguage("en");
    try {
      expect(row(whole)).toContain(`>Quota exhausted until ${whole.resumes("at")}<`);
      expect(row(one)).toContain(`>Quota exhausted for one model until ${one.resumes("at")}<`);
    } finally {
      await i18nModule.default.changeLanguage("fr");
    }
  });

  it("reads as active again once the time of its quota has come", () => {
    const { quota_exhausted } = exhausted("connection", -60_000);
    const html = renderRow([{ ...orgKey, quota_exhausted }]);
    expect(html).not.toContain("Quota épuisé");
    expect(html).toContain(`>${settingsFr["modelConfigs.connections.active"]}<`);
  });

  it("says no order where a single connection serves", () => {
    expect(renderRow([orgKey])).not.toContain(settingsFr["modelConfigs.connections.order"]);
  });

  it("warns that subscriptions alone do not serve remote runs nor API keys", () => {
    expect(renderRow([orgSub])).toContain(settingsFr["modelConfigs.connections.onlySubscriptions"]);
    expect(renderRow([orgSub, orgKey])).not.toContain(
      settingsFr["modelConfigs.connections.onlySubscriptions"],
    );
  });

  it("says when the organization has no connection", () => {
    const html = renderRow([], [], { config: { ...SERVED, org_connection: "none" } });
    expect(html).toContain(settingsFr["modelConfigs.connections.noOrg"]);
  });

  it("says a members' configuration serves each member alone, with no organization alert", () => {
    const html = renderRow([], [member], { config: BY_MEMBERS });
    expect(html).toContain(settingsFr["modelConfigs.connections.membersHint"]);
    expect(html).not.toContain(settingsFr["modelConfigs.connections.noOrg"]);
    expect(html).not.toContain(settingsFr["modelConfigs.connections.unused"]);
  });

  it("flags a member's connection left on an organization configuration as unused", () => {
    expect(renderRow([orgKey], [member])).toContain(settingsFr["modelConfigs.connections.unused"]);
  });
});
