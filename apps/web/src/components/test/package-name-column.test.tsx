// SPDX-License-Identifier: Apache-2.0

/**
 * The package name cell keeps one second line describing the package: the description and the
 * keywords, else the identifier, and its spaces across spaces. The other columns compare rows:
 * an agent's integrations, state and run, the number of agents using any other package.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { CardItem } from "../../lib/package-card-item.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { usePackageColumns, usePackageNameColumn } = await import("../package-columns.tsx");
const { render } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const item = (description?: string | null, keywords?: string[]): CardItem => ({
  id: "@appstrate/agent-test",
  displayName: "Agent test",
  description,
  keywords,
  type: "agent",
});

function NameCell({ item, spanning = false }: { item: CardItem; spanning?: boolean }) {
  return usePackageNameColumn("agent", spanning).cell(item);
}

describe("the package name column", () => {
  it("shows the description, not the identifier, when there is one", () => {
    const html = render(<NameCell item={item("Trie le courrier")} />);
    expect(html).toContain("Trie le courrier");
    expect(html).not.toContain("@appstrate/agent-test");
  });

  it.each([null, "", undefined])("falls back to the identifier when description is %p", (d) => {
    const html = render(<NameCell item={item(d)} />);
    expect(html).toMatch(/class="[^"]*font-mono[^"]*"[^>]*>@appstrate\/agent-test</);
    expect(html).toContain('title="@appstrate/agent-test"');
  });

  it("does not print the identifier twice when the name already is the identifier", () => {
    const html = render(
      <NameCell item={{ ...item(null), displayName: "@appstrate/agent-test" }} />,
    );
    expect(html.split(">@appstrate/agent-test<")).toHaveLength(2);
    expect(html).toContain("—");
  });

  it("follows the description with the keywords, the whole line on hover", () => {
    const html = render(<NameCell item={item("Trie le courrier", ["mail", "tri"])} />);
    expect(html).toContain('title="Trie le courrier · mail · tri"');
    expect(html).toContain(">Trie le courrier · mail · tri<");
  });

  it("describes by its keywords alone, in text and not as an identifier, without a description", () => {
    const html = render(<NameCell item={item(null, ["mail", "tri"])} />);
    expect(html).toContain(">mail · tri<");
    expect(html).not.toContain("font-mono");
    expect(html).not.toContain("@appstrate/agent-test");
  });

  it("ends its line with the package's spaces across spaces, and names none in one space", () => {
    const row = { ...item("Trie le courrier"), homeSpaceId: "spc_b", spaceIds: ["spc_b", "spc_a"] };
    const queryClient = memberSpaceClient(["spc_a", "spc_b"].map((id) => testSpace(id, [])));
    const across = renderInSpace(<NameCell item={row} spanning />, {
      spanning: true,
      readSpace: false,
      queryClient,
    });
    expect(across).toContain(">Studio<");
    expect(across).toContain('aria-label="Actif aussi dans Atelier"');
    // Whole up to half the line: the description ellipsizes first.
    expect(across).toMatch(/class="[^"]*max-w-1\/2[^"]*shrink-0[^"]*before:content-\['·'\]/);
    const here = renderInSpace(<NameCell item={row} />, { spanning: false, queryClient });
    expect(here).not.toContain(">Studio<");
  });
});

/** The ids of a column set, as its table would lay them out. */
function ColumnIds({ holds, spanning }: { holds: "agent" | "skill"; spanning?: boolean }) {
  return <>{usePackageColumns(holds, spanning).map((column) => `[${column.id}]`)}</>;
}

/** The skill table's Agents column: its header, its alignment, then its cell. */
function UsedByCell({ usedByAgents }: { usedByAgents?: number }) {
  const usedBy = usePackageColumns("skill").find((column) => column.id === "usedBy")!;
  return (
    <>
      {`${usedBy.header}|${usedBy.align}|`}
      {usedBy.cell({ ...item(null), type: "skill", usedByAgents })}
    </>
  );
}

describe("the package column set", () => {
  it("keeps the integrations, state and run for agents, and counts the agents using a skill", () => {
    expect(render(<ColumnIds holds="agent" />)).toBe(
      "[name][origin][integrations][state][actions]",
    );
    expect(render(<ColumnIds holds="skill" />)).toBe("[name][origin][usedBy]");
  });

  it("names the spaces on the sub-line, not in a column of their own, across spaces", () => {
    expect(render(<ColumnIds holds="agent" spanning />)).toBe(
      "[name][origin][integrations][state][actions]",
    );
    expect(render(<ColumnIds holds="skill" spanning />)).toBe("[name][origin][usedBy]");
  });

  it("draws the count at the end, muted at zero, a dash when unknown, the organization on hover", () => {
    const cell = (usedByAgents?: number) =>
      render(<UsedByCell usedByAgents={usedByAgents} />).replace(/&#x27;/g, "'");
    const two = cell(2);
    expect(two.startsWith("Agents|end|")).toBe(true);
    expect(two).toContain(">2<");
    expect(two).toContain("tabular-nums");
    expect(two).not.toContain("text-muted-foreground");
    expect(two).toContain('title="Utilisé par 2 agents de l\'organisation"');
    expect(cell(0)).toMatch(/class="[^"]*text-muted-foreground[^"]*"[^>]*>0</);
    expect(cell(undefined)).toContain("—");
  });
});
