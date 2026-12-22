// SPDX-License-Identifier: Apache-2.0

/**
 * The list toolbar, through what it renders without being opened.
 *
 * The filter menus are popovers and stay unmounted until a pointer opens
 * them; there is no DOM here to open one with, so the ticking rule is tested
 * through `toggleValue` and `pickedValues` directly. What IS testable without a pointer is the
 * bar's own shape: which controls it puts on the line, and whether the filter
 * row is showing.
 */

import { describe, it, expect } from "bun:test";
import { useState } from "react";
import { KeysetListFooter, ListFooter, ListToolbar, type FilterSpec } from "../list-toolbar.tsx";
import {
  filterRowOpen,
  narrowingCount,
  pickedValues,
  readerFiltered,
} from "../../lib/list-filters.ts";
import { toggleValue } from "../../lib/toggle-value.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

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
  const single = (values: string[], defaultValues?: string[]): FilterSpec => ({
    ...filters()[0]!,
    single: true,
    values,
    defaultValues,
  });

  it("replaces the previous value, and unticking it empties the dimension", () => {
    expect(pickedValues(single([]), "7d")).toEqual(["7d"]);
    expect(pickedValues(single(["7d"]), "24h")).toEqual(["24h"]);
    expect(pickedValues(single(["7d"]), "7d")).toEqual([]);
  });

  it("changes nothing when picked again on a dimension that always holds a value", () => {
    expect(pickedValues(single(["all"], ["root"]), "all")).toBeNull();
    expect(pickedValues(single(["root"], ["root"]), "root")).toBeNull();
    expect(pickedValues(single(["root"], ["root"]), "all")).toEqual(["all"]);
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

describe("with something already filtering", () => {
  const html = render(
    <ListToolbar filters={filters({ status: ["failed", "timeout"], kind: ["inline"] })} />,
  );

  it("opens the row by itself", () => {
    // A list you did not filter yourself — a link someone sent you — has to say
    // why it is short, and a badge saying "3" does not say which three.
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Statut");
    expect(html).toContain("Type");
  });

  it("counts what is on, on the button", () => {
    expect(html).toContain("Filtres");
    expect(html).toMatch(/>3</);
  });

  it("names the values on each dimension's own trigger", () => {
    expect(html).toContain("échoué");
    expect(html).toContain("timeout");
    expect(html).toContain("Inline");
  });

  it("counts instead of naming past two", () => {
    const many = render(
      <ListToolbar filters={filters({ status: ["failed", "timeout", "success"] })} />,
    );
    expect(many).toContain("3 sélectionnés");
  });
});

describe("the reset", () => {
  it("shows in the filter row once something is on", () => {
    const html = render(
      <ListToolbar filters={filters({ status: ["failed"] })} onReset={() => {}} />,
    );
    expect([...html.matchAll(/Réinitialiser/g)]).toHaveLength(1);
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

it("keeps the row a filtered link opened once « Réinitialiser » empties it", () => {
  function Probe() {
    const [values, setValues] = useState(["failed"]);
    const tree = ListToolbar({ filters: filters({ status: values }), onReset: () => {} });
    if (values.length > 0) setValues([]);
    return tree;
  }
  const html = render(<Probe />);
  expect(html).toContain('aria-expanded="true"');
  expect(html).not.toContain("Réinitialiser");
});

it("opens the row for a filter set from outside the bar, unless the reader shut it", () => {
  const onDay = filters({ status: ["failed"] });
  expect(filterRowOpen(null, onDay)).toBe(true);
  expect(filterRowOpen(false, onDay)).toBe(false);
});

describe("a default value", () => {
  const spaceFilter: FilterSpec = {
    id: "space",
    label: "Espaces",
    values: ["team"],
    options: [{ value: "team", label: "Espaces d'équipe" }],
    onChange: () => {},
    defaultValues: ["team"],
  };

  it("opens the row and counts, to say why the list is short", () => {
    const html = render(<ListToolbar filters={[spaceFilter]} onReset={() => {}} />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Espaces");
    expect(html).toMatch(/>1</);
  });

  it("does not count while it is on the value that narrows nothing", () => {
    const count = (values: string[]) =>
      narrowingCount([{ ...spaceFilter, everything: "all", values }]);
    expect(count(["all"])).toBe(0);
    expect(count(["team"])).toBe(1);
    expect(narrowingCount([{ ...spaceFilter, values: ["all"] }])).toBe(1);
  });

  it("is not a filter the reader set: no reset", () => {
    const html = render(<ListToolbar filters={[spaceFilter]} onReset={() => {}} />);
    expect(html).not.toContain("Réinitialiser");
    expect(readerFiltered([spaceFilter])).toBe(false);
  });

  it("opens a row that was shut at first render once the default appears", () => {
    // « Tous les espaces » turned on while on the page: nothing was active at first render.
    expect(filterRowOpen(null, [spaceFilter])).toBe(true);
    expect(filterRowOpen(null, filters())).toBe(false);
  });

  it("stays open when the reader unticks the default", () => {
    const unticked = { ...spaceFilter, values: [] };
    expect(filterRowOpen(null, [unticked])).toBe(true);
    expect(readerFiltered([spaceFilter])).toBe(false);
    expect(readerFiltered([unticked])).toBe(false);
    expect(render(<ListToolbar filters={[unticked]} onReset={() => {}} />)).toContain(
      'aria-expanded="true"',
    );
  });

  it("leaves the reader's choice in charge", () => {
    expect(filterRowOpen(false, [spaceFilter])).toBe(false);
    expect(filterRowOpen(true, filters())).toBe(true);
  });

  it("counts a custom pick as the reader's filter, with the reset", () => {
    const picked = { ...spaceFilter, values: ["spc_a"] };
    expect(readerFiltered([picked])).toBe(true);
    expect(render(<ListToolbar filters={[picked]} onReset={() => {}} />)).toContain(
      "Réinitialiser",
    );
  });

  it("is a default as a set: the same values in another order are not a filter", () => {
    const two = { ...spaceFilter, defaultValues: ["a", "b"], values: ["b", "a"] };
    expect(readerFiltered([two])).toBe(false);
  });

  it("shows the reset once the reader filters something besides it", () => {
    const all = [spaceFilter, ...filters({ status: ["failed"] })];
    expect(readerFiltered(all)).toBe(true);
    expect(render(<ListToolbar filters={all} onReset={() => {}} />)).toContain("Réinitialiser");
  });
});

describe("the search", () => {
  it("stays on the bar, whatever the filters are doing", () => {
    // It never travels into the disclosure row with the filters: it is the one
    // thing you type into, and it does not move.
    const withRowOpen = render(
      <ListToolbar
        filters={filters({ status: ["failed"] })}
        search={{ value: "", onChange: () => {}, placeholder: "Rechercher des runs…" }}
      />,
    );
    const bar = withRowOpen.slice(0, withRowOpen.indexOf("Statut"));
    expect(bar).toContain("Rechercher des runs…");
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
        filters={filters()}
        search={{ value: "", onChange: () => {}, placeholder: "Rechercher…" }}
        actions={<button>Nouvel agent</button>}
      />,
    );
    expect(html.indexOf("Rechercher…")).toBeLessThan(html.indexOf("Filtres"));
    expect(html.indexOf("Filtres")).toBeLessThan(html.indexOf("Nouvel agent"));
  });

  it("offers no table-or-cards switch", () => {
    expect(render(<ListToolbar filters={filters()} />)).not.toContain("aria-pressed");
  });
});

describe("the filters button", () => {
  it("shows the row is open, on the button that opened it", () => {
    const html = render(<ListToolbar filters={filters({ status: ["failed"] })} />);
    expect(html).toContain('aria-expanded="true"');
    // The state IS the style hook: no second flag to keep in step.
    expect(html).toContain("aria-expanded:bg-accent");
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
