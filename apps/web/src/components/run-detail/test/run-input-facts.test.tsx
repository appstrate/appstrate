// SPDX-License-Identifier: Apache-2.0

/**
 * The overview's Input card: which files it lists as the run's input, what it
 * says without `files:read`, without `agents:read` or under a capped page, and
 * how it shows a value.
 *
 * Driven through `RunInputFacts`, fed an already-resolved file list.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ClientResultItem } from "@appstrate/ui/transcript/rows";
import agentsFr from "../../../locales/fr/agents.json";
import chatFr from "../../../locales/fr/chat.json";
import commonFr from "../../../locales/fr/common.json";
import filesFr from "../../../locales/fr/files.json";
import i18n, { i18nReady } from "../../../i18n.ts";
import type { FileDto } from "../../../hooks/use-files.ts";
import { fileFixture } from "../../../test/render.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { continuing, makeRun } from "../../../test/run-fixture.ts";
import { RunInputFacts } from "../run-input-facts.tsx";

// The working space, where the reader is a Lecteur: the refusal names that role.
const ATELIER = { ...testSpace("spc_a", []), role: { preset_role: "viewer", name: "viewer" } };
const FILES_REFUSED =
  "Votre rôle (Lecteur) ne donne pas accès aux fichiers. Demandez à un administrateur de l'espace.";
const INPUT_REFUSED =
  "Votre rôle (Lecteur) ne donne pas accès à toutes les valeurs d’entrée de ce run. Demandez à un administrateur de l'espace.";

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat"]);

const RUN_ID = "run_1";

/** Uploaded as this run's input. */
const UPLOADED = fileFixture({ name: "brief.pdf", purpose: "user_upload", runId: RUN_ID });
/** An earlier run's output, chained into this one with `appfile://`. */
const CHAINED_IN = fileFixture({ name: "source.csv", runId: "run_0" });
/** What this run produced: never an input. */
const PRODUCED = fileFixture({ name: "rapport.md", runId: RUN_ID });

function facts(
  files: FileDto[],
  extra: {
    message?: EnrichedRun["message"];
    input?: Record<string, unknown>;
    contextFiles?: string[];
    inputCount?: number;
    hasMore?: boolean;
    filesDenied?: boolean;
    inputDenied?: boolean;
    loading?: boolean;
    clientTools?: EnrichedRun["client_tools"];
    results?: ClientResultItem[];
    resultsLoading?: boolean;
    continues?: boolean;
  } = {},
): string {
  const run: EnrichedRun = makeRun({
    id: RUN_ID,
    spaceId: "spc_a",
    message: extra.message ?? null,
    input: extra.input ?? null,
    context_files: extra.contextFiles ?? null,
    client_tools: extra.clientTools ?? null,
    ...(extra.continues && continuing()),
    file_counts: { input: extra.inputCount ?? 0, output: 0 },
  });
  return renderInSpace(
    <RunInputFacts
      run={run}
      files={files}
      hasMore={extra.hasMore ?? false}
      isLoading={extra.loading ?? false}
      error={null}
      filesDenied={extra.filesDenied ?? false}
      canReadAgent={!extra.inputDenied}
      onOpenFile={() => {}}
      results={extra.results ?? []}
      resultsLoading={extra.resultsLoading ?? false}
    />,
    { spanning: false, queryClient: memberSpaceClient([ATELIER]) },
  );
}

describe("the files the run consumed", () => {
  it("lists uploads and files chained in from an earlier run, never what the run produced", () => {
    const html = facts([UPLOADED, CHAINED_IN, PRODUCED], { inputCount: 2 });
    expect(html).toContain("brief.pdf");
    expect(html).toContain("source.csv");
    expect(html).not.toContain("rapport.md");
  });
});

describe("the message the run was given", () => {
  const upload = (id: string, name: string) =>
    fileFixture({ id, uri: `appfile://${id}`, name, purpose: "user_upload", spaceId: "spc_a" });
  const NOTES = upload("file_notes0001", "notes.md");
  const LEDGER = upload("file_ledger001", "releve.csv");
  const sent = { uri: NOTES.uri, name: NOTES.name, mime_type: "text/markdown", size: 1 };
  /** What is drawn, tags left out, each on its own. */
  const lines = (html: string) => html.split(/<[^>]*>/).filter(Boolean);

  it("is apart from a parameter called as it is", () => {
    const message = { text: "Et jeudi ?", files: [] };
    const html = facts([], { message, input: { message: "Bonjour", ton: "Sobre" } });
    const { "composer.message": name } = chatFr;
    const { "run.message.settings": parameters } = agentsFr;
    expect(lines(html)).toEqual([
      ...[name, "Et jeudi ?"],
      ...[parameters, "Message", "Bonjour", "Ton", "Sobre"],
    ]);
    // Alone, it is not said to be a run without an input, and none of its parameters are named.
    expect(lines(facts([], { message }))).toEqual([name, "Et jeudi ?"]);
    expect(lines(facts([], { input: { message: "Bonjour" } }))).toEqual(["Message", "Bonjour"]);
  });

  it("has the files sent with it, those of a field staying under its name", () => {
    const html = facts([LEDGER, NOTES], {
      message: { text: "", files: [sent] },
      input: { releve: LEDGER.uri },
      inputCount: 2,
    });
    expect(lines(html)).toEqual([
      ...["Message", "notes.md"],
      ...["Paramètres", "Releve", "releve.csv"],
    ]);
  });

  it("names its files before they are listed, and to who may not list them", () => {
    const message = { text: "Lis", files: [sent] };
    for (const state of [{ loading: true }, { filesDenied: true }]) {
      expect(lines(facts([], { message, inputCount: 1, ...state }))).toEqual([
        ...["Message", "Lis", "notes.md"],
      ]);
    }
  });

  it("has a file given both ways among its parameters too", () => {
    const message = { text: "Lis", files: [sent] };
    for (const also of [{ input: { releve: NOTES.uri } }, { contextFiles: [NOTES.uri] }]) {
      const html = facts([NOTES], { message, ...also, inputCount: 1 });
      expect(lines(html).filter((line) => line === "notes.md")).toHaveLength(2);
    }
  });

  it("has the files given for context with those of a field, under no field's name", () => {
    const files = agentsFr["run.snapshotInputFiles"];
    const contextFiles = [NOTES.uri];
    expect(lines(facts([NOTES], { contextFiles, inputCount: 1 }))).toEqual([files, "notes.md"]);
    const input = { releve: LEDGER.uri };
    expect(lines(facts([LEDGER, NOTES], { input, contextFiles, inputCount: 2 }))).toEqual([
      ...[files, "releve.csv", "notes.md"],
    ]);
  });
});

describe("the files row while the files load", () => {
  it("is not drawn for a run that consumed no file (nothing will land there)", () => {
    const html = facts([], { input: { topic: "x" }, inputCount: 0, loading: true });
    expect(html).not.toContain("animate-pulse");
    expect(html).not.toContain(agentsFr["run.snapshotInputFiles"]);
  });

  it("holds a skeleton for a run that consumed files", () => {
    expect(facts([], { inputCount: 2, loading: true })).toContain("animate-pulse");
  });
});

describe("the input files without `files:read`", () => {
  it("names the missing access instead of saying the references are gone", () => {
    const html = facts([], { inputCount: 2, filesDenied: true });
    expect(html).toContain(FILES_REFUSED);
    expect(html).not.toContain(agentsFr["run.snapshotInputFilesUnavailable"]);
  });

  it("says the references are gone to a role that may list files", () => {
    const html = facts([], { inputCount: 2 });
    expect(html).toContain(agentsFr["run.snapshotInputFilesUnavailable"]);
    expect(html).not.toContain(FILES_REFUSED);
  });
});

describe("a run answered without an input", () => {
  it("names the missing access to a role that may not read the values", () => {
    const html = facts([], { inputDenied: true });
    expect(html).toContain(INPUT_REFUSED);
    expect(html).not.toContain(agentsFr["run.snapshotNoInput"]);
  });

  it("still lists the input files to that role, under the refusal", () => {
    const html = facts([UPLOADED], { inputCount: 1, inputDenied: true });
    expect(html).toContain(INPUT_REFUSED);
    expect(html).toContain("brief.pdf");
  });

  it("shows that role the values it is served, still saying there may be more", () => {
    const html = facts([], { input: { topic: "Arbres" }, inputDenied: true });
    expect(html).toContain("Arbres");
    expect(html).toContain(INPUT_REFUSED);
  });

  it("says none was given to a role that may read them", () => {
    const html = facts([]);
    expect(html).toContain(agentsFr["run.snapshotNoInput"]);
    expect(html).not.toContain(INPUT_REFUSED);
  });
});

const inJournal = agentsFr["run.snapshotContinues"];

describe("a run launched by the answer to a question", () => {
  it("leads to the Journal, which shows it, at once", () => {
    const html = facts([], { continues: true, resultsLoading: true });
    expect(html).toContain(inJournal);
    expect(html).not.toContain("animate-pulse");
  });
});

describe("a run launched with external tools", () => {
  const clientTools = [{ name: "ask", parameters: {} }];
  const results: ClientResultItem[] = [
    {
      kind: "client_result",
      id: "1:0",
      entryId: "1",
      callId: "c1",
      name: "find_slots",
      response: {
        type: "tool_call_response",
        id: "c1",
        name: "find_slots",
        response: { content: [{ type: "text", text: "Mardi 10 h" }] },
        is_error: false,
      },
    },
  ];
  const none = agentsFr["run.snapshotNoInput"];

  it("shows the results it received, beside its message when it has one", () => {
    for (const message of [undefined, { text: "Et jeudi ?", files: [] }]) {
      const html = facts([], { clientTools, results, message });
      expect(html).toContain(commonFr.externalTool);
      expect(html).toContain("find_slots");
      expect(html).toContain("Mardi 10 h");
      expect(html.includes("Et jeudi ?")).toBe(message !== undefined);
      expect(html).not.toContain(none);
    }
  });

  it("never says it received nothing while they load, nor once they could not be read", () => {
    const loading = facts([], { clientTools: [], continues: true, resultsLoading: true });
    expect(loading).toContain("animate-pulse");
    const failed = facts([], { clientTools: [], continues: true });
    expect(failed).toContain(inJournal);
    for (const html of [loading, failed]) expect(html).not.toContain(none);
  });

  it("claims nothing of them for a run given something else, nor to a role that may not read it", () => {
    const input = { couleur: "Bleu" };
    const message = { text: "Bleu", files: [] };
    expect(facts([], { clientTools, continues: true, input })).not.toContain(inJournal);
    const loading = facts([], { clientTools, continues: true, message, resultsLoading: true });
    expect(loading).not.toContain("animate-pulse");
    expect(facts([], { clientTools, continues: true, inputDenied: true })).not.toContain(inJournal);
  });
});

describe("the input list says when it was cut", () => {
  it("shows the notice when input files fell off the page", () => {
    expect(facts([UPLOADED], { inputCount: 3, hasMore: true })).toContain(filesFr["run.truncated"]);
  });

  it("says nothing when the page held the whole container", () => {
    expect(facts([UPLOADED], { inputCount: 3 })).not.toContain(filesFr["run.truncated"]);
  });

  it("stays silent when the page was cut but every input is on screen", () => {
    const html = facts([UPLOADED, CHAINED_IN, PRODUCED], { inputCount: 2, hasMore: true });
    expect(html).not.toContain(filesFr["run.truncated"]);
  });
});

describe("an input value", () => {
  it("shows an array or an object as its payload, not as a count or a one-line string", () => {
    const html = facts([], { input: { recipients: ["ana@example.com", "bo@example.com"] } });
    expect(html).toContain("ana@example.com");
    expect(html).toContain("bo@example.com");
  });
});
