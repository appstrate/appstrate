// SPDX-License-Identifier: Apache-2.0

/**
 * An admin's per-agent specific connections (pins) of an integration. The table only reads (Agent, Connexions, Mode in
 * words); its « … » holds the agent's Connexions rows' actions (`pinRowActions`). « Ajouter » and « Modifier » open one form:
 * Agent (fixed when editing), the shared connections as boxes (none ticked pins « Aucune
 * connexion »), Mode (« Exactement ces connexions » by default, « Ces connexions, plus celles de
 * l’utilisateur » disabled with its reason), then the one sentence saying whom saving affects.
 * A pin is deleted only from its confirmation.
 *
 * The form's fields are rendered without the dialog chrome (a dialog renders nothing without
 * a DOM), its draft and verdict from `lib/admin-pin-payload.ts`, whose payloads are pinned there.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import type { DataColumn } from "../../data-table.tsx";
import type { MenuAction } from "../../../lib/menu-action.ts";
import type { ListedIntegrationPin } from "../../../hooks/use-integrations.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const i18nModule = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { render } = await import("../../../test/render.tsx");
const { findElement } = await import("../../../test/testid-walker.tsx");
const { ApiError } = await import("../../../api/errors.ts");
const { spaceStore } = await import("../../../stores/space-store.ts");
const { usePinColumns } = await import("../pin-columns.tsx");
const { PinManagementSection } = await import("../pin-management-section.tsx");
const { PinDeleteConfirm, PinFormFields, PinFormModal } = await import("../pin-editor.tsx");
const { initialPinDraft, pinDraftVerdict } = await import("../../../lib/admin-pin-payload.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const settingsEn = (await import("../../../locales/en/settings.json")).default;

const i18n = i18nModule.default;
await i18nModule.i18nReady;
await i18n.changeLanguage("fr");
afterAll(() => i18n.changeLanguage("fr"));

const GMAIL = "@acme/gmail";
const SPACE = "spc_here";
const header = { "X-Org-Id": undefined, "X-Space-Id": SPACE };
const path = { packageId: GMAIL };
const AGENT = "@acme/ops";
const WEB = "11111111-1111-4111-8111-111111111111";
const DB = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";

const fr = (key: string) => settingsFr[`integration.admin.pinManagement.${key}` as never] as string;
const EXACT = fr("modeExact");
const PLUS = fr("modePlus");

function connection(id: string, label: string) {
  return {
    id,
    label,
    account_id: `${label}@acme.test`,
    auth_key: "oauth",
    scope: "org" as const,
    spaceId: null,
    shared_here: true,
    owner_name: null,
    variables: null,
  };
}
const WEB_CONNECTION = connection(WEB, "Équipe");
const DB_CONNECTION = connection(DB, "Base");

function pin(over: Partial<ListedIntegrationPin> = {}): ListedIntegrationPin {
  return {
    agent_package_id: AGENT,
    integration_package_id: GMAIL,
    connection_ids: [WEB],
    allow_additional_connections: false,
    agent_active: true,
    level: "space",
    createdAt: "2026-10-17T10:00:00Z",
    updatedAt: "2026-10-17T10:00:00Z",
    organization: null,
    ...over,
  };
}

type PinRead = "pins" | "connections" | "consuming-agents";

interface SectionReads {
  pins?: ListedIntegrationPin[];
  connections?: unknown[];
  /** The reads that fail (a 500) instead of landing. */
  failed?: PinRead[];
}

function seededReads(opts: SectionReads): QueryClient {
  const qc = new QueryClient();
  const key = (p: string) =>
    $api.queryOptions("get", p as "/api/integrations/{packageId}/pins", {
      params: { path, header },
    }).queryKey;
  const seed = (read: PinRead, data: unknown[]) => {
    const queryKey = key(`/api/integrations/{packageId}/${read}`);
    if (opts.failed?.includes(read)) {
      const query = qc.getQueryCache().build(qc, { queryKey });
      query.setState({
        ...query.state,
        status: "error",
        fetchStatus: "idle",
        error: new ApiError("internal_error", "boom", 500),
      });
    } else qc.setQueryData(queryKey, { object: "list", data, hasMore: false });
  };
  seed("pins", opts.pins ?? []);
  seed("connections", opts.connections ?? []);
  seed("consuming-agents", [
    { agent_package_id: AGENT, display_name: "Ops" },
    { agent_package_id: "@acme/triage", display_name: "Triage" },
  ]);
  return qc;
}

/** Renders `node` in the space, on `opts`' reads. */
function renderInSpace(node: ReactElement, opts: SectionReads): string {
  // SSR reads Zustand's hydration snapshot: only shared-into-this-space rows are pinnable.
  const space = spyOn(spaceStore, "getInitialState").mockReturnValue({
    ...spaceStore.getInitialState(),
    id: SPACE,
  });
  try {
    return render(node, { queryClient: seededReads(opts) });
  } finally {
    space.mockRestore();
  }
}

function renderSection(opts: SectionReads): string {
  return renderInSpace(<PinManagementSection packageId={GMAIL} />, opts);
}

describe("a read the section's action needs fails", () => {
  const generic = "Une erreur est survenue.";

  it("says so instead of « no active agent uses this integration », and offers no « Ajouter »", () => {
    const html = renderSection({ failed: ["consuming-agents"], connections: [WEB_CONNECTION] });
    expect(html).toContain(generic);
    expect(html).not.toContain(fr("noConsumingAgents"));
    expect(html).not.toContain('data-testid="pin-add"');
  });

  it("says so when the connections fail, rather than leaving « Ajouter » disabled forever", () => {
    const html = renderSection({ failed: ["connections"] });
    expect(html).toContain(generic);
    expect(html).not.toContain('data-testid="pin-add"');
  });

  it("offers neither « Ajouter » nor the empty sentence when the pins fail, the table naming it", () => {
    const html = renderSection({ failed: ["pins"], connections: [WEB_CONNECTION] });
    expect(html).toContain(generic);
    expect(html).not.toContain('data-testid="pin-add"');
    expect(html).not.toContain(fr("noConsumingAgents"));
  });

  it("control: the same reads landing offer « Ajouter »", () => {
    const html = renderSection({ connections: [WEB_CONNECTION] });
    expect(html).toContain('data-testid="pin-add"');
    expect(html).not.toContain(generic);
  });
});

/** The pins table's columns, with the pins its « … » hands back. */
function pinColumns(opts: { loaded?: boolean } = {}) {
  const connections =
    opts.loaded === false ? undefined : ([WEB_CONNECTION, DB_CONNECTION] as never[]);
  const edited: ListedIntegrationPin[] = [];
  const deleted: ListedIntegrationPin[] = [];
  let columns: DataColumn<ListedIntegrationPin>[] = [];
  function Probe(): ReactElement | null {
    columns = usePinColumns({
      level: "space",
      agentName: () => "Ops",
      pinnable: connections ?? [],
      connections,
      connectionsLoading: opts.loaded === false,
      isDeleting: () => false,
      edit: connections ? (p) => edited.push(p as ListedIntegrationPin) : undefined,
      add: connections ? () => {} : undefined,
      override: connections ? () => {} : undefined,
      remove: (p) => deleted.push(p as ListedIntegrationPin),
      reset: () => {},
    });
    return null;
  }
  render(<Probe />);
  return { columns, edited, deleted };
}

/** The props of the first element carrying `testId`, found in an element tree. */
const propsOf = (node: ReactNode, testId: string) =>
  findElement(node, (element) => element.props["data-testid"] === testId)?.props;

/** The actions of `row`'s « … » in the pins table. */
const menuOf = (columns: DataColumn<ListedIntegrationPin>[], row: ListedIntegrationPin) =>
  (columns[columns.length - 1]!.cell(row) as ReactElement<{ actions: MenuAction[] }>).props.actions;

describe("the pins table", () => {
  it("reads Agent, Connexions and Mode, with no control in its cells", () => {
    const html = renderSection({
      pins: [
        pin({ connection_ids: [WEB, GONE] }),
        pin({ agent_package_id: "@acme/triage", allow_additional_connections: true }),
      ],
      connections: [WEB_CONNECTION],
    });
    for (const head of ["Agent", "Connexions", "Mode"]) expect(html).toContain(`>${head}<`);
    expect(html).toContain(EXACT);
    expect(html).toContain(PLUS);
    // An unavailable member is named as such, in the warning tone.
    expect(html).toContain(
      `<span class="text-warning">${settingsFr["integration.admin.unavailableConnection"]}</span>`,
    );
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain('data-testid="pin-mode-');
  });

  it("reads a pin to none as « Aucune connexion »", () => {
    const html = renderSection({ pins: [pin({ connection_ids: [] })], connections: [] });
    expect(html).toContain(fr("noConnection"));
  });

  it("holds « Modifier » then « Retirer » in each row's menu, and the mode as plain text", () => {
    const { columns, edited, deleted } = pinColumns();
    expect(columns.find((c) => c.id === "mode")?.control).toBeUndefined();
    const actions = menuOf(columns, pin());
    expect(actions.map((a) => [a.id, a.label, a.destructive === true])).toEqual([
      ["edit-pin", "Modifier les connexions spécifiques", false],
      ["remove-pin", "Retirer les connexions spécifiques", true],
    ]);
    actions[0]!.onSelect!();
    expect(edited).toEqual([pin()]);
    // « Retirer » only names the pin to confirm: the caller opens the confirmation.
    actions[1]!.onSelect!();
    expect(deleted).toEqual([pin()]);
  });

  it("says, under a team space's own pin, the organization's it replaces, with « Rétablir »", () => {
    const agentCell = (row: ListedIntegrationPin) =>
      render(<>{pinColumns().columns[0]!.cell(row)}</>);
    const organization = { connection_ids: [DB], allow_additional_connections: false };
    const html = agentCell(pin({ organization }));
    expect(html).toContain('data-testid="organization-value-note"');
    expect(html).toContain("Organisation : Base");
    expect(agentCell(pin())).not.toContain("organization-value-note");
    // « Retirer » gives way to « Rétablir », the same deletion.
    const removeOf = (row: ListedIntegrationPin) =>
      menuOf(pinColumns().columns, row).find((a) => a.id === "remove-pin");
    expect(removeOf(pin({ organization }))?.hidden).toBe(true);
    expect(removeOf(pin())?.hidden).toBe(false);
  });

  it("marks a pin inherited from the organization", () => {
    const html = renderSection({
      pins: [pin({ level: "organization" })],
      connections: [WEB_CONNECTION],
    });
    expect(html).toContain('data-testid="pin-inherited-@acme/ops"');
    // The space's own pin carries no mark.
    expect(renderSection({ pins: [pin()], connections: [WEB_CONNECTION] })).not.toContain(
      "pin-inherited-",
    );
  });

  it("with no authentication method left, lists only the space's own pins, none to add", () => {
    const section = (pins: ListedIntegrationPin[]) =>
      renderInSpace(<PinManagementSection packageId={GMAIL} existingOnly />, {
        pins,
        connections: [WEB_CONNECTION],
      });
    const own = pin({ agent_package_id: "@acme/triage" });
    const html = section([pin({ level: "organization" }), own]);
    expect(html).toContain("Triage");
    expect(html).not.toContain("pin-inherited-@acme/ops");
    expect(html).not.toContain('data-testid="pin-add"');
    // Only an inherited pin: nothing to show, the section is gone.
    expect(section([pin({ level: "organization" })])).toBe("");
  });

  it("offers no edit until the connections load", () => {
    const { columns } = pinColumns({ loaded: false });
    const edit = menuOf(columns, pin())[0]!;
    expect(edit).toMatchObject({ id: "edit-pin", disabled: true, onSelect: undefined });
  });

  it("draws a skeleton in the connections cell, not an empty one, until the connections load", () => {
    const cellOf = (loaded: boolean) =>
      render(
        <>
          {pinColumns({ loaded })
            .columns.find((c) => c.id === "connections")!
            .cell(pin())}
        </>,
      );
    expect(cellOf(false)).toContain("animate-pulse");
    expect(cellOf(true)).not.toContain("animate-pulse");
  });

  it("offers « Ajouter » while an agent has no pin", () => {
    const html = renderSection({ pins: [pin()], connections: [WEB_CONNECTION] });
    expect(html).toContain('data-testid="pin-add"');
    const full = renderSection({
      pins: [pin(), pin({ agent_package_id: "@acme/triage" })],
      connections: [WEB_CONNECTION],
    });
    expect(full).not.toContain('data-testid="pin-add"');
    expect(full).toContain(fr("noConsumingAgents"));
  });
});

interface PinsTable {
  columns: DataColumn<ListedIntegrationPin>[];
  rowAction: (pin: ListedIntegrationPin) => void;
  rowActionable: (pin: ListedIntegrationPin) => boolean;
}

/**
 * The section's table holding `stored`, and the form open after `act` ran once on it: an update
 * in render re-renders the section in the same pass, a DOM-less render's one way to see it.
 */
function sectionOn(stored: ListedIntegrationPin, act?: (table: PinsTable) => void) {
  let table: PinsTable | undefined;
  let form: Record<string, unknown> | undefined;
  let acted = false;
  function Probe(): null {
    const tree = PinManagementSection({ packageId: GMAIL });
    table = findElement(tree, (el) => "rowAction" in el.props)?.props as unknown as PinsTable;
    form = findElement(tree, (el) => el.type === PinFormModal)?.props;
    if (act && !acted) {
      acted = true;
      act(table);
    }
    return null;
  }
  renderInSpace(<Probe />, { pins: [stored], connections: [WEB_CONNECTION] });
  return { table: table!, form };
}

describe("a pin inherited from the organization, in the pins table", () => {
  const inherited = pin({ level: "organization", allow_additional_connections: true });

  it("opens the space's own form prefilled with it, from the row as from the menu", () => {
    const own = { level: "space", pin: null, prefill: inherited, agentId: AGENT };
    expect(sectionOn(inherited).form).toBeUndefined();
    const byRow = sectionOn(inherited, (table) => {
      expect(table.rowActionable(inherited)).toBe(true);
      table.rowAction(inherited);
    });
    expect(byRow.form).toMatchObject(own);
    const byMenu = sectionOn(inherited, (table) =>
      menuOf(table.columns, inherited).find((a) => a.id === "impose")!.onSelect!(),
    );
    expect(byMenu.form).toMatchObject(own);
  });

  it("offers nothing for an agent not active in the space: no menu, and no row click", () => {
    const inactive = { ...inherited, agent_active: false };
    const { table } = sectionOn(inactive);
    expect(menuOf(table.columns, inactive).filter((a) => !a.hidden)).toEqual([]);
    expect(table.rowActionable(inactive)).toBe(false);
  });
});

/** The form's fields for `stored` (`null` adds), after `edit` changed the draft. */
function formFields(
  stored: ListedIntegrationPin | null,
  opts: {
    edit?: Partial<ReturnType<typeof initialPinDraft>>;
    enforcedDefault?: boolean;
    connections?: unknown[];
    level?: "space" | "organization";
  } = {},
) {
  const connections = (opts.connections ?? [WEB_CONNECTION, DB_CONNECTION]) as never[];
  const draft = { ...initialPinDraft(stored), ...opts.edit };
  const unavailableIds = stored
    ? stored.connection_ids.filter((id) => !connections.some((c: { id: string }) => c.id === id))
    : [];
  const verdict = pinDraftVerdict({
    stored,
    connectionIds: draft.connectionIds,
    chosenMode: draft.chosenMode,
    enforcedDefault: opts.enforcedDefault ?? false,
    unavailableIds,
    agentInactive: stored ? !stored.agent_active : false,
  });
  const patches: unknown[] = [];
  const element = (
    <PinFormFields
      level={opts.level ?? "space"}
      agentFixed={stored !== null}
      agents={[{ agent_package_id: AGENT, display_name: "Ops" }]}
      connections={connections}
      unavailableIds={unavailableIds}
      draft={draft}
      verdict={verdict}
      onChange={(patch) => patches.push(patch)}
    />
  );
  let tree: ReactNode = null;
  function Probe(): null {
    tree = PinFormFields(element.props);
    return null;
  }
  render(<Probe />);
  return { html: render(element), tree, verdict, patches };
}

function optionsOf(props: Record<string, unknown>) {
  return (props.options as { value: string; label: string; disabled?: boolean }[]).map(
    ({ value, label, disabled }) => ({ value, label, disabled: disabled === true }),
  );
}

describe("the pin form, adding", () => {
  it("asks for an agent among those without a pin, every shared connection a box, none ticked", () => {
    const { html, verdict } = formFields(null);
    expect(html).toContain(fr("chooseAgent"));
    expect(html).toContain(`data-testid="pin-form-connection-${WEB}"`);
    expect(html).toContain(`data-testid="pin-form-connection-${DB}"`);
    expect(html).not.toContain('aria-checked="true"');
    // None ticked is a pin to « Aucune connexion », said under the boxes.
    expect(html).toContain(fr("noneChecked"));
    expect(verdict.mode).toBe("exact");
  });

  it("starts on « exact », with « plus » disabled while no connection is ticked, and says why", () => {
    const { html, tree } = formFields(null);
    const mode = propsOf(tree, "pin-form-mode")!;
    expect(mode.value).toBe("exact");
    expect(optionsOf(mode)).toEqual([
      { value: "exact", label: EXACT, disabled: false },
      { value: "plus", label: PLUS, disabled: true },
    ]);
    expect(html).toContain(fr("modeExactHelp"));
    expect(html).toContain(fr("additionsNeedConnection"));
  });

  it("offers « plus » once a connection is ticked, except under an enforced default", () => {
    const ticked = formFields(null, { edit: { connectionIds: [WEB] } });
    expect(optionsOf(propsOf(ticked.tree, "pin-form-mode")!)[1]!.disabled).toBe(false);
    expect(ticked.html).not.toContain('data-testid="pin-form-mode-refusal"');
    const enforced = formFields(null, { edit: { connectionIds: [WEB] }, enforcedDefault: true });
    expect(optionsOf(propsOf(enforced.tree, "pin-form-mode")!)[1]!.disabled).toBe(true);
    expect(enforced.html).toContain(fr("additionsEnforcedDefault"));
  });

  it("says, in « exact », that the members' choices for the agent go, and nothing in « plus »", () => {
    expect(formFields(null).html).toContain(fr("clearsMemberChoices"));
    const plus = formFields(null, { edit: { connectionIds: [WEB], chosenMode: "plus" } });
    expect(plus.html).not.toContain('data-testid="pin-form-consequence"');
  });

  it("sends the ticked set and the mode, the flag always named", () => {
    expect(formFields(null, { edit: { connectionIds: [DB, WEB] } }).verdict.body).toEqual({
      connection_ids: [DB, WEB],
      allow_additional_connections: false,
    });
    expect(
      formFields(null, { edit: { connectionIds: [WEB], chosenMode: "plus" } }).verdict.body,
    ).toEqual({ connection_ids: [WEB], allow_additional_connections: true });
    expect(formFields(null).verdict.body).toEqual({
      connection_ids: [],
      allow_additional_connections: false,
    });
  });
});

describe("the pin form, editing", () => {
  it("shows the pin's agent fixed, its set ticked and its mode", () => {
    const { html, tree } = formFields(pin({ allow_additional_connections: true }));
    expect(propsOf(tree, "pin-form-agent")).toMatchObject({ value: AGENT, disabled: true });
    expect(html).toMatch(
      new RegExp(`aria-checked="true"[^>]*data-testid="pin-form-connection-${WEB}"`),
    );
    expect(propsOf(tree, "pin-form-mode")!.value).toBe("plus");
  });

  it("has nothing to save, and says nothing, until the pin changes", () => {
    const same = formFields(pin());
    expect(same.verdict.savable).toBe(false);
    expect(same.html).not.toContain('data-testid="pin-form-consequence"');
    expect(formFields(pin(), { edit: { connectionIds: [WEB, DB] } }).verdict.savable).toBe(true);
  });

  it("says each consequence of saving by the move it makes, nothing for an « exact » pin edited", () => {
    const plusPin = pin({ allow_additional_connections: true });
    const cases: [
      ListedIntegrationPin,
      Partial<ReturnType<typeof initialPinDraft>>,
      string | null,
    ][] = [
      // A closed pin has no member choice left to clear: editing it or opening it says nothing.
      [pin(), { connectionIds: [DB] }, null],
      [pin(), { connectionIds: [WEB, DB] }, null],
      [pin(), { chosenMode: "plus" }, null],
      [plusPin, { chosenMode: "exact" }, fr("clearsMemberChoicesAndSchedules")],
      [plusPin, { connectionIds: [WEB, DB] }, null],
    ];
    for (const [stored, edit, sentence] of cases) {
      const { html } = formFields(stored, { edit });
      if (sentence) expect(html).toContain(sentence);
      else expect(html).not.toContain('data-testid="pin-form-consequence"');
    }
  });

  it("lists an unavailable member ticked, refuses to save it, and saves once it is unticked", () => {
    const stored = pin({ connection_ids: [WEB, GONE] });
    const broken = formFields(stored);
    expect(broken.html).toMatch(
      new RegExp(`aria-checked="true"[^>]*data-testid="pin-form-connection-${GONE}"`),
    );
    expect(broken.html).toContain(settingsFr["integration.admin.unavailableConnection"]);
    expect(broken.html).toContain(fr("additionsUnavailableConnection"));
    expect(broken.verdict.savable).toBe(false);

    const fixed = formFields(stored, { edit: { connectionIds: [WEB] } });
    // Unticked, it stays listed and cannot be ticked again.
    expect(fixed.html).toMatch(
      new RegExp(
        `disabled=""[^>]*aria-checked="false"[^>]*data-testid="pin-form-connection-${GONE}"`,
      ),
    );
    expect(fixed.verdict).toMatchObject({
      savable: true,
      refusal: null,
      body: { connection_ids: [WEB], allow_additional_connections: false },
    });
  });

  it("refuses to save the pin of an agent not active in the space, and says why", () => {
    const { html, tree, verdict } = formFields(pin({ agent_active: false }), {
      edit: { connectionIds: [WEB, DB] },
    });
    expect(optionsOf(propsOf(tree, "pin-form-mode")!)[1]!.disabled).toBe(true);
    expect(html).toContain(fr("additionsInactiveAgent"));
    expect(verdict.savable).toBe(false);
  });

  it("keeps the mode chosen and announces nothing while the draft cannot be saved", () => {
    // Stored « plus » drafted to « exact » would clear choices and disable schedules; blocked, it
    // saves nothing, so it announces nothing and the select keeps what was chosen.
    const inactive = formFields(pin({ allow_additional_connections: true, agent_active: false }), {
      edit: { chosenMode: "exact" },
    });
    expect(inactive.html).not.toContain('data-testid="pin-form-consequence"');
    expect(propsOf(inactive.tree, "pin-form-mode")!.value).toBe("exact");
    const gone = formFields(
      pin({ connection_ids: [WEB, GONE], allow_additional_connections: true }),
    );
    expect(gone.verdict.savable).toBe(false);
    expect(propsOf(gone.tree, "pin-form-mode")!.value).toBe("plus");
    expect(gone.html).not.toContain('data-testid="pin-form-consequence"');
  });

  it("sends a « plus » pin back to « exact » with its set, even under an enforced default", () => {
    const { verdict } = formFields(pin({ allow_additional_connections: true }), {
      edit: { chosenMode: "exact" },
      enforcedDefault: true,
    });
    expect(verdict).toMatchObject({
      savable: true,
      body: { connection_ids: [WEB], allow_additional_connections: false },
    });
  });
});

describe("the pin form's sentences", () => {
  it("names both modes by their effect, in both languages", () => {
    expect([EXACT, PLUS]).toEqual([
      "Exactement ces connexions",
      "Ces connexions, plus celles de l’utilisateur",
    ]);
    expect([
      settingsEn["integration.admin.pinManagement.modeExact"],
      settingsEn["integration.admin.pinManagement.modePlus"],
    ]).toEqual(["Exactly these connections", "These connections, plus the user’s"]);
  });

  it("says each consequence in one sentence, the schedules ones failing, disabled and kept so", () => {
    const key = "integration.admin.pinManagement.clearsMemberChoicesAndSchedules";
    expect(settingsFr[key]).toMatch(/échoueront.*désactivées, sans réactivation/);
    expect(settingsEn[key]).toMatch(/will fail.*be disabled, without being re-enabled/);
    for (const lang of [settingsFr, settingsEn]) {
      for (const k of ["clearsMemberChoices", "clearsMemberChoicesAndSchedules"]) {
        const sentence = lang[`integration.admin.pinManagement.${k}` as never] as string;
        expect(sentence.match(/[.!?](\s|$)/g)).toHaveLength(1);
      }
    }
  });
});

/** The confirmation of deleting `row`: the props it hands `ConfirmModal`, and its button's deed. */
function deleteConfirm(row: ListedIntegrationPin, level: "space" | "organization" = "space") {
  const confirmed: string[] = [];
  let props: Record<string, unknown> = {};
  function Probe(): null {
    const element = PinDeleteConfirm({
      level,
      pin: row,
      agent: "Ops",
      isPending: false,
      onClose: () => {},
      onConfirm: () => confirmed.push(row.agent_package_id),
    }) as ReactElement<Record<string, unknown>>;
    props = element.props;
    return null;
  }
  render(<Probe />);
  return { props, confirmed };
}

describe("deleting a pin", () => {
  it("is a destructive confirmation that deletes only from its own button", () => {
    const { props, confirmed } = deleteConfirm(pin());
    expect(props).toMatchObject({
      open: true,
      title: "Retirer les connexions spécifiques",
      description:
        "Ops reviendra à la règle générale de l’intégration : ses connexions spécifiques seront retirées.",
      confirmLabel: "Retirer",
    });
    expect(props.variant).toBeUndefined();
    expect(confirmed).toEqual([]);
    (props.onConfirm as () => void)();
    expect(confirmed).toEqual([AGENT]);
  });

  it("says a closed pin only disables schedules, an open one also takes member choices", () => {
    const closed = render(deleteConfirm(pin()).props.children as ReactElement);
    expect(closed).toContain(fr("deleteClosedDisablesSchedules"));
    // A closed pin has no member choice to clear: the text speaks of schedules alone.
    expect(settingsFr[`integration.admin.pinManagement.deleteClosedDisablesSchedules`]).not.toMatch(
      /choix|membres/,
    );
    expect(settingsEn[`integration.admin.pinManagement.deleteClosedDisablesSchedules`]).not.toMatch(
      /choice|member/,
    );
    const open = render(
      deleteConfirm(pin({ allow_additional_connections: true })).props.children as ReactElement,
    );
    expect(open).toContain(fr("deleteOpenClearsChoices"));
    expect(open).not.toContain(fr("deleteClosedDisablesSchedules"));
  });

  it("says, for an open pin, that an enforced space default clears every member's choices", () => {
    const key = "integration.admin.pinManagement.deleteOpenClearsChoices";
    expect(settingsFr[key]).toMatch(/Sous un défaut obligatoire de l’espace, tous les choix/);
    expect(settingsFr[key]).toMatch(/sinon seulement ceux qui ne faisaient que restreindre/);
    expect(settingsEn[key]).toMatch(/Under an enforced space default, all members’ choices/);
    expect(settingsEn[key]).toMatch(/otherwise only those that merely narrowed/);
  });

  it("says, for a closed and an open pin alike, that schedules may be disabled", () => {
    for (const lang of [settingsFr, settingsEn]) {
      for (const key of ["deleteClosedDisablesSchedules", "deleteOpenClearsChoices"] as const) {
        const sentence = lang[`integration.admin.pinManagement.${key}`];
        expect(sentence).toMatch(/planifications|[Ss]chedules/);
        expect(sentence.match(/[.!?](\s|$)/g)).toHaveLength(1);
      }
    }
  });
});

describe("the organization's pin, worded for the team spaces inheriting it", () => {
  const org = (key: string) => settingsFr[`integration.admin.orgPin.${key}` as never] as string;

  it("says saving clears member choices there, and leaves spaces with their own connections", () => {
    const added = formFields(null, { level: "organization" }).html;
    expect(added).toContain(org("clearsMemberChoices"));
    expect(added).not.toContain(fr("clearsMemberChoices"));
    const closed = formFields(pin({ allow_additional_connections: true }), {
      level: "organization",
      edit: { chosenMode: "exact" },
    }).html;
    expect(closed).toContain(org("clearsMemberChoicesAndSchedules"));
  });

  it("deletes with its own consequence, never the space default's sentence", () => {
    const open = render(
      deleteConfirm(pin({ allow_additional_connections: true }), "organization").props
        .children as ReactElement,
    );
    expect(open).toContain(org("deleteOpenClearsChoices"));
    expect(open).not.toContain(fr("deleteOpenClearsChoices"));
    expect(open).not.toContain("défaut obligatoire");
    const closed = render(deleteConfirm(pin(), "organization").props.children as ReactElement);
    expect(closed).toContain(org("deleteClosedDisablesSchedules"));
    // The setting keeps its name at both levels.
    expect(deleteConfirm(pin(), "organization").props.title).toBe(deleteConfirm(pin()).props.title);
  });
});

describe("no agent left to add", () => {
  it("counts an agent whose pin is only inherited, and says so", () => {
    const html = renderSection({
      pins: [pin(), pin({ agent_package_id: "@acme/triage", level: "organization" })],
      connections: [WEB_CONNECTION],
    });
    expect(html).not.toContain('data-testid="pin-add"');
    expect(html).toContain(fr("noConsumingAgents"));
  });
});
