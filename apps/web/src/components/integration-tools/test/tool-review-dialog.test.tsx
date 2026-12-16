// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ReviewItem } from "../../../lib/integration-tool-policy.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolReviewBody } = await import("../tool-review-dialog.tsx");

await i18nReady;

const definition = (description: string, properties: Record<string, unknown>) => ({
  description,
  inputSchema: { type: "object", properties, required: ["query"] },
});
const changed: ReviewItem = {
  name: "search",
  fingerprint: "fp-new",
  definition: definition("Search pages and blocks", {
    query: { type: "string" },
    cursor: { type: "string", description: "Next page" },
  }),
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
  definition: { description: "Export a page", inputSchema: { type: "object", properties: {} } },
  approved: null,
};
const nameOf = (id: string) => (id === "u_1" ? "Alice Martin" : null);

describe("ToolReviewBody", () => {
  it("shows what changed since the approval: the description's lines, then each parameter", () => {
    const html = render(
      <ToolReviewBody item={changed} row={undefined} scoped={false} nameOf={nameOf} />,
    );
    expect(html).toContain('data-testid="tool-review-description-diff-search"');
    expect(html).toMatch(/line-through[^>]*>.*Search pages</);
    expect(html).toContain("Search pages and blocks");
    expect(html).toContain(">Définition modifiée<");
    expect(html).toContain("par Alice Martin");
    // No OAuth auth: no scopes to show.
    expect(html).not.toContain("Scopes requis");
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
      <ToolReviewBody
        item={fresh}
        row={{ permissions: { oauth: ["pages:read"] } }}
        scoped
        nameOf={nameOf}
      />,
    );
    expect(html).not.toContain("tool-review-description-diff-");
    expect(html).toContain("Export a page");
    expect(html).toContain(">À examiner<");
    expect(html).toContain("Aucun paramètre.");
    expect(html).toContain("Scopes requis");
    expect(html).toContain("pages:read");
    expect(html).toContain("Voir la définition brute (JSON)");
    // What approving fixes, under the definition it fixes.
    expect(html).toContain('data-testid="tool-review-scope"');
  });

  it("says a definition past the size cap was not kept, with nothing to read nor diff", () => {
    const html = render(
      <ToolReviewBody
        item={{ ...changed, definition: null }}
        row={undefined}
        scoped={false}
        nameOf={nameOf}
      />,
    );
    expect(html).toContain("Définition trop volumineuse, non conservée.");
    expect(html).not.toContain("tool-review-params-");
    expect(html).not.toContain("tool-review-description-diff-");
    expect(html).not.toContain('data-testid="tool-definition-search"');
    expect(html).toContain('data-testid="tool-review-scope"');
  });
});
