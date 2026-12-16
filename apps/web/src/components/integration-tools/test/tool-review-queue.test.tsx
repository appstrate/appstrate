// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ReviewItem } from "../../../lib/integration-tool-policy.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolReviewDetail, ToolReviewList } = await import("../tool-review-queue.tsx");

await i18nReady;

const definition = (description: string, properties: Record<string, unknown>) => ({
  description,
  annotations: { readOnlyHint: false },
  inputSchema: { type: "object", properties, required: ["query"] },
});
const changed: ReviewItem = {
  name: "search",
  fingerprint: "fp-new",
  description: "Search pages and blocks",
  definition: definition("Search pages and blocks", {
    query: { type: "string" },
    cursor: { type: "string", description: "Next page" },
  }),
  hints: { readOnly: false, destructive: false },
  approved: {
    fingerprint: "fp-old",
    definition: definition("Search pages", {
      query: { type: "string" },
      page: { type: "integer" },
    }),
    approved_by: "u_1",
    approved_at: "2026-12-01T00:00:00.000Z",
  },
};
const fresh: ReviewItem = {
  name: "export",
  fingerprint: "fp-e",
  description: "Export a page",
  definition: { description: "Export a page", inputSchema: { type: "object", properties: {} } },
  hints: { readOnly: false, destructive: false },
  approved: null,
};
const nameOf = (id: string) => (id === "u_1" ? "Alice Martin" : null);

describe("ToolReviewDetail", () => {
  it("shows a changed description as a removed line and an added line", () => {
    const html = render(
      <ToolReviewDetail item={changed} row={undefined} scoped={false} nameOf={nameOf} />,
    );
    expect(html).toContain('data-testid="tool-review-description-diff-search"');
    expect(html).toMatch(/line-through[^>]*>.*Search pages</);
    expect(html).toContain("Search pages and blocks");
    expect(html).toContain("Définition modifiée");
    expect(html).toContain("Écriture selon le serveur");
    expect(html).toContain("par Alice Martin");
    // No OAuth auth: no scopes to show.
    expect(html).not.toContain("Scopes requis");
  });

  it("marks the parameters added, unchanged and removed since the approval", () => {
    const html = render(
      <ToolReviewDetail item={changed} row={undefined} scoped={false} nameOf={nameOf} />,
    );
    const change = (name: string) =>
      new RegExp(`data-testid="tool-review-param-${name}"(?: data-change="([a-z]+)")?`).exec(
        html,
      )?.[1] ?? null;
    expect(change("query")).toBeNull();
    expect(change("cursor")).toBe("added");
    expect(change("page")).toBe("removed");
  });

  it("reads a new tool's description and folds its raw definition", () => {
    const html = render(
      <ToolReviewDetail
        item={fresh}
        row={{ permissions: { oauth: ["pages:read"] } }}
        scoped
        nameOf={nameOf}
      />,
    );
    expect(html).not.toContain("tool-review-description-diff-");
    expect(html).toContain("Export a page");
    expect(html).toContain(">Nouveau<");
    expect(html).toContain("Aucune annotation du serveur");
    expect(html).toContain("Aucun paramètre.");
    expect(html).toContain("Scopes requis");
    expect(html).toContain("pages:read");
    expect(html).toContain("Voir la définition brute (JSON)");
  });
});

describe("ToolReviewList", () => {
  it("marks the tool read as current and the decided ones", () => {
    const html = render(
      <ToolReviewList
        items={[changed, fresh]}
        current={`export\0fp-e`}
        decided={new Map([[`search\0fp-new`, "blocked" as const]])}
        onSelect={() => {}}
      />,
    );
    expect(html).toMatch(/aria-current="true"[^>]*data-testid="tool-review-item-export"/);
    expect(html).not.toMatch(/aria-current="true"[^>]*data-testid="tool-review-item-search"/);
    expect(html).toContain(">Bloqué<");
    expect(html).toContain(">Écriture<");
  });
});
