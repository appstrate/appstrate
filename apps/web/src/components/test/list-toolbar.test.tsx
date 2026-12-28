// SPDX-License-Identifier: Apache-2.0

/**
 * The list toolbar: which controls it puts on the line, and the filter row its button opens.
 *
 * The filter menus are popovers and stay unmounted until a pointer opens
 * them; the plain document has none, so the ticking rule is tested
 * through `toggleValue` and `pickedValues` directly.
 */

import { describe, it, expect } from "bun:test";
import { useState } from "react";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { FilterSpec } from "../list-toolbar.tsx";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { KeysetListFooter, ListFooter, ListToolbar } = await import("../list-toolbar.tsx");
const { narrowingCount, pickedValues, readerFiltered } = await import("../../lib/list-filters.ts");
const { toggleValue } = await import("../../lib/toggle-value.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { render } = await import("../../test/render.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount } = inAcme(container);

function filters(over: Partial<Record<"status" | "kind", string[]>> = {}): FilterSpec[] {
  return [
    {
      id: "status",
      label: "Statut",
      values: over.status ?? [],
      options: [
        { value: "failed", label: "échoué" },
        { value: "success", label: "succès" },
        { value: "timeout", label: "timeout" },
      ],
      onChange: () => {},
    },
    {
      id: "kind",
      label: "Type",
      values: over.kind ?? [],
      options: [
        { value: "inline", label: "Inline" },
        { value: "package", label: "Agents" },
      ],
      onChange: () => {},
    },
  ];
}

describe("ticking a value", () => {
  it("adds it, and unticking removes it", () => {
    expect(toggleValue([], "failed")).toEqual(["failed"]);
    expect(toggleValue(["failed"], "timeout")).toEqual(["failed", "timeout"]);
    expect(toggleValue(["failed", "timeout"], "failed")).toEqual(["timeout"]);
  });

  it("does nothing else — ticking the last box keeps every tick", () => {
    // "All ticked" is not collapsed to "nothing ticked": Kind has two values,
    // so the second tick would undo the first, and Scope has one, so its only
    // box could never stay ticked.
    expect(toggleValue(["package"], "inline")).toEqual(["package", "inline"]);
    expect(toggleValue([], "me")).toEqual(["me"]);
  });
});

describe("picking on a single-value dimension", () => {
  const single = (values: string[], defaultValue?: string): FilterSpec => ({
    ...filters()[0]!,
    single: true,
    values,
    defaultValue,
  });

  it("replaces the previous value, and unticking it empties the dimension", () => {
    expect(pickedValues(single([]), "7d")).toEqual(["7d"]);
    expect(pickedValues(single(["7d"]), "24h")).toEqual(["24h"]);
    expect(pickedValues(single(["7d"]), "7d")).toEqual([]);
  });

  it("changes nothing when picked again on a dimension that always holds a value", () => {
    expect(pickedValues(single(["all"], "root"), "all")).toBeNull();
    expect(pickedValues(single(["root"], "root"), "root")).toBeNull();
    expect(pickedValues(single(["root"], "root"), "all")).toEqual(["all"]);
  });
});

describe("with nothing filtered", () => {
  const html = render(<ListToolbar filters={filters()} />);

  it("keeps the filters behind their button, and the row shut", () => {
    expect(html).toContain("Filtres");
    expect(html).not.toContain("Statut");
    expect(html).not.toContain("Type");
  });

  it("carries no count, and says the row is shut", () => {
    expect(html).not.toMatch(/>\d</);
    expect(html).toContain('aria-expanded="false"');
  });

  it("wears no surface — it adjusts the view, it does not act on the data", () => {
    // Three tiers on one row, and the surface is what separates them: Filters
    // and Columns are a border on the canvas, the page's own action keeps a
    // white, slightly raised one.
    expect(html).toContain("bg-transparent");
    expect(html).toContain("shadow-none");
  });

  it("offers no reset — there is nothing to reset", () => {
    expect(html).not.toContain("Réinitialiser");
  });
});

describe("the filter row", () => {
  const filtered = filters({ status: ["failed", "timeout"], kind: ["inline"] });

  it("stays shut whatever is filtered, the button counting it, in its name too", () => {
    const html = render(<ListToolbar filters={filtered} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Statut");
    expect(html).toMatch(/>3</);
    expect(html).toContain('aria-label="Filtres (3)"');
  });

  it("opens and shuts on its button, naming the values on each dimension's own trigger", async () => {
    const bar = await mount(<ListToolbar filters={filtered} />, []);
    await bar.press("Filtres");
    expect(bar.names()).toEqual(["Filtres (3)", "Statutéchouétimeout", "TypeInline"]);
    // The state IS the style hook: no second flag to keep in step.
    const [button] = bar.buttons();
    expect(button!.attributes.get("aria-expanded")).toBe("true");
    expect(button!.attributes.get("class")).toContain("aria-expanded:bg-accent");
    await bar.press("Filtres");
    expect(bar.names()).toEqual(["Filtres (3)"]);
  });

  it("counts instead of naming past two", async () => {
    const many = filters({ status: ["failed", "timeout", "success"] });
    const bar = await mount(<ListToolbar filters={many} />, []);
    await bar.press("Filtres");
    expect(bar.names()).toContain("Statut3 sélectionnés");
  });
});

describe("the reset", () => {
  function Filtered() {
    const [status, setStatus] = useState(["failed"]);
    return <ListToolbar filters={filters({ status })} onReset={() => setStatus([])} />;
  }

  it("is on the bar once something is on, the row shut", () => {
    const html = render(<Filtered />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Réinitialiser"');
  });

  it("leaves with the last filter, and the row as the reader had it", async () => {
    const shut = await mount(<Filtered />, []);
    await shut.press("Réinitialiser");
    expect(shut.names()).toEqual(["Filtres"]);
    shut.unmount();

    const open = await mount(<Filtered />, []);
    await open.press("Filtres");
    await open.press("Réinitialiser");
    expect(open.names()).toEqual(["Filtres", "Statut", "Type"]);
  });

  it("is absent when the caller gave no way to reset in one go", () => {
    // Deliberate: a missing reset is visible and harmless, where a reset that
    // loops over the filters looks right and clears only the last one. These
    // filters are URL parameters, and three `setSearchParams` in one tick all
    // read the same committed location.
    const html = render(<ListToolbar filters={filters({ status: ["failed"] })} />);
    expect(html).not.toContain("Réinitialiser");
  });
});

describe("a default value", () => {
  const level = (value: string): FilterSpec => ({
    id: "level",
    label: "Niveau",
    single: true,
    values: [value],
    defaultValue: "root",
    everything: "all",
    options: [
      { value: "root", label: "Runs racines" },
      { value: "all", label: "Tous les runs" },
    ],
    onChange: () => {},
  });

  it("counts, to say why the list is short, and leaves the row shut", () => {
    const html = render(<ListToolbar filters={[level("root")]} onReset={() => {}} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/>1</);
  });

  it("does not count while it is on the value that narrows nothing", () => {
    expect(narrowingCount([level("all")])).toBe(0);
    expect(narrowingCount([level("root")])).toBe(1);
    expect(narrowingCount([{ ...level("all"), everything: undefined }])).toBe(1);
  });

  it("is not a filter the reader set: no reset", () => {
    const html = render(<ListToolbar filters={[level("root")]} onReset={() => {}} />);
    expect(html).not.toContain("Réinitialiser");
    expect(readerFiltered([level("root")])).toBe(false);
  });

  it("counts any other value as the reader's filter, with the reset", () => {
    expect(readerFiltered([level("all")])).toBe(true);
    expect(render(<ListToolbar filters={[level("all")]} onReset={() => {}} />)).toContain(
      "Réinitialiser",
    );
  });

  it("shows the reset once the reader filters something besides it", () => {
    const all = [level("root"), ...filters({ status: ["failed"] })];
    expect(readerFiltered(all)).toBe(true);
    expect(render(<ListToolbar filters={all} onReset={() => {}} />)).toContain("Réinitialiser");
  });
});

describe("the result count", () => {
  it("is not on the bar at all — it belongs under the table", () => {
    // A toolbar is what you act WITH, a footer is what the table came to.
    // shadcn keeps it in the pagination row for the same reason, and it frees
    // the end of the bar that runs out of room first.
    const html = render(<ListToolbar filters={filters()} />);
    expect(html).not.toContain("runs");
  });
});

describe("the footer", () => {
  it("prints the caller's words, and the page controls beside them", () => {
    const html = render(
      <ListFooter count="50 runs">
        <span>Page 1 sur 14</span>
      </ListFooter>,
    );
    expect(html).toContain("50 runs");
    expect(html.indexOf("50 runs")).toBeLessThan(html.indexOf("Page 1 sur 14"));
  });

  it("renders for a count alone — the arrows are the option, not the point", () => {
    expect(render(<ListFooter count="3 runs" />)).toContain("3 runs");
  });

  it("renders nothing when there is nothing to say", () => {
    expect(render(<ListFooter />)).toBe("");
  });
});

describe("the bar's line", () => {
  it("keeps search and utilities left, and the page's action at the far right", () => {
    const html = render(
      <ListToolbar
        filters={filters({ status: ["failed"] })}
        onReset={() => {}}
        search={{ value: "", onChange: () => {}, placeholder: "Rechercher…" }}
        columns={{ options: [], hidden: [], onToggle: () => {} }}
        actions={<button>Nouvel agent</button>}
      />,
    );
    const at = ["Rechercher…", "Filtres", "Réinitialiser", "Colonnes", "Nouvel agent"].map((name) =>
      html.indexOf(name),
    );
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("offers no table-or-cards switch", () => {
    expect(render(<ListToolbar filters={filters()} />)).not.toContain("aria-pressed");
  });
});

describe("the keyset footer", () => {
  const query = (over: Partial<Parameters<typeof KeysetListFooter>[0]["query"]> = {}) => ({
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: () => {},
    ...over,
  });

  it("counts what is loaded of the total, with the one load-more button", () => {
    const html = render(
      <KeysetListFooter query={query({ hasNextPage: true })} loaded={25} total={60} />,
    );
    expect(html).toContain("25 chargés sur 60");
    expect(html).toContain("Charger plus");
  });

  it("writes both counts in the reader's language", () => {
    const said = (total?: number) =>
      render(<KeysetListFooter query={query()} loaded={1250} total={total} />).replace(
        /[\u00a0\u202f]/g,
        " ",
      );
    expect(said(1811)).toContain("1 250 chargés sur 1 811");
    expect(said()).toContain("1 250 chargés<");
  });

  it("counts only what is loaded when the endpoint gives no total, and drops the button at the end", () => {
    const html = render(<KeysetListFooter query={query()} loaded={3} />);
    expect(html).toContain("3 chargés");
    expect(html).not.toContain("Charger plus");
  });

  it("offers a retry when the next page failed", () => {
    const html = render(
      <KeysetListFooter
        query={query({ hasNextPage: true, isFetchNextPageError: true })}
        loaded={25}
      />,
    );
    expect(html).toContain("Réessayer");
  });

  it("stays silent on an empty list and before the first page answers", () => {
    expect(render(<KeysetListFooter query={query()} loaded={0} />)).toBe("");
    expect(render(<KeysetListFooter query={query()} loaded={5} ready={false} />)).toBe("");
  });
});
