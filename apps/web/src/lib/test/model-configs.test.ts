// SPDX-License-Identifier: Apache-2.0

/**
 * Model configurations read off the wire, and every body the models pages send: pinned here
 * because the typed client checks shapes, not values.
 */

import { describe, expect, it } from "bun:test";
import { ApiError } from "../../api/errors.ts";
import type { ProviderRegistryEntry } from "../../hooks/use-model-provider-credentials.ts";
import { orgModelFixture as model } from "../../test/org-model-fixture.ts";
import { connectionFixture, modelConfigFixture } from "../../test/model-config-fixtures.ts";
import {
  configState,
  configUpdateBody,
  connectChoices,
  connectionBody,
  connectionLabelBody,
  connectionSuspendBody,
  connectionTestBody,
  connectionsOfConfig,
  createConfigBody,
  defaultModelGroups,
  isSystemModel,
  keyUpdateBody,
  modelsOfConfig,
  onlySubscriptions,
  connectionSummary,
  personalServing,
  providedByRefusalOf,
  repairableConnections,
  seedModelsBody,
  servingPlaces,
  systemModels,
} from "../model-configs.ts";

const entry = (over: Partial<ProviderRegistryEntry>) =>
  ({
    providerId: "anthropic",
    displayName: "Anthropic",
    authMode: "api_key",
    baseUrlOverridable: false,
    ...over,
  }) as ProviderRegistryEntry;
const ANTHROPIC = entry({});
const CLAUDE_CODE = entry({
  providerId: "claude-code",
  displayName: "Claude Code",
  authMode: "oauth2",
});
const GATEWAY = entry({ providerId: "openai-compatible", baseUrlOverridable: true });

describe("the models of a configuration", () => {
  const own = model({ id: "m1", config_id: "cfg_1" });
  const off = model({ id: "m2", config_id: "cfg_1", enabled: false });
  const other = model({ id: "m3", config_id: "cfg_2" });
  const builtIn = model({ id: "s1", config_id: null, source: "built-in" });
  const alias = model({ id: "a1", config_id: null, aliased: true });

  it("keeps its own, switched-off ones included", () => {
    expect(modelsOfConfig([own, off, other, builtIn], "cfg_1").map((m) => m.id)).toEqual([
      "m1",
      "m2",
    ]);
  });

  it("leaves built-in models and managed aliases to the instance", () => {
    expect(isSystemModel(builtIn)).toBe(true);
    expect(isSystemModel(alias)).toBe(true);
    expect(systemModels([own, builtIn, alias]).map((m) => m.id)).toEqual(["s1", "a1"]);
  });
});

describe("configState", () => {
  it("is active with a live organization connection", () => {
    expect(configState(modelConfigFixture(), [])).toBe("active");
  });

  it("asks to reconnect when the organization's connections are dead", () => {
    expect(configState(modelConfigFixture({ org_connection: "needs_reconnection" }), [])).toBe(
      "reconnect",
    );
  });

  it("is suspended when every organization connection is set aside", () => {
    expect(configState(modelConfigFixture({ org_connection: "suspended" }), [])).toBe("suspended");
  });

  it("is to connect without an organization connection, whatever members hold", () => {
    const member = connectionFixture({ owner_type: "user", owner_id: "u1" });
    expect(configState(modelConfigFixture({ org_connection: "none" }), [member])).toBe("connect");
  });

  describe("provided by members", () => {
    const members = modelConfigFixture({
      provided_by: "members",
      org_connection: "none",
      own_connection: "none",
      personal_connection_count: 2,
    });
    const live = connectionFixture({ owner_type: "user", owner_id: "u2" });
    const dead = { ...live, needs_reconnection: true };

    it("is active once a member's connection the caller reads is live", () => {
      expect(configState(members, [dead, live])).toBe("active");
      expect(configState(members, [])).toBe("connect");
    });

    it("is not active when the members' connections are all dead, whatever their count", () => {
      expect(configState(members, [dead])).toBe("connect");
    });

    it("follows the caller's own connection first", () => {
      expect(configState({ ...members, own_connection: "active" }, [])).toBe("active");
      expect(configState({ ...members, own_connection: "needs_reconnection" }, [live])).toBe(
        "reconnect",
      );
    });
  });
});

describe("the connections of a configuration", () => {
  const org = connectionFixture();
  const sub = connectionFixture({ id: "c2", authMode: "oauth2" });
  const member = connectionFixture({ id: "c3", owner_type: "user", owner_id: "u1" });
  const elsewhere = connectionFixture({ id: "c4", config_id: "cfg_2" });

  it("splits the organization's from members'", () => {
    const split = connectionsOfConfig([org, sub, member, elsewhere], "cfg_1");
    expect(split.org.map((c) => c.id)).toEqual(["cred_org", "c2"]);
    expect(split.personal.map((c) => c.id)).toEqual(["c3"]);
  });

  it("warns when the organization connects only subscriptions", () => {
    expect(onlySubscriptions([sub])).toBe(true);
    expect(onlySubscriptions([sub, org])).toBe(false);
    expect(onlySubscriptions([])).toBe(false);
  });
});

describe("connectionSummary", () => {
  const org = modelConfigFixture();
  const members = modelConfigFixture({ provided_by: "members", org_connection: "none" });

  it("counts the organization's connections the caller reads", () => {
    expect(connectionSummary(org, 2)).toEqual({
      key: "modelConfigs.summary.orgConnections",
      count: 2,
    });
    expect(connectionSummary({ ...org, org_connection: "needs_reconnection" }, 1)).toEqual({
      key: "modelConfigs.summary.orgConnections",
      count: 1,
    });
  });

  it("says the state alone when the caller cannot read them", () => {
    expect(connectionSummary(org, null)).toEqual({ key: "modelConfigs.summary.orgConnection" });
    expect(connectionSummary(org, 0)).toEqual({ key: "modelConfigs.summary.orgConnection" });
  });

  it("says there is none, whatever the count", () => {
    const none = { ...org, org_connection: "none" as const };
    expect(connectionSummary(none, null)).toEqual({ key: "modelConfigs.summary.noOrgConnection" });
    expect(connectionSummary(none, 0)).toEqual({ key: "modelConfigs.summary.noOrgConnection" });
  });

  it("counts the members connected, only when the caller may count them", () => {
    expect(connectionSummary({ ...members, personal_connection_count: 4 }, null)).toEqual({
      key: "modelConfigs.summary.membersConnected",
      count: 4,
    });
    expect(connectionSummary({ ...members, personal_connection_count: null }, null)).toBeNull();
  });
});

describe("connectChoices", () => {
  const config = modelConfigFixture();
  const registry = [ANTHROPIC, CLAUDE_CODE];

  it("offers the organization's connection only, by kind of secret, where it provides", () => {
    expect(
      connectChoices(config, registry, { org: true, personal: true }, []).map((c) => [
        c.owner,
        c.provider.providerId,
      ]),
    ).toEqual([
      ["org", "anthropic"],
      ["org", "claude-code"],
    ]);
    expect(connectChoices(config, registry, { org: false, personal: true }, [])).toEqual([]);
  });

  it("offers the caller's own connection only, where each member provides", () => {
    const members = { ...config, provided_by: "members" as const };
    expect(
      connectChoices(members, registry, { org: true, personal: true }, []).map((c) => [
        c.owner,
        c.provider.providerId,
      ]),
    ).toEqual([
      ["user", "anthropic"],
      ["user", "claude-code"],
    ]);
    expect(connectChoices(members, registry, { org: true, personal: false }, [])).toEqual([]);
  });

  it("offers no personal connection where the caller already has one in the configuration", () => {
    const members = { ...config, provided_by: "members" as const };
    const owners = (own: { config_id: string }[]) =>
      connectChoices(members, registry, { org: true, personal: true }, own).map((c) => c.owner);
    expect(owners([{ config_id: config.id }])).toEqual([]);
    expect(owners([{ config_id: "cfg_other" }])).toContain("user");
  });

  it("skips a kind of secret the registry does not know", () => {
    expect(connectChoices(config, [ANTHROPIC], { org: true, personal: false }, [])).toHaveLength(1);
  });
});

describe("the request bodies", () => {
  it("creates a catalog configuration with no endpoint, and its label only when typed", () => {
    expect(
      createConfigBody({
        provider: ANTHROPIC,
        label: "  ",
        baseUrl: "https://ignored",
        providedBy: "members",
      }),
    ).toEqual({ providerId: "anthropic", provided_by: "members" });
  });

  it("creates a gateway with its endpoint and its label, trimmed", () => {
    expect(
      createConfigBody({
        provider: GATEWAY,
        label: " Ollama ",
        baseUrl: " http://localhost:11434 ",
        providedBy: "organization",
      }),
    ).toEqual({
      providerId: "openai-compatible",
      label: "Ollama",
      base_url: "http://localhost:11434",
      provided_by: "organization",
    });
  });

  it("changes one field of a configuration at a time", () => {
    expect(configUpdateBody({ baseUrl: " http://h " })).toEqual({ base_url: "http://h" });
    expect(configUpdateBody({ label: " Équipe " })).toEqual({ label: "Équipe" });
    expect(configUpdateBody({ providedBy: "members" })).toEqual({ provided_by: "members" });
  });

  it("connects an API key to its configuration, owned as asked", () => {
    expect(
      connectionBody({
        providerId: "anthropic",
        configId: "cfg_1",
        apiKey: " sk-test ",
        ownerType: "user",
      }),
    ).toEqual({
      providerId: "anthropic",
      api_key: "sk-test",
      config_id: "cfg_1",
      owner_type: "user",
    });
  });

  it("suspends or resumes a connection alone", () => {
    expect(connectionSuspendBody(true)).toEqual({ suspended: true });
    expect(connectionSuspendBody(false)).toEqual({ suspended: false });
  });

  it("changes a key alone", () => {
    expect(keyUpdateBody(" sk-new ")).toEqual({ api_key: "sk-new" });
  });

  it("seeds the onboarding's models into the configuration", () => {
    expect(seedModelsBody("cfg_1", ["a", "b"])).toEqual({
      config_id: "cfg_1",
      model_ids: ["a", "b"],
    });
  });
});

describe("defaultModelGroups", () => {
  const served = modelConfigFixture();
  const unserved = modelConfigFixture({ id: "cfg_2", label: "Mistral", org_connection: "none" });
  const dead = modelConfigFixture({
    id: "cfg_3",
    label: "Groq",
    org_connection: "needs_reconnection",
  });
  // `billed_to` is the server's answer: "org" exactly when an organization connection serves it.
  const sonnet = model({ id: "m1", config_id: "cfg_1", is_default: true, billed_to: "org" });
  const off = model({ id: "m2", config_id: "cfg_1", enabled: false, billed_to: "org" });
  const mistral = model({ id: "m3", config_id: "cfg_2", billed_to: null });
  const groq = model({ id: "m4", config_id: "cfg_3", billed_to: null, needs_reconnection: true });
  const builtIn = model({ id: "s1", config_id: null, source: "built-in", billed_to: "system" });
  const configs = [served, unserved, dead];
  const groups = defaultModelGroups([sonnet, off, mistral, groq, builtIn], configs);

  it("groups as the other pickers do: by configuration name, the instance's last", () => {
    expect(groups.map((g) => [g.kind, g.name])).toEqual([
      ["org", "Anthropic"],
      ["org", "Groq"],
      ["org", "Mistral"],
      ["system", null],
    ]);
  });

  it("leaves out a switched-off model, marks the default", () => {
    expect(groups[0]!.entries).toEqual([
      { model: { ...sonnet, billed_to: "org" }, isDefault: true, blocked: null },
    ]);
  });

  it("keeps a switched-off model that is the current default, greyed", () => {
    const [group] = defaultModelGroups([{ ...off, is_default: true }], configs);
    expect(group!.entries[0]!.blocked).toBe("disabled");
  });

  it("greys a model the server says no organization connection serves, with its reason", () => {
    const reasons = Object.fromEntries(
      groups.flatMap((g) => g.entries).map((e) => [e.model.id, e.blocked]),
    );
    expect(reasons).toMatchObject({
      m1: null,
      m3: "orgConnectionMissing",
      m4: "orgUnavailable",
      s1: null,
    });
  });

  it("decides per model from its own billed_to, not from its configuration's state", () => {
    const sibling = model({ id: "m5", config_id: "cfg_1", billed_to: null });
    const [group] = defaultModelGroups([sonnet, sibling], [served]);
    expect(group!.entries.map((e) => [e.model.id, e.blocked])).toEqual([
      ["m1", null],
      ["m5", "orgConnectionMissing"],
    ]);
  });

  it("does not take a model the caller pays for as served by the organization", () => {
    const mine = model({ id: "m7", config_id: "cfg_1", billed_to: "user" });
    const [group] = defaultModelGroups([mine], [served]);
    expect(group!.entries[0]!.model.billed_to).toBeNull();
    expect(group!.entries[0]!.blocked).not.toBeNull();
  });

  it("offers a model of a configuration its members provide, whatever the caller holds", () => {
    const members = modelConfigFixture({
      id: "cfg_m",
      label: "OpenAI",
      provided_by: "members",
      org_connection: "none",
    });
    const gpt = model({ id: "m6", config_id: "cfg_m", billed_to: null });
    const [group] = defaultModelGroups([gpt], [members]);
    expect(group).toMatchObject({
      key: "members:cfg_m",
      kind: "personal",
      name: "OpenAI",
      needs: null,
    });
    expect(group!.entries[0]!.blocked).toBeNull();
  });
});

describe("personalServing", () => {
  const NOW = Date.parse("2026-11-21T12:00:00Z");
  const members = modelConfigFixture({ provided_by: "members", org_connection: "none" });
  const mine = connectionFixture({ id: "c_me", owner_type: "user", owner_id: "u1" });

  it("provided by the organization: nothing to do, every personal connection left there unused", () => {
    const org = modelConfigFixture();
    const other = { ...mine, id: "c_me_2" };
    expect(personalServing(org, [], NOW)).toEqual({ by: "org", state: "active", unused: [] });
    expect(personalServing(org, [mine, other], NOW)).toEqual({
      by: "org",
      state: "active",
      unused: [mine, other],
    });
  });

  it("provided by the organization: carries the state of its connection", () => {
    expect(personalServing(modelConfigFixture({ org_connection: "none" }), [], NOW)).toMatchObject({
      by: "org",
      state: "connect",
    });
    expect(
      personalServing(modelConfigFixture({ org_connection: "needs_reconnection" }), [], NOW),
    ).toMatchObject({ by: "org", state: "reconnect" });
  });

  it("names the caller's own live connection", () => {
    expect(personalServing(members, [mine], NOW)).toEqual({
      by: "mine",
      connection: mine,
      state: "active",
    });
  });

  it("asks to reconnect the caller's dead connection", () => {
    const dead = { ...mine, needs_reconnection: true };
    expect(personalServing(members, [dead], NOW)).toMatchObject({ by: "mine", state: "reconnect" });
  });

  it("asks to connect when the caller has none", () => {
    expect(personalServing(members, [], NOW)).toEqual({ by: "none" });
  });

  it("skips the caller's suspended connection for their next one, as the server does", () => {
    const suspended = { ...mine, suspended: true };
    const next = { ...mine, id: "c_next" };
    expect(personalServing(members, [suspended, next], NOW)).toMatchObject({
      connection: next,
      state: "active",
    });
    expect(personalServing(members, [suspended], NOW)).toEqual({
      by: "mine",
      connection: suspended,
      state: "suspended",
    });
  });

  it("skips the caller's connection whose quota is exhausted while another serves, as the server does", () => {
    const quota = (scope: "connection" | "model", at = NOW + 1) => ({
      quota_exhausted: { until: new Date(at).toISOString(), scope },
    });
    const next = { ...mine, id: "c_next" };
    const servedBy = (...own: (typeof mine)[]) => {
      const serving = personalServing(members, own, NOW);
      return serving.by === "mine" ? [serving.connection.id, serving.state] : serving.by;
    };

    expect(servedBy({ ...mine, ...quota("connection") }, next)).toEqual(["c_next", "active"]);
    // Its other models still serve, or its time has come.
    expect(servedBy({ ...mine, ...quota("model") }, next)).toEqual(["c_me", "active"]);
    expect(servedBy({ ...mine, ...quota("connection", NOW) }, next)).toEqual(["c_me", "active"]);
    // Every one exhausted: the first is still tried.
    expect(
      servedBy({ ...mine, ...quota("connection") }, { ...next, ...quota("connection") }),
    ).toEqual(["c_me", "active"]);
  });

  it("prefers a live subscription over a key, as the server does", () => {
    const key = { ...mine, id: "c_key" };
    const subscription = { ...mine, id: "c_sub", authMode: "oauth2" as const };
    const result = personalServing(members, [key, subscription], NOW);
    expect(result).toMatchObject({ by: "mine", connection: { id: "c_sub" } });
  });

  it("ignores the caller's connection of another configuration", () => {
    expect(personalServing(members, [{ ...mine, config_id: "cfg_2" }], NOW).by).toBe("none");
  });
});

describe("providedByRefusalOf", () => {
  const refusal = (code: string, details?: Record<string, unknown>) =>
    new ApiError(code, "refused", 409, undefined, details);

  it("counts the connections of the side being left", () => {
    const err = refusal("model_config_has_connections", { connection_count: 4 });
    expect(providedByRefusalOf(err, "organization")).toEqual({
      key: "modelConfigs.side.refused.memberConnections",
      count: 4,
    });
    expect(providedByRefusalOf(err, "members")).toEqual({
      key: "modelConfigs.side.refused.orgConnections",
      count: 4,
    });
  });

  it("counts the aliases", () => {
    expect(
      providedByRefusalOf(refusal("model_config_holds_aliases", { alias_count: 2 }), "members"),
    ).toEqual({ key: "modelConfigs.side.refused.aliases", count: 2 });
  });

  it("is null for any other failure, or a refusal without its count", () => {
    expect(providedByRefusalOf(refusal("model_config_has_connections"), "members")).toBeNull();
    expect(providedByRefusalOf(new ApiError("forbidden", "no", 403), "members")).toBeNull();
    expect(providedByRefusalOf(new Error("boom"), "members")).toBeNull();
  });
});

describe("repairableConnections", () => {
  const dead = connectionFixture({ id: "dead", needs_reconnection: true });
  const deadSub = connectionFixture({
    id: "dead_sub",
    authMode: "oauth2",
    needs_reconnection: true,
    allowed_actions: ["reconnect", "delete"],
  });
  const live = connectionFixture({ id: "live" });
  const deadNoRight = connectionFixture({
    id: "dead_ro",
    needs_reconnection: true,
    allowed_actions: [],
  });

  it("keeps the dead connections the caller may repair, by the action their kind needs", () => {
    expect(repairableConnections([dead, deadSub, live, deadNoRight]).map((c) => c.id)).toEqual([
      "dead",
      "dead_sub",
    ]);
  });

  it("does not take « edit » for a subscription's repair", () => {
    const sub = { ...deadSub, allowed_actions: ["edit" as const] };
    expect(repairableConnections([sub])).toEqual([]);
  });
});

describe("connectionLabelBody", () => {
  it("sends the label alone, trimmed", () => {
    expect(connectionLabelBody("  Ma clé  ")).toEqual({ label: "Ma clé" });
  });
});

describe("connectionTestBody", () => {
  it("tries the typed key against the configuration, trimmed", () => {
    expect(
      connectionTestBody({
        providerId: "openai-compatible",
        configId: "cfg_1",
        apiKey: "  sk-test ",
        credentialId: null,
      }),
    ).toEqual({ providerId: "openai-compatible", config_id: "cfg_1", api_key: "sk-test" });
  });

  it("names the stored connection, with no key, when none is typed", () => {
    expect(
      connectionTestBody({
        providerId: "anthropic",
        configId: "cfg_1",
        apiKey: "   ",
        credentialId: "cred_1",
      }),
    ).toEqual({ providerId: "anthropic", config_id: "cfg_1", credentialId: "cred_1" });
  });
});

describe("servingPlaces", () => {
  const key = (id: string, over: Partial<Parameters<typeof connectionFixture>[0]> = {}) =>
    connectionFixture({ id, ...over });

  it("shows the server's rank of each connection in service", () => {
    expect([
      ...servingPlaces([
        key("a", { serving_rank: 1 }),
        key("b", { serving_rank: 2 }),
        key("c", { serving_rank: 3 }),
      ]),
    ]).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
  });

  it("gives no place to a connection with no serving rank", () => {
    const places = servingPlaces([
      key("a", { serving_rank: null }),
      key("b", { serving_rank: 1 }),
      key("c", { serving_rank: null }),
      key("d", { serving_rank: 2 }),
    ]);
    expect([...places]).toEqual([
      ["b", 1],
      ["d", 2],
    ]);
  });

  it("numbers nothing where a single connection is in service", () => {
    expect(servingPlaces([key("a"), key("b", { serving_rank: null })]).size).toBe(0);
  });

  it("orders each member's own connections apart", () => {
    const of = (id: string, owner: string, rank: number) =>
      key(id, { owner_type: "user", owner_id: owner, serving_rank: rank });
    const places = servingPlaces([of("a1", "u1", 1), of("b1", "u2", 1), of("a2", "u1", 2)]);
    expect([...places]).toEqual([
      ["a1", 1],
      ["a2", 2],
    ]);
  });
});
