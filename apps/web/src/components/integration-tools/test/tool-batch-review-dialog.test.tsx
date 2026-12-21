// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { BatchTool } from "../../../lib/tool-batch-decision.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolBatchReviewActions, ToolBatchReviewBody } =
  await import("../tool-batch-review-dialog.tsx");

await i18nReady;

const batchTool = (name: string, approved: BatchTool["approved"] = null): BatchTool => ({
  name,
  description: `Does ${name}`,
  readOnly: false,
  approved,
  permissions: undefined,
  items: [{ name, fingerprint: `fp-${name}`, definition: { name }, approved }],
});
const TOOLS = [
  batchTool("create_note"),
  batchTool("search", {
    fingerprint: "fp-old",
    definition: { name: "search" },
    approved_by: null,
    approved_at: "2026-12-01T00:00:00.000Z",
  }),
];

const body = (props: Partial<ComponentProps<typeof ToolBatchReviewBody>> = {}) =>
  render(
    <ToolBatchReviewBody
      tools={TOOLS}
      undecidable={[]}
      unticked={new Set()}
      onChange={() => {}}
      scoped={false}
      nameOf={() => null}
      refused={[]}
      {...props}
    />,
  );
const actions = (props: Partial<ComponentProps<typeof ToolBatchReviewActions>> = {}) =>
  render(
    <ToolBatchReviewActions
      count={2}
      pending={null}
      onApprove={() => {}}
      onBlock={() => {}}
      {...props}
    />,
  );
const button = (html: string, id: string) =>
  new RegExp(`<button[^>]*data-testid="tool-batch-review-${id}"[^>]*>.*?</button>`).exec(
    html,
  )?.[0] ?? "";

describe("ToolBatchReviewBody", () => {
  it("shows the tools, what approving means, and what an unselected tool becomes", () => {
    const html = body();
    expect(html).toContain('data-testid="tool-batch-row-create_note"');
    expect(html).toContain('data-testid="tool-batch-row-search"');
    expect(html).toContain(">Définition modifiée<");
    expect(html).toContain("Les outils non sélectionnés restent à examiner.");
    expect(html).toContain("Approuver fige la définition affichée");
    expect(html).not.toContain("tool-batch-refused");
    expect(html).not.toContain("tool-batch-review-empty");
  });

  it("names the refused tools under the list read again", () => {
    const html = body({
      tools: [TOOLS[1]!],
      refused: [{ name: "search", code: "tool_snapshot_stale" }],
    });
    expect(html).not.toContain("tool-batch-row-create_note");
    expect(html.indexOf('data-testid="tool-batch-refused-tool_snapshot_stale"')).toBeGreaterThan(
      html.indexOf('data-testid="tool-batch-row-search"'),
    );
  });

  it("says nothing waits any more once the last pending tool is gone", () => {
    const html = body({ tools: [] });
    expect(html).toContain("Plus aucun outil n’attend de décision.");
    expect(html).not.toContain("Approuver fige");
  });

  it("keeps saying why the remaining tools cannot be approved", () => {
    const html = body({ tools: [], undecidable: [{ name: "huge", reason: "tooLarge" }] });
    expect(html).toContain('data-testid="tool-batch-undecidable"');
    expect(html).not.toContain("tool-batch-review-empty");
  });
});

describe("ToolBatchReviewActions", () => {
  it("counts the selection on both decisions", () => {
    const html = actions();
    expect(button(html, "approve")).toContain("Approuver 2 outils<");
    expect(button(html, "block")).toContain("Bloquer 2 outils<");
    expect(html).not.toContain("disabled=");
    const none = actions({ count: 0 });
    expect(button(none, "approve")).toContain("Approuver 0 outil<");
    expect(button(none, "block")).toContain("Bloquer 0 outil<");
  });

  it("disables both without a selection, and while either is written", () => {
    for (const html of [
      actions({ count: 0 }),
      actions({ pending: "approve" }),
      actions({ pending: "block" }),
    ]) {
      expect(button(html, "approve")).toContain('disabled=""');
      expect(button(html, "block")).toContain('disabled=""');
    }
  });
});
