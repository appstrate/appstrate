// SPDX-License-Identifier: Apache-2.0

/**
 * The compact run status: its container decides between the icon and the badge,
 * not the screen — a narrow table on a wide screen collapses too.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runStatusValues } from "@appstrate/core/run-status";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { RunStatusBadge } from "../status-badge.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { shownRunStatus } from "../../lib/shown-run-status.ts";
import { render } from "../../test/render.tsx";
import { makeRun } from "../../test/run-fixture.ts";

await i18nReady;
await i18n.changeLanguage("fr");

describe("RunStatusBadge", () => {
  it("draws a run that waits for an answer apart from a success and from a failure", () => {
    const html = render(<RunStatusBadge status="input_required" />);
    expect(html).toContain("en attente de réponse");
    expect(html).toContain("text-warning");
    expect(html).not.toMatch(/text-(success|destructive)/);
  });

  it("draws a question that was answered as over, neither a success nor a failure", () => {
    const html = render(<RunStatusBadge status="answered" />);
    expect(html).toContain("question posée");
    expect(html).not.toMatch(/text-(warning|success|destructive)/);
  });
});

describe("RunStatusIcon", () => {
  const shown = [...runStatusValues, "answered"];
  const shape = (status: string) =>
    render(<RunStatusIcon status={status} />).match(/<svg[^>]*>(.*)<\/svg>/s)?.[1];

  it("gives every status a shape of its own: the tone alone never tells two apart", () => {
    const shapes = shown.map(shape);
    expect(shapes).not.toContain(undefined);
    expect(new Set(shapes).size).toBe(shown.length);
  });

  it("turns only while the run is going", () => {
    const turning = shown.filter((status) =>
      render(<RunStatusIcon status={status} />).includes("animate-spin"),
    );
    expect(turning).toEqual(["running"]);
  });
});

describe("RunStatusBadge compact", () => {
  const html = render(<RunStatusBadge status="success" compact />);

  it("switches on its container's width, not the viewport's", () => {
    expect(html).toContain("@lg:hidden");
    expect(html).toContain("@lg:inline-flex");
    expect(html).not.toContain("sm:hidden");
    expect(html).not.toContain("sm:inline-flex");
  });

  it("names the status for a screen reader when only the icon shows", () => {
    expect(html).toMatch(/<span class="sr-only">succès<\/span>/);
  });
});

it("shownRunStatus: a run's status, but for an answered question, which waits no more", () => {
  const shown = (over: Partial<EnrichedRun>) => shownRunStatus(makeRun(over));
  expect(shown({ status: "input_required" })).toBe("input_required");
  // By a chat message, or by a run the reader may not read: nothing names it.
  expect(shown({ status: "input_required", answered: true })).toBe("answered");
  // One a person talked to is no exception.
  for (const message of [null, { text: "Bonjour", files: [] }]) {
    expect(shown({ message, status: "success" })).toBe("success");
  }
});
