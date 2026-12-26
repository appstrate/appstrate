// SPDX-License-Identifier: Apache-2.0

/**
 * The compact run status: its container decides between the icon and the badge,
 * not the screen — a narrow table on a wide screen collapses too.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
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

  it("gives every status a glyph of its own, and one to a status it does not know", () => {
    const glyph = (status: string) => {
      const [svg] = render(<RunStatusIcon status={status} />).match(/<svg.*<\/svg>/s) ?? [];
      return svg;
    };
    const ended = [...terminalRunStatusValues, "answered", "later"].map(glyph);
    expect(ended).not.toContain(undefined);
    expect(new Set(ended).size).toBe(ended.length);
  });
});

it("RunStatusBadge says an unread dot in words when no status goes with it", () => {
  expect(render(<RunStatusBadge status={null} compact unread />)).toContain(">non lue<");
  expect(render(<RunStatusBadge status={null} compact />)).toBe("");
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

it("shownRunStatus: an answered question waits no more, a turn that went well says nothing", () => {
  const shown = (over: Partial<EnrichedRun>) => shownRunStatus(makeRun(over));
  expect(shown({ status: "input_required" })).toBe("input_required");
  // By a chat message, or by a run the reader may not read: nothing names it.
  expect(shown({ status: "input_required", answered: true })).toBe("answered");
  expect(shown({ status: "success" })).toBe("success");
  const turn = { message_field: "request" };
  expect(shown({ ...turn, status: "success" })).toBeNull();
  for (const status of ["running", "failed", "cancelled", "input_required"] as const) {
    expect(shown({ ...turn, status })).toBe(status);
  }
  // A personal assistant works too: its runs keep their badge.
  expect(shown({ ...turn, of_assistant: true, status: "success" })).toBe("success");
});
