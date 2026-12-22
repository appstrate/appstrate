// SPDX-License-Identifier: Apache-2.0

/**
 * A run's two-line block, as the context panel's Agents tab draws it: rendered with no chat host
 * around it, everything from its props.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunLine } from "../src/ui/run-line.tsx";

function line(props: Partial<React.ComponentProps<typeof RunLine>> = {}) {
  return renderToStaticMarkup(
    <RunLine
      tile={<span data-tile="" />}
      name="Rapport hebdo"
      sub={<span>Lecture des courriels</span>}
      {...props}
    />,
  );
}

describe("RunLine", () => {
  it("draws the tile in a 32px slot, then the name over what the run says", () => {
    const html = line();
    expect(html).toContain(
      'class="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg"><span data-tile="">',
    );
    expect(html).toContain("truncate text-sm font-medium");
    expect(html.indexOf("Lecture des courriels")).toBeGreaterThan(html.indexOf("Rapport hebdo"));
  });

  it("holds what follows the name on the right, and nothing when there is none", () => {
    const html = line({ trailing: <span>1,2 s</span> });
    expect(html).toContain('ml-auto flex shrink-0 items-center gap-2"><span>1,2 s</span>');
    expect(html.indexOf("1,2 s")).toBeGreaterThan(html.indexOf("Rapport hebdo"));
    expect(line()).not.toContain("ml-auto");
  });

  it("cuts a long name short, never what the run says", () => {
    const [name, sub] = line().split("flex h-5 min-w-0 items-center gap-2")[1]!.split("min-h-4");
    expect(name).toContain("truncate");
    expect(sub).not.toContain("truncate");
  });
});
