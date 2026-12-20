// SPDX-License-Identifier: Apache-2.0

/** The run Journal: the transcript under its toolbar, its kind filter, its entry link, its empty state. */

import { describe, it, expect } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  TranscriptStreamRefused,
  type TranscriptReading,
} from "@appstrate/ui/transcript/use-transcript";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { makeRun } from "../../../test/run-fixture.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { RunExecutionView } from "../run-execution-view.tsx";

// The Journal links the runs it launched to their pages, which reads the app's config.
installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "agents"]);

const entries: PublicTranscriptEntry[] = [
  {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "Résume la boîte" }],
  },
  { id: "2", turn_id: "trn_1", kind: "step", type: "runtime_ready", level: "info", data: {} },
  {
    id: "3",
    turn_id: "trn_1",
    kind: "step",
    type: "retry",
    level: "info",
    data: { message: "lecture" },
  },
  {
    id: "4",
    turn_id: "trn_1",
    kind: "step",
    type: "error",
    level: "error",
    data: { message: "quota dépassé" },
  },
  {
    id: "5",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "Fini." }],
  },
];

function reading(over: Partial<TranscriptReading> = {}): TranscriptReading {
  return {
    entries,
    live: [],
    lastId: "5",
    settled: [],
    status: "ready",
    error: null,
    ...over,
  } as TranscriptReading;
}

function journal(
  transcript: TranscriptReading,
  opts: { filter?: "errors"; at?: string } = {},
): string {
  return render(
    <RunExecutionView
      run={makeRun({ status: "failed" })}
      transcript={transcript}
      initialFilter={opts.filter}
    />,
    { initialEntries: [opts.at ?? "/o/acme/s/spc_a/runs/run_1"] },
  );
}

describe("RunExecutionView", () => {
  it("draws the transcript, its system steps folded, under the Journal's tools", () => {
    const html = journal(reading());
    expect(html).toContain("Rechercher dans le journal…");
    expect(html).toContain("Résume la boîte");
    expect(html).toContain("Fini.");
    expect(html).toContain("2 étapes système");
    expect(html).toContain("quota dépassé");
    expect(html).not.toContain("lecture");
  });

  it("opens on the overview's filter: errors only, nothing folded", () => {
    const html = journal(reading(), { filter: "errors" });
    expect(html).toContain("quota dépassé");
    expect(html).not.toContain("Résume la boîte");
    expect(html).not.toContain("étapes système");
  });

  it("opens the group holding the linked entry and marks it", () => {
    const html = journal(reading(), { at: "/o/acme/s/spc_a/runs/run_1?entry=3" });
    expect(html).toContain("lecture");
    expect(html).toContain('data-entry-id="3"');
  });

  it("says a run with no transcript has no journal, and draws rows on their way while it loads", () => {
    expect(journal(reading({ entries: [], lastId: null }))).toContain("Aucun journal pour ce run");
    const loading = journal(reading({ entries: [], lastId: null, status: "loading" }));
    expect(loading).not.toContain("Aucun journal pour ce run");
    expect(loading).toContain('aria-busy="true"');
  });

  it("keeps saying a part while a retry reads again, its retry off until it has read", () => {
    const failed = { status: "error" as const, error: new TypeError("network") };
    const shown = journal(reading({ ...failed, retrying: true }));
    expect(shown).toContain("Le journal n’a pas pu être lu en entier");
    expect(shown).toMatch(/<button[^>]*disabled=""[^>]*>Réessayer/);
    expect(shown).toContain("Fini.");
    expect(journal(reading({ ...failed, retrying: false }))).not.toMatch(
      /<button[^>]*disabled=""[^>]*>Réessayer/,
    );
  });

  it("words a refused stream for the reader, never the refusal's own English", () => {
    const html = journal(
      reading({
        entries: [],
        lastId: null,
        status: "error",
        error: new TranscriptStreamRefused(403),
      }),
    );
    expect(html).toContain("Le suivi en direct de ce journal a été refusé");
    expect(html).not.toContain("transcript stream refused");
  });
});
