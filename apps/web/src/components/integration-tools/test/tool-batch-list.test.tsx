// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { BatchTool, RefusedTool } from "../../../lib/tool-batch-decision.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolBatchDetail, ToolBatchList } = await import("../tool-batch-list.tsx");
const { ToolBatchRefusals } = await import("../tool-batch-refusals.tsx");

await i18nReady;

function batchTool(name: string, overrides: Partial<BatchTool> = {}): BatchTool {
  return {
    name,
    description: `Does ${name}`,
    readOnly: false,
    approved: null,
    permissions: undefined,
    items: [
      {
        name,
        fingerprint: `fp-${name}`,
        definition: { name, description: `Does ${name}` },
        approved: null,
      },
    ],
    ...overrides,
  };
}
const approved: BatchTool["approved"] = {
  fingerprint: "fp-old",
  definition: { name: "search", description: "Old words" },
  approved_by: "u_1",
  approved_at: "2026-12-01T00:00:00.000Z",
};
const nameOf = (id: string) => (id === "u_1" ? "Alice Martin" : null);

const list = (overrides: Partial<Parameters<typeof ToolBatchList>[0]> = {}) =>
  render(
    <ToolBatchList
      tools={[]}
      undecidable={[]}
      unticked={new Set()}
      onChange={() => {}}
      scoped={false}
      nameOf={nameOf}
      {...overrides}
    />,
  );
/** The opening tag carrying `testId`. */
const tag = (html: string, testId: string) =>
  new RegExp(`<[a-z]+ [^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";
const checked = (html: string, testId: string) =>
  /aria-checked="([^"]*)"/.exec(tag(html, testId))?.[1];
/** What the `<label>` of the box carrying `testId` says. */
const labelOf = (html: string, testId: string) => {
  const id = / id="([^"]*)"/.exec(tag(html, testId))?.[1];
  const label = html.split(`<label for="${id}"`)[1]?.split("</label>")[0] ?? "";
  return label.slice(label.indexOf(">") + 1).replace(/<[^>]*>/g, "");
};

describe("ToolBatchList", () => {
  const tools = [
    batchTool("list", { readOnly: true }),
    batchTool("get", { readOnly: true }),
    batchTool("delete"),
  ];

  it("ticks every tool but the unticked ones, each group saying its own state", () => {
    const html = list({ tools, unticked: new Set(["get"]) });
    expect(checked(html, "tool-batch-tick-list")).toBe("true");
    expect(checked(html, "tool-batch-tick-get")).toBe("false");
    expect(checked(html, "tool-batch-group-tick-readOnly")).toBe("mixed");
    expect(checked(html, "tool-batch-group-tick-write")).toBe("true");
    // One mixed group: one dash, no tick in its box.
    expect(html.split("lucide-minus")).toHaveLength(2);
    expect(html.split("lucide-check")).toHaveLength(4);
    expect(html).toContain(">1 sur 2<");
    expect(
      checked(list({ tools, unticked: new Set(["delete"]) }), "tool-batch-group-tick-write"),
    ).toBe("false");
  });

  it("names each box after its tool or group, and each button after what it opens", () => {
    const html = list({ tools });
    expect(labelOf(html, "tool-batch-group-tick-readOnly")).toBe("Lecture seule");
    expect(labelOf(html, "tool-batch-group-tick-write")).toBe("Écriture ou non précisé");
    expect(labelOf(html, "tool-batch-tick-delete")).toBe("delete");
    expect(tag(html, "tool-batch-open-delete")).toContain('aria-label="Examiner delete"');
    expect(tag(html, "tool-batch-open-delete")).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Outils du groupe « Lecture seule »"');
  });

  it("draws no group without a tool", () => {
    const html = list({ tools: [batchTool("delete")] });
    expect(html).not.toContain("tool-batch-group-readOnly");
    expect(html).toContain("tool-batch-group-write");
  });

  it("folds its groups past ten tools, mounting no row, the boxes and counts still there", () => {
    const many = Array.from({ length: 11 }, (_, i) => batchTool(`t${i}`, { readOnly: i > 0 }));
    const folded = list({ tools: many });
    expect(folded).not.toContain("tool-batch-row-");
    expect(checked(folded, "tool-batch-group-tick-readOnly")).toBe("true");
    expect(folded).toContain(">10 sur 10<");
    expect(folded).toContain(">1 sur 1<");
    expect(list({ tools: many.slice(1) })).toContain("tool-batch-row-t10");
  });

  it("marks a tool that replaces an approved definition, and only it", () => {
    expect(list({ tools: [batchTool("search", { approved })] })).toContain(">Définition modifiée<");
    expect(list({ tools: [batchTool("search")] })).not.toContain("Définition modifiée");
  });

  it("mounts no definition while the tools are folded", () => {
    const html = list({ tools });
    expect(html).not.toContain("tool-batch-detail-");
    expect(html).not.toContain("tool-definition-");
  });

  it("locks the boxes and leaves the definitions readable", () => {
    const html = list({ tools, disabled: true });
    expect(tag(html, "tool-batch-tick-list")).toContain("disabled");
    expect(tag(html, "tool-batch-group-tick-write")).toContain("disabled");
    expect(tag(html, "tool-batch-open-list")).not.toMatch(/ disabled=|aria-disabled="true"/);
  });

  it("says how many tools it leaves out, and why", () => {
    expect(list()).not.toContain("tool-batch-undecidable");
    expect(list({ undecidable: [{ name: "a", reason: "tooLarge" }] })).toContain(
      "1 outil en attente ne peut pas être approuvé : sa définition est trop volumineuse",
    );
    const mixed = list({
      undecidable: [
        { name: "a", reason: "tooLarge" },
        { name: "b", reason: "notListed" },
      ],
    });
    expect(mixed).toContain("2 outils en attente ne peuvent pas être approuvés");
    expect(mixed).toContain("ou aucune lecture du serveur ne les contient");
  });
});

describe("ToolBatchDetail", () => {
  it("shows what changed since the approval, once named", () => {
    const [item] = batchTool("search").items;
    const html = render(
      <ToolBatchDetail
        tool={batchTool("search", { approved, items: [{ ...item!, approved }] })}
        scoped={false}
        nameOf={nameOf}
      />,
    );
    expect(html).toContain("par Alice Martin");
    expect(html).toContain("tool-review-description-diff-search");
    expect(html).not.toContain("Définition 1 sur");
    expect(html).not.toContain("Scopes requis");
  });

  it("shows every definition of a tool listed at several, its scopes once", () => {
    const [item] = batchTool("search").items;
    const html = render(
      <ToolBatchDetail
        tool={batchTool("search", {
          permissions: { oauth: ["pages:read"] },
          items: [
            item!,
            { ...item!, fingerprint: "fp-2", definition: { description: "Second words" } },
          ],
        })}
        scoped
        nameOf={nameOf}
      />,
    );
    expect(html).toContain("Définition 1 sur 2");
    expect(html).toContain("Définition 2 sur 2");
    expect(html).toContain("Does search");
    expect(html).toContain("Second words");
    expect(html.split("Scopes requis")).toHaveLength(2);
  });
});

describe("ToolBatchRefusals", () => {
  it("names each refused tool under its reason", () => {
    const refused: RefusedTool[] = [
      { name: "a", code: "tool_snapshot_stale" },
      { name: "b", code: "tool_approvals_limit" },
      { name: "c", code: "tool_snapshot_stale" },
    ];
    const html = render(<ToolBatchRefusals refused={refused} />);
    expect(html).toContain("3 outils n’ont pas été approuvés");
    const [, stale, limit] = html.split(/data-testid="tool-batch-refused-/);
    expect(stale).toContain("à examiner de nouveau");
    expect(stale).toMatch(/>a<.*>c</);
    expect(stale).not.toContain(">b<");
    expect(limit).toContain("Nombre maximal de définitions approuvées");
    expect(limit).toContain(">b<");
  });

  it("draws nothing without a refusal", () => {
    expect(render(<ToolBatchRefusals refused={[]} />)).toBe("");
  });
});
