// SPDX-License-Identifier: Apache-2.0

/**
 * The share editor reports one space per action: `onShare(spaceId)` or `onUnshare(spaceId)`. The
 * caller decides which controls a row gets from its `allowed_actions`, and the editor lists the
 * `targets` it is given without filtering them. Covered here: what the owner's dialog hands its
 * team-space picker (`reach-editor.test.tsx` covers the editor itself), a
 * space-scoped row's single toggle, a governor's "remove from this space", a plain member's read
 * only state, and the scope badge.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { elementsByTestId, textsOf, type TestIdProps } from "../../../test/testid-walker.tsx";
import { ConnectionAccessForm, ConnectionShareEditor } from "../connection-share-editor.tsx";
import type { ReachAccess } from "../../../lib/reach-axes.ts";
import { ApiError } from "../../../api/errors.ts";
import { refusalOf } from "../../../hooks/use-narrowing-gate.tsx";
import { ConnectionScopeBadge } from "../connection-scope-badge.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const CONN = "11111111-1111-4111-8111-111111111111";
const HERE = "spc_here";

type Props = Parameters<typeof ConnectionShareEditor>[0];

const base: Props = {
  connectionId: CONN,
  name: "Compte de Léa",
  audienceDoor: { packageId: "@acme/gmail", orgId: "org_1", spaceId: HERE },
  scope: "org",
  rowSpaceId: null,
  hereSpaceId: HERE,
  targets: [
    { id: HERE, name: "Ici" },
    { id: "spc_other", name: "Ailleurs" },
  ],
  shareableSpaceIds: [HERE, "spc_other"],
  sharedSpaceIds: [],
  sharedHere: false,
  canShare: true,
  canUnshareHere: false,
  lockHint: null,
  pending: false,
  onShare: () => {},
  canShareAllTeamSpaces: true,
  access: { all_team_spaces: false, space_ids: [] },
  onAccessChange: async () => {},
  onUnshare: () => {},
};

/**
 * The editor's controls by test id: the dialog's items live in its children, which a static render
 * drops.
 */
function controls(props: Props): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(ConnectionShareEditor(props));
    return null;
  }
  render(<Probe />);
  return items;
}

/** The test id of the owner's picker rows and « all » control: `<PICKER>-<spaceId>`, `<PICKER>-all`. */
const PICKER = `share-target-${CONN}`;

/** What one control reports: the spaces it shares into and withdraws from. */
function actOn(props: Partial<Props>, testId: string, fire: (p: Record<string, unknown>) => void) {
  const { shared, unshared, tree } = reported(props);
  const control = tree.get(testId);
  if (!control) throw new Error(`no control ${testId}`);
  fire(control);
  return { shared, unshared };
}

function reported(props: Partial<Props>) {
  const shared: string[] = [];
  const unshared: string[] = [];
  const accessed: ReachAccess[] = [];
  const tree = controls({
    ...base,
    ...props,
    onShare: (id) => shared.push(id),
    onUnshare: (id) => unshared.push(id),
    onAccessChange: async (next) => void accessed.push(next),
  });
  return { shared, unshared, accessed, tree };
}

describe("ConnectionShareEditor — the owner's org-scoped row", () => {
  it("offers exactly the targets it is given, ticked where its access chose them", () => {
    const found = controls({
      ...base,
      targets: [
        { id: "s1", name: "Un" },
        { id: "s2", name: "Deux" },
      ],
      sharedSpaceIds: ["s1", "s2"],
      access: { all_team_spaces: false, space_ids: ["s2"] },
    });
    expect(found.get(`${PICKER}-s1`)?.checked).toBe(false);
    expect(found.get(`${PICKER}-s2`)?.checked).toBe(true);
    expect([...found.keys()].filter((id) => id.startsWith(`${PICKER}-s`))).toHaveLength(2);
  });

  it("only offers « Toute l'organisation » when the server allows it, and says who may", () => {
    const refused = { ...base, canShareAllTeamSpaces: false };
    expect(controls(refused).get(`${PICKER}-all`)?.disabled).toBe(true);
    expect(controls(base).get(`${PICKER}-all`)?.disabled).toBeFalsy();
    expect(controls({ ...base, pending: true }).get(`${PICKER}-axis`)?.disabled).toBe(true);
  });

  it("names all team spaces instead of counting the shared ones, whatever the targets", () => {
    expect(render(<ConnectionShareEditor {...base} />)).toContain("Vous uniquement");
    const props = {
      ...base,
      access: { all_team_spaces: true, space_ids: [] },
      sharedSpaceIds: [HERE, "spc_other"],
    };
    const html = render(<ConnectionShareEditor {...props} />);
    expect(html).toContain("Tous les espaces d'équipe");
    expect(html).not.toContain("+ futurs");
    expect(controls(props).get(`${PICKER}-axis`)?.value).toBe("all");
    const bare = { ...props, targets: [], access: { all_team_spaces: false, space_ids: [HERE] } };
    expect(render(<ConnectionShareEditor {...bare} />)).toContain(
      i18n.t("settings:reach.summary.teams", { count: 1 }),
    );
  });

  it("stands on « Toute l'organisation » while the stored team axis covers every space, each ticked and locked", () => {
    const found = controls({
      ...base,
      access: { all_team_spaces: true, space_ids: [] },
      sharedSpaceIds: [HERE, "spc_other"],
    });
    expect(found.get(`${PICKER}-axis`)?.value).toBe("all");
    for (const id of [HERE, "spc_other"])
      expect(found.get(`${PICKER}-${id}`)).toMatchObject({ checked: true, disabled: true });
  });

  it("leaves removing a space enabled under a lock: the owner's edits ignore it", () => {
    const found = controls({
      ...base,
      access: { all_team_spaces: false, space_ids: [HERE] },
      lockHint: "épinglée",
    });
    expect(found.get(`${PICKER}-axis`)?.disabled).toBe(false);
    expect(found.get(`${PICKER}-${HERE}`)?.disabled).toBeFalsy();
  });

  it("renders the multi-select trigger with the count", () => {
    const html = render(
      <ConnectionShareEditor
        {...base}
        access={{ all_team_spaces: false, space_ids: [HERE, "spc_other"] }}
      />,
    );
    expect(html).toContain(`share-editor-${CONN}`);
    expect(html).toContain(i18n.t("settings:reach.summary.teams", { count: 2 }));
  });
});

describe("ConnectionAccessForm — the owner's draft", () => {
  const TARGETS = base.targets;
  const STORED: ReachAccess = { all_team_spaces: false, space_ids: [HERE] };
  function form(over: Partial<Parameters<typeof ConnectionAccessForm>[0]> = {}) {
    const drafts: ReachAccess[] = [];
    const saved: ReachAccess[] = [];
    let tree = new Map<string, TestIdProps>();
    function Probe() {
      tree = elementsByTestId(
        ConnectionAccessForm({
          connectionId: CONN,
          stored: STORED,
          draft: STORED,
          onDraftChange: (next) => drafts.push(next),
          targets: TARGETS,
          shareableSpaceIds: base.shareableSpaceIds,
          canShareAllTeamSpaces: true,
          pending: false,
          onSave: (next) => saved.push(next),
          onCancel: () => {},
          ...over,
        }),
      );
      return null;
    }
    render(<Probe />);
    return { tree, drafts, saved };
  }
  const formHtml = (over: Partial<Parameters<typeof ConnectionAccessForm>[0]>) =>
    render(
      <ConnectionAccessForm
        connectionId={CONN}
        stored={STORED}
        draft={STORED}
        onDraftChange={() => {}}
        targets={TARGETS}
        shareableSpaceIds={base.shareableSpaceIds}
        canShareAllTeamSpaces
        pending={false}
        onSave={() => {}}
        onCancel={() => {}}
        {...over}
      />,
    );
  const REASON = i18n.t("settings:integration.connection.share.notShareable");
  const choose = (tree: Map<string, TestIdProps>, axis: string) =>
    (tree.get(`${PICKER}-axis`)?.onValueChange as (value: string) => void)(axis);

  it("empties the chosen list under « Toute l'organisation », and under « Vous uniquement »", () => {
    const { tree, drafts } = form();
    choose(tree, "all");
    choose(tree, "own");
    expect(drafts).toEqual([
      { all_team_spaces: true, space_ids: [] },
      { all_team_spaces: false, space_ids: [] },
    ]);
  });

  it("stands on « Vous uniquement » with nothing shared, its list hidden; « Espaces choisis » leaves the draft as it stands", () => {
    const none = { all_team_spaces: false, space_ids: [] };
    const { tree, drafts } = form({ stored: none, draft: none });
    expect(tree.get(`${PICKER}-axis`)?.value).toBe("own");
    expect(tree.has(`${PICKER}-${HERE}`)).toBe(false);
    choose(tree, "chosen");
    expect(drafts).toEqual([none]);
  });

  it("ticks and locks every space under the axis, with no refusal", () => {
    const axis = { all_team_spaces: true, space_ids: [] };
    const { tree } = form({ stored: STORED, draft: axis, shareableSpaceIds: [HERE] });
    for (const id of [HERE, "spc_other"])
      expect(tree.get(`${PICKER}-${id}`)).toMatchObject({ checked: true, disabled: true });
    expect(formHtml({ draft: axis, shareableSpaceIds: [HERE] })).not.toContain(REASON);
  });

  it("leaving a stored axis ticks every team space it reached", () => {
    const axis = { all_team_spaces: true, space_ids: [] };
    const { tree, drafts } = form({ stored: axis, draft: axis });
    choose(tree, "chosen");
    expect(drafts).toEqual([{ all_team_spaces: false, space_ids: [HERE, "spc_other"] }]);
  });

  it("leaving a stored axis ticks only the spaces the owner may share into, the others held with their reason", () => {
    const axis = { all_team_spaces: true, space_ids: [] };
    const { tree, drafts } = form({ stored: axis, draft: axis, shareableSpaceIds: [HERE] });
    choose(tree, "chosen");
    expect(drafts).toEqual([{ all_team_spaces: false, space_ids: [HERE] }]);
    const chosen = { all_team_spaces: false, space_ids: [HERE] };
    const after = form({ stored: axis, draft: chosen, shareableSpaceIds: [HERE] }).tree;
    expect(after.get(`${PICKER}-spc_other`)).toMatchObject({ checked: false, disabled: true });
    expect(after.get(`${PICKER}-${HERE}`)?.disabled).toBeFalsy();
    expect(formHtml({ stored: axis, draft: chosen, shareableSpaceIds: [HERE] })).toContain(REASON);
  });

  it("keeps a stored share the owner may no longer add editable, so it can be withdrawn", () => {
    const stored = { all_team_spaces: false, space_ids: ["spc_other"] };
    const { tree } = form({ stored, draft: stored, shareableSpaceIds: [HERE] });
    expect(tree.get(`${PICKER}-spc_other`)?.disabled).toBeFalsy();
    expect(formHtml({ stored, draft: stored, shareableSpaceIds: [HERE] })).not.toContain(REASON);
  });

  it("lets an owner without the axis right leave a stored axis, never choose it", () => {
    const axis = { all_team_spaces: true, space_ids: [] };
    const stuck = form({ stored: axis, draft: axis, canShareAllTeamSpaces: false });
    expect(stuck.tree.get(`${PICKER}-axis`)?.disabled).toBeFalsy();
    choose(stuck.tree, "chosen");
    expect(stuck.drafts).toEqual([{ all_team_spaces: false, space_ids: [HERE, "spc_other"] }]);
    const refused = form({ canShareAllTeamSpaces: false }).tree;
    expect(refused.get(`${PICKER}-all`)?.disabled).toBe(true);
    // The option says why, in the select's list.
    expect(textsOf(refused.get(`${PICKER}-all`)?.children)).toContain(
      i18n.t("settings:integration.connection.share.allReserved"),
    );
  });

  it("states the draft with a space ticked", () => {
    const { tree, drafts } = form();
    (tree.get(`${PICKER}-spc_other`)?.onCheckedChange as (value: boolean) => void)(true);
    expect(drafts).toEqual([{ all_team_spaces: false, space_ids: [HERE, "spc_other"] }]);
  });

  it("says a refused save in the reader's language, beneath the kept draft", async () => {
    const refused = await refusalOf(
      () => Promise.reject(new ApiError("connection_pinned", "pinned", 409)),
      { all_team_spaces: false, space_ids: [] },
    );
    expect(refused).toBe(i18n.t("error.connectionPinned", { ns: "agents" }));
    const wider = { all_team_spaces: false, space_ids: [HERE, "spc_other"] };
    expect(formHtml({ draft: wider, error: refused })).toContain(refused!);
    expect(await refusalOf(async () => {}, wider)).toBeNull();
  });

  it("keeps the draft and shows the server's refusal beneath it", () => {
    const wider = { all_team_spaces: false, space_ids: [HERE, "spc_other"] };
    expect(formHtml({ draft: wider, error: "Connexion épinglée" })).toContain("Connexion épinglée");
    expect(form({ draft: wider, error: "x" }).tree.get(`${PICKER}-spc_other`)?.checked).toBe(true);
    expect(formHtml({ draft: wider })).not.toContain("Connexion épinglée");
  });

  it("saves the draft, held while it states what is stored", () => {
    expect(form().tree.get(`share-save-${CONN}`)?.disabled).toBe(true);
    const wider = { all_team_spaces: false, space_ids: ["spc_other", HERE] };
    const both = { all_team_spaces: false, space_ids: [HERE, "spc_other"] };
    const reordered = form({ stored: both, draft: wider });
    expect(reordered.tree.get(`share-save-${CONN}`)?.disabled).toBe(true);
    const { tree, saved } = form({ draft: wider });
    (tree.get(`share-form-${CONN}`)?.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault() {},
    });
    expect(saved).toEqual([wider]);
  });
});

describe("ConnectionAccessForm — the people the draft reaches", () => {
  const alice = { id: "u_alice", name: "Alice" };
  const bob = { id: "u_bob", name: "Bob" };
  const AUDIENCE = {
    object: "connection_audience" as const,
    spaces: [
      { id: HERE, open: true, member_count: 4, people: [alice, bob] },
      { id: "spc_other", open: false, member_count: 3, people: [alice, bob] },
    ],
  };
  const html = (draft: ReachAccess, audience?: typeof AUDIENCE) =>
    render(
      <ConnectionAccessForm
        connectionId={CONN}
        stored={{ all_team_spaces: false, space_ids: [] }}
        draft={draft}
        onDraftChange={() => {}}
        targets={base.targets}
        shareableSpaceIds={base.shareableSpaceIds}
        canShareAllTeamSpaces
        pending={false}
        onSave={() => {}}
        onCancel={() => {}}
        audience={audience}
      />,
    );

  it("names and stacks who each space holds, an open one counted like any other", () => {
    const out = html({ all_team_spaces: false, space_ids: ["spc_other"] }, AUDIENCE);
    expect(out).toContain("Alice, Bob et 2 autres");
    expect(out).toContain("Alice, Bob et 1 autre");
    expect(out).not.toContain("Tous les membres de l'organisation");
    // One stack per space row, Alice first in each, and the draft's own under the list.
    expect(out.match(/font-semibold">A<\/span>/g)?.length).toBe(3);
  });

  it("counts the draft's people once and names those the owner may see", () => {
    const out = html({ all_team_spaces: false, space_ids: ["spc_other"] }, AUDIENCE);
    expect(out).toContain("Accessible à 3 personnes en plus de vous");
    expect(out).toContain("Alice, Bob et 1 autre");
  });

  it("says the whole organization under the axis alone; an open space counts everyone and says the future members", () => {
    expect(html({ all_team_spaces: true, space_ids: [] }, AUDIENCE)).toContain(
      "Accessible à toute l'organisation",
    );
    const open = html({ all_team_spaces: false, space_ids: [HERE] }, AUDIENCE);
    expect(open).not.toContain("Accessible à toute l'organisation");
    expect(open).toContain("Accessible à 4 personnes en plus de vous");
    expect(open).toContain(i18n.t("settings:integration.connection.audience.reachesOpen"));
    expect(html({ all_team_spaces: false, space_ids: [] }, AUDIENCE)).toContain(
      "Accessible à vous uniquement",
    );
  });

  it("says nothing of people while the audience is read", () => {
    const out = html({ all_team_spaces: false, space_ids: ["spc_other"] }, undefined);
    expect(out).not.toContain("Accessible à");
    expect(out).not.toContain("3 autres membres");
  });
});

describe("ConnectionShareEditor — the owner's save", () => {
  /** The `onSave` the editor hands its form. */
  function onSaveOf(props: Partial<Props>) {
    const accessed: ReachAccess[] = [];
    let found: ((next: ReachAccess) => void) | undefined;
    const walk = (node: ReactNode): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!isValidElement<Record<string, unknown>>(node)) return;
      if (node.type === ConnectionAccessForm) {
        found = node.props.onSave as typeof found;
        return;
      }
      if (typeof node.type === "function")
        return walk((node.type as (p: unknown) => ReactNode)(node.props));
      walk(node.props.children as ReactNode);
    };
    function Probe() {
      walk(
        ConnectionShareEditor({
          ...base,
          onAccessChange: async (next) => void accessed.push(next),
          ...props,
        }),
      );
      return null;
    }
    render(<Probe />);
    return { save: found!, accessed };
  }

  it("asks before saving an access that withdraws a space, and saves a wider one at once", () => {
    const narrow = onSaveOf({ access: { all_team_spaces: false, space_ids: [HERE, "spc_other"] } });
    narrow.save({ all_team_spaces: false, space_ids: [HERE] });
    expect(narrow.accessed).toEqual([]);
    const wide = onSaveOf({ access: { all_team_spaces: false, space_ids: [HERE] } });
    const next = { all_team_spaces: false, space_ids: [HERE, "spc_other"] };
    wide.save(next);
    expect(wide.accessed).toEqual([next]);
  });
});

describe("ConnectionShareEditor — the owner's space-scoped row", () => {
  const space: Partial<Props> = { scope: "space", rowSpaceId: HERE };
  const toggle = (checked: boolean) => (p: Record<string, unknown>) =>
    (p.onCheckedChange as (value: boolean) => void)(checked);

  it("offers one toggle, for its own space only", () => {
    const html = render(<ConnectionShareEditor {...base} {...space} />);
    expect(html).toContain(`share-toggle-${CONN}`);
    expect(html).not.toContain(`share-editor-${CONN}`);
    expect(html).toContain(i18n.t("settings:integration.connection.share.thisSpace"));
  });

  it("offers no share toggle when the row's space is not a shareable target", () => {
    const html = render(<ConnectionShareEditor {...base} {...space} targets={[]} />);
    expect(html).not.toContain(`share-toggle-${CONN}`);
    expect(html).toContain("Vous uniquement");
  });

  it("shares into and out of its space", () => {
    expect(actOn(space, `share-toggle-${CONN}`, toggle(true))).toEqual({
      shared: [HERE],
      unshared: [],
    });
    expect(
      actOn({ ...space, sharedSpaceIds: [HERE] }, `share-toggle-${CONN}`, toggle(false)),
    ).toEqual({ shared: [], unshared: [HERE] });
  });
});

describe("ConnectionShareEditor — a governor on a colleague's row", () => {
  const governor: Partial<Props> = {
    canShare: false,
    canUnshareHere: true,
    sharedHere: true,
  };

  it("removes the row from this space", () => {
    const click = (p: Record<string, unknown>) => (p.onClick as () => void)();
    expect(actOn(governor, `share-remove-here-${CONN}`, click)).toEqual({
      shared: [],
      unshared: [HERE],
    });
  });

  it("offers no share targets", () => {
    const html = render(<ConnectionShareEditor {...base} {...governor} />);
    expect(html).toContain(`share-remove-here-${CONN}`);
    expect(html).not.toContain(`share-editor-${CONN}`);
    expect(html).not.toContain(`share-toggle-${CONN}`);
  });

  it("is disabled while a pin or the default names the row here", () => {
    const tree = controls({ ...base, ...governor, lockHint: "épinglée" });
    expect(tree.get(`share-remove-here-${CONN}`)?.disabled).toBe(true);
  });
});

describe("ConnectionShareEditor — a plain member", () => {
  it("reads that the row is shared here, and edits nothing", () => {
    const html = render(
      <ConnectionShareEditor {...base} canShare={false} canUnshareHere={false} sharedHere={true} />,
    );
    expect(html).toContain(i18n.t("settings:integration.connection.share.sharedHere"));
    expect(html).not.toContain(`share-remove-here-${CONN}`);
    expect(html).not.toContain(`share-editor-${CONN}`);
  });

  it("shows a dash when the row is not shared here", () => {
    const html = render(
      <ConnectionShareEditor
        {...base}
        canShare={false}
        canUnshareHere={false}
        sharedHere={false}
      />,
    );
    expect(html).toContain("—");
    expect(html).not.toContain(i18n.t("settings:integration.connection.share.sharedHere"));
  });
});

describe("ConnectionScopeBadge", () => {
  it("names the scope and carries its explanation for a screen reader", () => {
    const org = render(<ConnectionScopeBadge scope="org" />);
    expect(org).toContain("Usage multi-espace");
    expect(org).toContain(i18n.t("settings:integration.connection.scope.orgHelp"));
    const space = render(<ConnectionScopeBadge scope="space" />);
    expect(space).toContain("Usage limité à un espace");
    expect(space).toContain(i18n.t("settings:integration.connection.scope.spaceHelp"));
  });
});
