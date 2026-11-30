// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import { reviewItems, type ToolPolicy } from "../../../lib/integration-tool-policy.ts";
import type {
  ToolDeclaration,
  ToolPolicyControls,
  ToolPolicyWrites,
} from "../integration-tool-policy-section.tsx";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { IntegrationToolPolicySection, ToolPolicyView, ToolReviewActions, ToolReviewBody } =
  await import("../integration-tool-policy-section.tsx");

await i18nReady;

type Row = {
  name: string;
  status?: "available" | "missing" | "pending" | "blocked";
  origin?: "declared" | "approved" | "listed";
};
type Level = "space" | "organization";
const approval = (name: string, fingerprint: string, definition = {}, level: Level = "space") => ({
  tool_name: name,
  fingerprint,
  definition,
  approved_by: null,
  approved_at: "2026-11-01T00:00:00.000Z",
  level,
});
const blocked = (name: string, level: Level = "space") => ({
  tool_name: name,
  blocked_by: null,
  blocked_at: "2026-11-02T00:00:00.000Z",
  level,
});
const empty: ToolPolicy = { listed: [], approvals: [], blocks: [] };

/** A level's writes; `pending` decides which tool waits, each call lands in `calls`. */
const writes = (
  calls: string[] = [],
  pending: (action: string, name: string) => boolean = () => false,
): ToolPolicyWrites => ({
  isPending: pending,
  isBusy: (name) =>
    (["approve", "revoke", "block", "unblock"] as const).some((action) => pending(action, name)),
  approve: (items) => calls.push(`approve:${items.map((i) => i.name).join(",")}`),
  block: (name) => calls.push(`block:${name}`),
  revoke: (name) => calls.push(`revoke:${name}`),
  unblock: (name) => calls.push(`unblock:${name}`),
});

/** Renders the view and hands back the controls the table would receive. */
function view(
  policy: ToolPolicy | null,
  tools: Row[],
  options: {
    review?: boolean;
    declaration?: ToolDeclaration;
    space?: ToolPolicyWrites;
    organization?: ToolPolicyWrites;
  } = {},
) {
  let controls!: ToolPolicyControls;
  const html = render(
    <ToolPolicyView
      policy={policy}
      tools={tools}
      review={options.review ?? true}
      declaration={options.declaration}
      space={options.space ?? writes()}
      organization={options.organization}
    >
      {(c) => {
        controls = c;
        return null;
      }}
    </ToolPolicyView>,
  );
  const visible = (name: string) => controls.rowActions({ name }).filter((a) => !a.hidden);
  const ids = (name: string) => visible(name).map((action) => action.id);
  return { html, controls, ids, visible };
}

/**
 * The review dialog's body and footer for one waiting tool (the dialog is a portal, which a static
 * render draws nothing of): what a reader reads, and the decisions offered beside it.
 */
function review(
  policy: ToolPolicy,
  tools: Row[],
  name: string,
  options: { review?: boolean; space?: ToolPolicyWrites; organization?: ToolPolicyWrites } = {},
) {
  const item = reviewItems(tools, policy).find((candidate) => candidate.name === name)!;
  const governed = policy.approvals.some(
    (row) => row.tool_name === name && row.level === "organization",
  );
  const space = options.space ?? writes();
  const busy = space.isBusy(name) || (options.organization?.isBusy(name) ?? false);
  return render(
    <>
      <ToolReviewBody item={item} governed={governed} organization={!!options.organization} />
      <ToolReviewActions
        item={item}
        governed={governed}
        review={options.review ?? true}
        organization={options.organization}
        space={space}
        busy={busy}
        onApprove={() => {}}
        onAsk={() => {}}
      />
    </>,
  );
}

describe("ToolPolicyView review", () => {
  it("shows a pending tool with its definition, as a diff against the approval it replaces, and the way to act", () => {
    const html = review(
      {
        listed: [{ name: "search", fingerprint: "b", definition: { description: "Search v2" } }],
        approvals: [approval("search", "a", { description: "Search v1" })],
        blocks: [],
      },
      [{ name: "search", status: "pending" }],
      "search",
    );
    expect(html).toContain('data-testid="tool-review-search"');
    expect(html).toContain("Définition modifiée depuis l’approbation");
    expect(html).toContain('aria-label="Approuver search"');
    expect(html).toContain('aria-label="Bloquer search"');
    // The diff's header names both sides; its Monaco body renders client-side only.
    expect(html).toContain("Définition approuvée");
    expect(html).toContain("Définition actuelle");
  });

  it("says that an approval covers the listed definition, not what the server does", () => {
    const html = review(
      { listed: [{ name: "search", fingerprint: "b", definition: {} }], approvals: [], blocks: [] },
      [{ name: "search", status: "pending" }],
      "search",
    );
    expect(html).toContain("Cela ne garantit pas ce que fait le serveur");
  });

  it("shows a first definition as a JSON tree, with no diff", () => {
    const html = review(
      {
        listed: [
          {
            name: "search",
            fingerprint: "a",
            definition: { description: "Search v1", marker: "UniqueField" },
          },
        ],
        approvals: [],
        blocks: [],
      },
      [{ name: "search", status: "pending" }],
      "search",
    );
    expect(html).toContain("Non déclaré par l’intégration");
    expect(html).toContain("Définition listée par le serveur");
    expect(html).toContain("UniqueField");
    expect(html).not.toContain("Définition approuvée");
  });

  it("labels a hint a server declares about a tool as its own, and shows none it did not", () => {
    const html = review(
      {
        listed: [
          { name: "read", fingerprint: "r", definition: { annotations: { readOnlyHint: true } } },
        ],
        approvals: [],
        blocks: [],
      },
      [{ name: "read", status: "pending" }],
      "read",
    );
    expect(html).toContain("Lecture seule selon le serveur");
    expect(html).not.toContain("Destructif selon le serveur");
  });

  it("reviews a pending tool no listing carries, with the way to read the server and nothing to approve", () => {
    const tools: Row[] = [{ name: "ghost", status: "pending" }];
    const html = review(empty, tools, "ghost");
    expect(html).toContain('data-testid="tool-review-ghost"');
    expect(html).toContain("Relire le serveur");
    expect(html).not.toContain('aria-label="Approuver ghost"');
    expect(html).toContain('aria-label="Bloquer ghost"');
    expect(view(empty, tools).ids("ghost")).toEqual(["review", "block"]);
  });

  it("explains a definition too large to keep", () => {
    const html = review(
      { listed: [{ name: "big", fingerprint: "x", definition: null }], approvals: [], blocks: [] },
      [{ name: "big", status: "pending" }],
      "big",
    );
    expect(html).toContain("Définition trop volumineuse, non conservée");
  });

  const waiting = (count: number) => ({
    policy: {
      listed: Array.from({ length: count }, (_, i) => ({
        name: `tool_${i}`,
        fingerprint: `fp${i}`,
        definition: { description: `Tool ${i}` },
      })),
      approvals: [],
      blocks: [],
    },
    tools: Array.from({ length: count }, (_, i) => ({
      name: `tool_${i}`,
      status: "pending" as const,
    })),
  });

  it("counts the waiting definitions above the table, with the way into their review", () => {
    const three = waiting(3);
    const html = view(three.policy, three.tools).html;
    expect(html).toContain('data-testid="tool-review-notice"');
    expect(html).toContain("3 outils attendent une décision");
    expect(html).toContain('data-testid="tool-review-start"');
    const one = waiting(1);
    expect(view(one.policy, one.tools).html).toContain("1 outil attend une décision");
  });

  it("draws no notice when nothing waits, nor before the policy is read, nor for a reader who cannot decide", () => {
    expect(view(empty, [{ name: "export", status: "blocked" }]).html).not.toContain(
      "tool-review-notice",
    );
    expect(view(null, [{ name: "export", status: "pending" }]).html).not.toContain(
      "tool-review-notice",
    );
    const two = waiting(2);
    expect(view(two.policy, two.tools, { review: false }).html).not.toContain("tool-review-notice");
  });

  it("opens a waiting tool's review from its row, and only a waiting tool's", () => {
    const two = waiting(2);
    const { controls, ids } = view(two.policy, [
      ...two.tools,
      { name: "plain", status: "available", origin: "declared" },
    ]);
    expect(controls.reviewable("tool_0")).toBe(true);
    expect(controls.reviewable("plain")).toBe(false);
    expect(ids("tool_0")[0]).toBe("review");
    expect(ids("plain")).not.toContain("review");
  });

  it("offers « Approuver tout » in the list menu from two approvable tools", () => {
    const listIds = (policy: ToolPolicy, tools: Row[], options = {}) =>
      view(policy, tools, options).controls.listActions.map((action) => action.id);
    const two = waiting(2);
    expect(listIds(two.policy, two.tools)).toEqual(["approve-all"]);
    const one = waiting(1);
    expect(listIds(one.policy, one.tools)).toEqual([]);
    expect(listIds(two.policy, two.tools, { review: false })).toEqual([]);
  });

  it("spins and locks only the clicked tool, its buttons and its row", () => {
    const two = waiting(2);
    const space = writes([], (action, name) => action === "approve" && name === "tool_0");
    const button = (html: string, label: string) =>
      new RegExp(`<button[^>]*aria-label="${label}"[^>]*>(?:(?!</button>).)*</button>`, "s").exec(
        html,
      )?.[0] ?? "";
    const first = review(two.policy, two.tools, "tool_0", { space });
    expect(button(first, "Approuver tool_0")).toContain("animate-spin");
    expect(button(first, "Approuver tool_0")).toContain('disabled=""');
    expect(button(first, "Bloquer tool_0")).not.toContain("animate-spin");
    expect(button(first, "Bloquer tool_0")).toContain('disabled=""');
    const second = review(two.policy, two.tools, "tool_1", { space });
    for (const label of ["Approuver tool_1", "Bloquer tool_1"]) {
      expect(button(second, label)).not.toContain('disabled=""');
    }
    const { controls } = view(two.policy, two.tools, { space });
    expect(controls.isBusy("tool_0")).toBe(true);
    expect(controls.isBusy("tool_1")).toBe(false);
  });
});

describe("ToolPolicyView row actions", () => {
  const policy: ToolPolicy = {
    listed: [
      { name: "waiting", fingerprint: "w", definition: {} },
      { name: "twice", fingerprint: "t1", definition: {} },
      { name: "twice", fingerprint: "t2", definition: {} },
    ],
    approvals: [approval("approved", "p")],
    blocks: [blocked("shut"), blocked("gone")],
  };
  const tools: Row[] = [
    { name: "waiting", status: "pending", origin: "listed" },
    { name: "twice", status: "pending", origin: "listed" },
    { name: "approved", status: "available", origin: "approved" },
    { name: "shut", status: "blocked", origin: "listed" },
    { name: "plain", status: "available", origin: "declared" },
  ];

  it("offers each tool the deeds its state allows", () => {
    const { ids } = view(policy, tools);
    // Approving is the review's, beside the definition: never a blind row deed.
    expect(ids("waiting")).toEqual(["review", "block"]);
    expect(ids("twice")).toEqual(["review", "block"]);
    expect(ids("approved")).toEqual(["revoke", "block"]);
    expect(ids("shut")).toEqual(["unblock"]);
    expect(ids("plain")).toEqual(["block"]);
  });

  it("draws the withdrawal and the block as destructive deeds", () => {
    const { visible } = view(policy, tools);
    const destructive = (name: string) =>
      visible(name)
        .filter((action) => action.destructive)
        .map((action) => action.id);
    expect(destructive("approved")).toEqual(["revoke", "block"]);
    expect(destructive("waiting")).toEqual(["block"]);
  });

  it("keeps a block the catalog no longer carries as a row to unblock", () => {
    const { controls, ids } = view(policy, tools);
    expect(controls.extraRows).toEqual([{ name: "gone", status: "blocked", block_level: "space" }]);
    expect(ids("gone")).toEqual(["unblock"]);
  });

  it("unblocks by name, under a test id", () => {
    const calls: string[] = [];
    const { visible } = view(policy, tools, { space: writes(calls) });
    const [unblock] = visible("shut");
    expect(unblock!.testId).toBe("tool-unblock-shut");
    unblock!.onSelect?.();
    expect(calls).toEqual(["unblock:shut"]);
  });

  it("locks a busy row's deeds", () => {
    const { visible } = view(policy, tools, { space: writes([], (_, name) => name === "waiting") });
    const deeds = visible("waiting").filter((action) => action.id !== "review");
    expect(deeds.length).toBeGreaterThan(0);
    expect(deeds.every((action) => action.disabled)).toBe(true);
    // Reading the definition is no deed: it stays open while the write runs.
    expect(visible("waiting").find((action) => action.id === "review")?.disabled).toBeFalsy();
    expect(visible("plain").some((action) => action.disabled)).toBe(false);
  });

  it("pins a usable tool holding no approval at its listed definitions, from its row", () => {
    const listedPolicy: ToolPolicy = {
      ...policy,
      listed: [
        ...policy.listed,
        { name: "plain", fingerprint: "p1", definition: {} },
        { name: "plain", fingerprint: "p2", definition: {} },
        { name: "plain", fingerprint: "big", definition: null },
        { name: "approved", fingerprint: "p", definition: {} },
      ],
    };
    const approved: { name: string; fingerprint: string }[][] = [];
    const { ids, controls } = view(listedPolicy, tools, {
      space: { ...writes(), approve: (items) => approved.push(items) },
    });
    expect(ids("plain")).toEqual(["pin", "block"]);
    // Already pinned, or waiting for a review: no row pin.
    expect(ids("approved")).toEqual(["revoke", "block"]);
    expect(ids("waiting")).toEqual(["review", "block"]);
    controls
      .rowActions({ name: "plain" })
      .find((action) => action.id === "pin")
      ?.onSelect?.();
    expect(approved).toEqual([
      [
        { name: "plain", fingerprint: "p1" },
        { name: "plain", fingerprint: "p2" },
      ],
    ]);
  });

  it("offers no decision to a reader who cannot configure, nor before the policy is read", () => {
    expect(view(policy, tools, { review: false }).ids("waiting")).toEqual([]);
    expect(view(null, tools).ids("waiting")).toEqual([]);
  });
});

describe("ToolPolicyView organization level", () => {
  const policy: ToolPolicy = {
    listed: [{ name: "waiting", fingerprint: "w", definition: {} }],
    approvals: [approval("org_ok", "o", {}, "organization"), approval("both", "b")],
    blocks: [
      blocked("org_shut", "organization"),
      blocked("space_shut"),
      blocked("org_gone", "organization"),
    ],
  };
  const tools: Row[] = [
    { name: "waiting", status: "pending", origin: "listed" },
    { name: "org_ok", status: "available", origin: "approved" },
    { name: "both", status: "available", origin: "approved" },
    { name: "org_shut", status: "blocked", origin: "listed" },
    { name: "space_shut", status: "blocked", origin: "listed" },
  ];

  it("offers a space reader no deed on the organization's rows", () => {
    const { ids } = view(policy, tools);
    // The organization's block and approval are not the space's to lift or withdraw.
    expect(ids("org_shut")).toEqual([]);
    expect(ids("org_ok")).toEqual(["block"]);
    expect(ids("space_shut")).toEqual(["unblock"]);
    expect(ids("both")).toEqual(["revoke", "block"]);
  });

  it("offers a holder of org-integrations:configure the organization's deeds beside the space's", () => {
    const { ids } = view(policy, tools, { organization: writes() });
    expect(ids("org_shut")).toEqual(["orgUnblock"]);
    expect(ids("org_ok")).toEqual(["block", "orgRevoke", "orgBlock"]);
    expect(ids("space_shut")).toEqual(["unblock", "orgBlock"]);
    expect(ids("waiting")).toEqual(["review", "block", "orgBlock"]);
  });

  it("offers the organization's pin beside the space's, on a tool the organization has not approved", () => {
    const listedPolicy: ToolPolicy = {
      ...policy,
      listed: [
        ...policy.listed,
        { name: "plain", fingerprint: "p1", definition: {} },
        { name: "org_ok", fingerprint: "o", definition: {} },
      ],
    };
    const rows: Row[] = [...tools, { name: "plain", status: "available", origin: "declared" }];
    const { ids } = view(listedPolicy, rows, { organization: writes() });
    expect(ids("plain")).toEqual(["pin", "block", "orgPin", "orgBlock"]);
    expect(ids("org_ok")).toEqual(["block", "orgRevoke", "orgBlock"]);
  });

  it("offers the organization's deeds alone to a reader who cannot decide for the space", () => {
    const { ids } = view(policy, tools, { review: false, organization: writes() });
    expect(ids("waiting")).toEqual(["review", "orgBlock"]);
    expect(ids("org_shut")).toEqual(["orgUnblock"]);
    const html = review(policy, tools, "waiting", { review: false, organization: writes() });
    expect(html).toContain('data-testid="tool-review-waiting"');
    expect(html).toContain('aria-label="Approuver waiting pour l’organisation"');
    expect(html).not.toContain('aria-label="Approuver waiting"');
    expect(html).not.toContain('aria-label="Bloquer waiting"');
  });

  it("offers no space « Approuver tout » to a reader who decides for the organization alone", () => {
    const two: ToolPolicy = {
      listed: [
        { name: "a", fingerprint: "a", definition: {} },
        { name: "b", fingerprint: "b", definition: {} },
      ],
      approvals: [],
      blocks: [],
    };
    const rows: Row[] = [
      { name: "a", status: "pending" },
      { name: "b", status: "pending" },
    ];
    expect(view(two, rows, { review: false, organization: writes() }).controls.listActions).toEqual(
      [],
    );
  });

  it("lifts the organization's block by name, through the organization's writes", () => {
    const calls: string[] = [];
    const { visible } = view(policy, tools, { organization: writes(calls) });
    const [unblock] = visible("org_shut");
    expect(unblock!.testId).toBe("tool-orgUnblock-org_shut");
    unblock!.onSelect?.();
    expect(calls).toEqual(["unblock:org_shut"]);
  });

  it("keeps an organization block the catalog no longer carries as a row shown as the organization's", () => {
    const { controls, ids } = view(policy, tools, { organization: writes() });
    expect(controls.extraRows).toEqual([
      { name: "org_gone", status: "blocked", block_level: "organization" },
    ]);
    expect(ids("org_gone")).toEqual(["orgUnblock"]);
  });

  it("puts « Approuver pour l'organisation » in a review, for the organization's holder only", () => {
    const aria = 'aria-label="Approuver waiting pour l’organisation"';
    expect(review(policy, tools, "waiting", { organization: writes() })).toContain(aria);
    expect(review(policy, tools, "waiting")).not.toContain(aria);
  });

  describe("a tool the organization approved, whose definition moved", () => {
    // `moved` holds an organization approval of `m1`; the server lists `m2`. Even a space
    // approval row of it (which the server never lists for such a tool) offers nothing.
    const moved: ToolPolicy = {
      listed: [
        { name: "moved", fingerprint: "m2", definition: { description: "v2" } },
        { name: "waiting", fingerprint: "w", definition: {} },
      ],
      approvals: [
        approval("moved", "m1", { description: "v1" }, "organization"),
        approval("moved", "s1"),
      ],
      blocks: [],
    };
    const rows: Row[] = [
      { name: "moved", status: "pending", origin: "approved" },
      { name: "waiting", status: "pending", origin: "listed" },
    ];

    it("offers no space approve, pin or withdrawal", () => {
      const { ids, controls } = view(moved, rows);
      expect(ids("moved")).toEqual(["review", "block"]);
      const html = review(moved, rows, "moved");
      expect(html).toContain('data-testid="tool-review-moved"');
      expect(html).not.toContain('aria-label="Approuver moved"');
      // « Approuver tout » counts only what the space may approve: one tool, so no entry.
      expect(controls.listActions).toEqual([]);
    });

    it("tells a space holder that the organization must review it", () => {
      const html = review(moved, rows, "moved");
      expect(html).toContain('data-testid="tool-review-organization-moved"');
      expect(html).toContain("seule l’organisation peut approuver sa nouvelle définition");
      expect(review(moved, rows, "waiting")).not.toContain(
        'data-testid="tool-review-organization-waiting"',
      );
    });

    it("offers the organization's approval to its holder instead", () => {
      const html = review(moved, rows, "moved", { organization: writes() });
      expect(html).toContain('aria-label="Approuver moved pour l’organisation"');
      expect(html).not.toContain('aria-label="Approuver moved"');
      expect(html).not.toContain('data-testid="tool-review-organization-moved"');
    });
  });

  it("locks a row while the organization's write on it is in flight", () => {
    const { controls, visible } = view(policy, tools, {
      organization: { ...writes(), isBusy: (name) => name === "waiting" },
    });
    expect(controls.isBusy("waiting")).toBe(true);
    const deeds = visible("waiting").filter((action) => action.id !== "review");
    expect(deeds.every((action) => action.disabled)).toBe(true);
    expect(controls.isBusy("org_ok")).toBe(false);
  });
});

describe("ToolPolicyView declaration", () => {
  const catalog: Row[] = [
    { name: "search", status: "pending", origin: "listed" },
    { name: "open", status: "available", origin: "listed" },
    { name: "mine", status: "available", origin: "declared" },
    { name: "gone", status: "missing", origin: "approved" },
  ];
  const declaration = (declared: string[] = []) => {
    const calls: string[][] = [];
    const value: ToolDeclaration = {
      declared: new Set(declared),
      declare: (names) => calls.push(names),
    };
    return { value, calls };
  };
  const declareIds = (ids: (name: string) => string[], names: string[]) =>
    names.filter((name) => ids(name).includes("declare"));

  it("offers to declare reviewed and unreviewed listed tools, never the declared ones nor the missing ones", () => {
    const { ids } = view(empty, catalog, { declaration: declaration().value });
    expect(declareIds(ids, ["search", "open", "mine", "gone"])).toEqual(["search", "open"]);
  });

  it("declares one tool, or every listed one from the list menu", () => {
    const { value, calls } = declaration();
    const { controls } = view(empty, catalog, { declaration: value });
    controls
      .rowActions({ name: "open" })
      .find((action) => action.id === "declare")
      ?.onSelect?.();
    controls.listActions[0]!.onSelect?.();
    expect(calls).toEqual([["open"], ["search", "open"]]);
    expect(controls.listActions[0]!.testId).toBe("tool-declare-all");
  });

  it("drops a declared tool's deed, and the list deed when none remains", () => {
    const { ids, controls } = view(empty, catalog, {
      declaration: declaration(["search", "open"]).value,
    });
    expect(declareIds(ids, ["search", "open"])).toEqual([]);
    expect(controls.listActions).toEqual([]);
  });

  it("offers nothing to declare without a declaration", () => {
    const { ids, controls } = view(empty, catalog);
    expect(declareIds(ids, ["search", "open"])).toEqual([]);
    expect(controls.listActions).toEqual([]);
  });

  it("keeps the declarations and drops the decisions for a reader who cannot configure", () => {
    const { html, ids, controls } = view(empty, catalog, {
      review: false,
      declaration: declaration().value,
    });
    expect(ids("search")).toEqual(["declare"]);
    expect(controls.reviewable("search")).toBe(false);
    expect(html).not.toContain("tool-review-notice");
  });
});

describe("IntegrationToolPolicySection", () => {
  const table = (controls: ToolPolicyControls) => (
    <p data-testid="table">{controls.rowActions({ name: "export_notes" }).length}</p>
  );
  const tools = [{ name: "export_notes", status: "pending" as const, origin: "listed" as const }];

  it("draws the table alone without access", () => {
    const html = render(
      <IntegrationToolPolicySection tools={tools}>{table}</IntegrationToolPolicySection>,
    );
    expect(html).toContain('<p data-testid="table">0</p>');
    expect(html).not.toContain("integration-tool-policy");
  });

  it("frames the table with the banner, and draws no notice while the policy loads", () => {
    const html = render(
      <IntegrationToolPolicySection
        access={{ packageId: "@acme/crm", review: true, banner: <i data-testid="banner" /> }}
        tools={tools}
      >
        {table}
      </IntegrationToolPolicySection>,
    );
    expect(html.indexOf('data-testid="banner"')).toBeLessThan(html.indexOf('data-testid="table"'));
    expect(html).not.toContain("tool-review-notice");
  });
});
