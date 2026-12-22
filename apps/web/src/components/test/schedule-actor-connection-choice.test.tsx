// SPDX-License-Identifier: Apache-2.0

/**
 * A schedule that runs as someone else: the viewer's pickers are not shown, and
 * a refused save offers the refusal's own candidates — the actor's connections —
 * as boxes. Why each was refused is the form-level list's to say, not repeated here.
 * "No connection" names none of the actor's connections, so it is a box of its own for every
 * integration the agent does not require.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { $api } from "../../api/client.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import type { ConnectionChoice } from "../../lib/connection-choice.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import type { components } from "../../api/schema";
import { ScheduleActorConnectionChoice } from "../schedule-actor-connection-choice.tsx";
import { sharedChoices } from "../schedule-shared-choices.ts";
import { elementsByTestId, type TestIdProps } from "../../test/testid-walker.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const GMAIL = "@acme/gmail";
const NOTION = "@acme/notion";
const SLACK = "@acme/slack";

const CHOICES: ConnectionChoice[] = [
  {
    integrationId: GMAIL,
    code: "must_choose_connection",
    candidates: [
      {
        id: "c_work",
        label: "Travail",
        account_id: "bob@acme.test",
        owned_by_actor: true,
        needs_reconnection: false,
        scopes_granted: [],
        missing_scopes: [],
        extra_scopes: [],
      },
      {
        id: "c_team",
        label: "Équipe",
        account_id: "team@acme.test",
        owned_by_actor: false,
        needs_reconnection: true,
        scopes_granted: [],
        missing_scopes: [],
        extra_scopes: [],
      },
    ],
  },
  { integrationId: NOTION, code: "override_connection_unavailable", candidates: [] },
];

/** Both declared and required: nothing beyond the refusals' own controls. */
const REQUIRED = [
  { id: GMAIL, required: true },
  { id: NOTION, required: true },
];

function Choice({
  props,
  onItems,
}: {
  props: Parameters<typeof ScheduleActorConnectionChoice>[0];
  onItems: (items: Map<string, TestIdProps>) => void;
}) {
  onItems(elementsByTestId(ScheduleActorConnectionChoice(props)));
  return null;
}

/** The boxes of the section, by test id, with their props. */
function itemsOf(
  value: Record<string, string[]>,
  integrations: { id: string; required?: boolean }[] = REQUIRED,
  choices: readonly ConnectionChoice[] = CHOICES,
): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  render(
    <Choice
      props={{ choices, integrations, value, onChange: () => {} }}
      onItems={(found) => (items = found)}
    />,
  );
  return items;
}

function renderChoice(
  value: Record<string, string[]>,
  integrations: { id: string; required?: boolean }[] = REQUIRED,
): string {
  return render(
    <ScheduleActorConnectionChoice
      choices={CHOICES}
      integrations={integrations}
      value={value}
      onChange={() => {}}
    />,
  );
}

describe("ScheduleActorConnectionChoice", () => {
  it("says connections are resolved for the actor, even with nothing refused", () => {
    const html = render(
      <ScheduleActorConnectionChoice
        choices={[]}
        integrations={[]}
        value={{}}
        onChange={() => {}}
      />,
    );
    expect(html).toContain(i18n.t("agents:schedule.connectionOverrides.otherActor"));
  });

  it("leaves that sentence out where the form has just named the identity", () => {
    const html = render(
      <ScheduleActorConnectionChoice
        choices={[]}
        integrations={[]}
        value={{}}
        onChange={() => {}}
        showContext={false}
      />,
    );
    expect(html).not.toContain(i18n.t("agents:schedule.connectionOverrides.otherActor"));
  });

  it("offers the actor's candidates, flagging a shared one and a dead one", () => {
    const items = itemsOf({ [NOTION]: ["gone"] });
    expect(items.has("sched-choice-pick-option-c_work")).toBe(true);
    expect(items.has("sched-choice-pick-option-c_team")).toBe(true);
    const html = renderChoice({});
    expect(html).toContain("Travail");
    expect(html).toContain("bob@acme.test");
    expect(html).toContain(
      [
        "team@acme.test",
        i18n.t("agents:schedule.connectionOverrides.sharedByOther"),
        i18n.t("agents:schedule.connectionOverrides.needsReconnection"),
      ].join(" · "),
    );
    // No candidates travel with an unreachable pick: the way out is clearing it.
    expect(renderChoice({ [NOTION]: ["gone"] })).toContain(
      i18n.t("agents:connectionOverrides.clearChoice"),
    );
  });

  it("leaves the refusal reasons to the form-level list", () => {
    const html = renderChoice({});
    expect(html).not.toContain(i18n.t("agents:schedule.connectionOverrides.choiceTitle"));
    expect(html).not.toContain(i18n.t("agents:schedule.connectionOverrides.unavailable"));
    expect(html).not.toContain('role="alert"');
  });

  it("names each integration by its display name, never by its package id's mono line", () => {
    expect(renderChoice({})).not.toContain("font-mono");
  });

  it("leaves a refused save's broader candidate out where the integration refuses it", () => {
    const [gmail] = CHOICES;
    const [work, team] = gmail!.candidates;
    const choices = [{ ...gmail!, candidates: [work!, { ...team!, extra_scopes: ["send"] }] }];
    const offered = (refuses: boolean) => {
      const queryClient = new QueryClient();
      queryClient.setQueryData(
        $api.queryOptions("get", "/api/integrations/{packageId}", {
          params: {
            path: { packageId: GMAIL },
            header: { "X-Org-Id": undefined, "X-Space-Id": undefined },
          },
        }).queryKey,
        {
          manifest: {},
          auths: [],
          refuse_broader_connections: refuses,
          organization: { refuse_broader_connections: false },
        },
      );
      const html = render(
        <ScheduleActorConnectionChoice
          choices={choices}
          integrations={REQUIRED}
          value={{}}
          onChange={() => {}}
        />,
        { queryClient },
      );
      return html.includes("sched-choice-pick-option-c_team");
    };
    expect(offered(false)).toBe(true);
    expect(offered(true)).toBe(false);
  });

  it("lets a picked dead connection be unticked, but not a fresh one ticked", () => {
    expect(itemsOf({}).get("sched-choice-pick-option-c_team")?.disabled).toBe(true);
    expect(itemsOf({ [GMAIL]: ["c_team"] }).get("sched-choice-pick-option-c_team")?.disabled).toBe(
      false,
    );
  });

  it("shows a stored pick nothing refused, read-only and clearable", () => {
    const html = render(
      <ScheduleActorConnectionChoice
        choices={[]}
        integrations={[]}
        value={{ "@acme/slack": ["c_private"] }}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("schedule-actor-stored-@acme/slack");
    expect(html).toContain(i18n.t("agents:schedule.connectionOverrides.privateConnection"));
    expect(html).not.toContain("c_private");
    expect(html).toContain(i18n.t("agents:connectionOverrides.clearChoice"));
  });

  it("offers 'no connection' for each integration the agent does not require, refused or not", () => {
    const items = itemsOf({}, [{ id: GMAIL }, { id: NOTION, required: true }, { id: SLACK }]);
    // Under the candidates of a refused optional integration, and on its own row otherwise.
    expect(items.has(`sched-choice-pick-none-${GMAIL}`)).toBe(true);
    expect(items.has(`sched-choice-pick-none-${SLACK}`)).toBe(true);
    // Control: never for one the agent requires.
    expect(items.has(`sched-choice-pick-none-${NOTION}`)).toBe(false);
  });

  it("says no choice is the actor's resolution only where nothing was refused", () => {
    // A refusal says that resolution decides nothing: there no choice is no answer.
    const inherit = i18n.t("agents:schedule.connectionOverrides.inheritActor");
    const html = renderChoice({}, [{ id: GMAIL }, { id: SLACK }]);
    expect(html.split(inherit).length - 1).toBe(1);
    expect(html.indexOf(inherit)).toBeGreaterThan(html.indexOf(`schedule-actor-none-${SLACK}`));
    // Once « Aucune connexion » is ticked, it is the choice.
    expect(renderChoice({ [SLACK]: [] }, [{ id: SLACK }])).not.toContain(inherit);
  });

  it("writes « Aucune connexion » as [] and unticks it back to no choice", () => {
    const written: Array<[string, string[] | null]> = [];
    let items = new Map<string, TestIdProps>();
    const probe = (value: Record<string, string[]>) =>
      render(
        <Choice
          props={{
            choices: CHOICES,
            integrations: [{ id: GMAIL }, { id: SLACK }],
            value,
            onChange: (id, next) => written.push([id, next]),
          }}
          onItems={(found) => (items = found)}
        />,
      );
    const toggle = (id: string, checked: boolean) =>
      (items.get(id)?.onCheckedChange as (checked: boolean) => void)(checked);
    probe({});
    toggle(`sched-choice-pick-none-${SLACK}`, true);
    toggle("sched-choice-pick-option-c_work", true);
    probe({ [SLACK]: [], [GMAIL]: ["c_work"] });
    toggle(`sched-choice-pick-none-${SLACK}`, false);
    // Unticking the last box is no choice at this layer, never « no connection ».
    toggle("sched-choice-pick-option-c_work", false);
    expect(written).toEqual([
      [SLACK, []],
      [GMAIL, ["c_work"]],
      [SLACK, null],
      [GMAIL, null],
    ]);
  });

  it("shows a stored 'no connection' as ticked", () => {
    const none = (value: Record<string, string[]>) =>
      itemsOf(value, [{ id: SLACK }]).get(`sched-choice-pick-none-${SLACK}`);
    expect(none({ [SLACK]: [] })).toMatchObject({ checked: true });
    expect(none({})).toMatchObject({ checked: false });
  });

  it("lets a stored 'no connection' on a required integration be cleared", () => {
    const html = render(
      <ScheduleActorConnectionChoice
        choices={[{ integrationId: GMAIL, code: "required_integration_unbound", candidates: [] }]}
        integrations={[{ id: GMAIL, required: true }]}
        value={{ [GMAIL]: [] }}
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain(`sched-choice-pick-none-${GMAIL}`);
    expect(html).toContain(i18n.t("agents:connectionOverrides.clearChoice"));
  });
});

// ─── sharedChoices: what a viewer may offer another actor ───────────────────

type Readiness = components["schemas"]["AgentConnectionReadiness"]["integrations"][number];
type Cand = Readiness["resolution"]["candidates"][number];

function cand(id: string, over: Partial<Cand> = {}): Cand {
  return {
    id,
    auth_key: "oauth",
    account_id: `${id}@acme.test`,
    label: id,
    owner_user_id: "usr_other",
    owner_end_user_id: null,
    owner_name: null,
    scopes_granted: [],
    scope: "org",
    spaceId: null,
    shared_here: true,
    origin_space_id: null,
    needs_reconnection: false,
    missing_scopes: [],
    scope_fit: "unjudged",
    extra_scopes: [],
    is_own: false,
    allowed_actions: [],
    ...over,
  };
}

function entry(
  candidates: Cand[],
  over: Partial<Readiness> = {},
  resolution: Partial<Readiness["resolution"]> = {},
): Readiness {
  return {
    integration_package_id: GMAIL,
    required: false,
    run_blocking: false,
    inert: false,
    connection_required: true,
    resolution: {
      source: null,
      level: null,
      error_code: null,
      warning: null,
      resolved_connection_ids: [],
      resolved_missing_scopes: [],
      admin_pinned_connection_ids: null,
      member_pinned_connection_ids: null,
      org_default_connection_ids: null,
      org_default_enforced: false,
      additional_connections_allowed: false,
      can_add_connection: true,
      candidates,
      ...resolution,
    },
    ...over,
  };
}

const ACTOR = { userId: "usr_bob" };
const ids = (entries: Readiness[], picks: Record<string, string[]> = {}) =>
  sharedChoices(entries, ACTOR, picks).flatMap((g) => g.candidates.map((c) => c.id));

describe("sharedChoices", () => {
  it("offers only the connections shared in this space", () => {
    expect(ids([entry([cand("a"), cand("b", { shared_here: false })])])).toEqual(["a"]);
  });

  it("leaves out the connections an admin pin or enforced default locks", () => {
    const pinned = entry(
      [cand("a"), cand("b")],
      {},
      { admin_pinned_connection_ids: ["a"], additional_connections_allowed: true },
    );
    expect(ids([pinned])).toEqual(["b"]);
  });

  it("leaves out a connection needing reconnection", () => {
    expect(ids([entry([cand("a"), cand("b", { needs_reconnection: true })])])).toEqual(["a"]);
  });

  it("leaves out a connection missing scopes", () => {
    expect(ids([entry([cand("a"), cand("b", { missing_scopes: ["mail.send"] })])])).toEqual(["a"]);
  });

  it("marks a connection broader than the agent, unofferable where it is refused", () => {
    const [group] = sharedChoices(
      [entry([cand("a"), cand("b", { scope_fit: "broader", extra_scopes: ["send"] })])],
      ACTOR,
      {},
    );
    expect(group!.candidates.map((c) => c.extra_scopes)).toEqual([[], ["send"]]);
  });

  it("caps the choice at the per-integration maximum less the locked ones", () => {
    const [free] = sharedChoices([entry([cand("a")])], ACTOR, {});
    expect(free!.max).toBe(MAX_CONNECTIONS_PER_INTEGRATION);
    const [locked] = sharedChoices(
      [
        entry(
          [cand("a")],
          {},
          { admin_pinned_connection_ids: ["x", "y"], additional_connections_allowed: true },
        ),
      ],
      ACTOR,
      {},
    );
    expect(locked!.max).toBe(MAX_CONNECTIONS_PER_INTEGRATION - 2);
  });

  it("offers 'no connection' only where nothing requires or locks one", () => {
    const allow = (e: Readiness) => sharedChoices([e], ACTOR, {})[0]!.allowNone;
    expect(allow(entry([cand("a")]))).toBe(true);
    expect(allow(entry([cand("a")], { required: true }))).toBe(false);
    expect(
      allow(
        entry(
          [cand("a")],
          {},
          { admin_pinned_connection_ids: ["x"], additional_connections_allowed: true },
        ),
      ),
    ).toBe(false);
  });

  it("offers nothing on an integration needing no connection, inert, inactive or locked shut", () => {
    const noCandidates = (e: Readiness) => sharedChoices([e], ACTOR, {})[0]!.candidates;
    expect(noCandidates(entry([cand("a")], { connection_required: false }))).toEqual([]);
    expect(noCandidates(entry([cand("a")], { inert: true }))).toEqual([]);
    expect(noCandidates(entry([cand("a")], {}, { error_code: "integration_not_active" }))).toEqual(
      [],
    );
    expect(noCandidates(entry([cand("a")], {}, { admin_pinned_connection_ids: ["x"] }))).toEqual(
      [],
    );
  });

  it("drops the whole group while a stored pick is not among the offered ones", () => {
    const e = entry([cand("a")]);
    expect(sharedChoices([e], ACTOR, { [GMAIL]: ["a"] })).toHaveLength(1);
    expect(sharedChoices([e], ACTOR, { [GMAIL]: ["a", "stale"] })).toEqual([]);
    expect(sharedChoices([e], ACTOR, { [GMAIL]: [] })).toHaveLength(1);
  });

  it("flags the actor's own connections", () => {
    const [g] = sharedChoices(
      [entry([cand("a", { owner_user_id: "usr_bob" }), cand("b")])],
      ACTOR,
      {},
    );
    expect(g!.candidates.map((c) => c.owned_by_actor)).toEqual([true, false]);
  });
});
