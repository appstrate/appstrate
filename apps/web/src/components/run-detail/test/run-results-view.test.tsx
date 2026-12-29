// SPDX-License-Identifier: Apache-2.0

/**
 * What the Results tab says about the message a run ended on, and about the files it produced:
 * without `files:read`, under a capped page, and for the single produced file.
 *
 * Driven through `RunResultsContent`, the view split from its fetch: the
 * decisions under test are all in the view.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import agentsFr from "../../../locales/fr/agents.json";
import commonFr from "../../../locales/fr/common.json";
import i18n, { i18nReady } from "../../../i18n.ts";
import type { FileDto } from "../../../hooks/use-files.ts";
import { fileFixture } from "../../../test/render.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { makeRun } from "../../../test/run-fixture.ts";
import { RunResultsContent } from "../run-results-view.tsx";

// The working space, where the reader is a Lecteur: the refusal names that role.
const ATELIER = { ...testSpace("spc_a", []), role: { preset_role: "viewer", name: "viewer" } };
const FILES_REFUSED =
  "Votre rôle (Lecteur) ne donne pas accès aux fichiers. Demandez à un administrateur de l'espace.";

await i18nReady;
await i18n.changeLanguage("fr");

const RUN_ID = "run_1";

function file(overrides: Partial<FileDto> & { name: string }): FileDto {
  return fileFixture({ runId: RUN_ID, ...overrides });
}

function results(
  files: FileDto[],
  extra: {
    producedCount?: number;
    hasMore?: boolean;
    filesDenied?: boolean;
    finalMessage?: string;
    handedOver?: boolean;
  } = {},
): string {
  const run: EnrichedRun = makeRun({
    id: RUN_ID,
    packageId: "@inline/reporter",
    file_counts: { input: 0, output: extra.producedCount ?? files.length },
    final_message: extra.finalMessage ?? null,
  });
  return renderInSpace(
    <RunResultsContent
      run={run}
      output={null}
      outputCall={undefined}
      hasRunMemory={false}
      isRunning={false}
      handedOver={extra.handedOver ?? false}
      outputLoading={false}
      memoryLoading={false}
      onOpenFile={() => {}}
      files={files}
      hasMore={extra.hasMore ?? false}
      isLoading={false}
      error={null}
      filesDenied={extra.filesDenied ?? false}
    />,
    { spanning: false, queryClient: memberSpaceClient([ATELIER]) },
  );
}

describe("the message the run ended on", () => {
  it("is what a run that returned text alone shows", () => {
    const html = results([], { finalMessage: "Quelles sont les dates ?" });
    expect(html).toContain(agentsFr["run.resultsAnswer"]);
    expect(html).toContain("Quelles sont les dates ?");
    expect(html).not.toContain(agentsFr["run.resultsEmpty"]);
  });

  it("comes after the files, which open the tab", () => {
    const html = results([file({ name: "rapport.md" })], { finalMessage: "Voici le rapport." });
    expect(html).toContain(agentsFr["run.resultsAnswer"]);
    expect(html).toContain("rapport.md");
    expect(html).not.toContain("Voici le rapport.");
  });

  it("is absent for a run that wrote none", () => {
    expect(results([])).toContain(agentsFr["run.resultsEmpty"]);
    expect(results([])).not.toContain(agentsFr["run.resultsAnswer"]);
  });
});

describe("a run that ended on the call of an external tool", () => {
  it("says so instead of having produced nothing", () => {
    const html = results([], { handedOver: true });
    expect(html).toContain(agentsFr["run.resultsHandedOver"]);
    expect(html).not.toContain(agentsFr["run.resultsEmpty"]);
  });

  it("shows what it produced before the call", () => {
    const html = results([file({ name: "rapport.md" })], { handedOver: true });
    expect(html).toContain("rapport.md");
    expect(html).not.toContain(agentsFr["run.resultsHandedOver"]);
  });
});

describe("the produced files without `files:read`", () => {
  it("names the missing access instead of claiming there is no file", () => {
    const html = results([], { producedCount: 2, filesDenied: true });
    expect(html).toContain(FILES_REFUSED);
    expect(html).not.toContain(agentsFr["run.resultsNoFiles"]);
  });

  it("says there is no file to a role that may list them", () => {
    const html = results([], { producedCount: 2 });
    expect(html).toContain(agentsFr["run.resultsNoFiles"]);
    expect(html).not.toContain(FILES_REFUSED);
  });

  it("does not hold the featured-file slot it can never fill", () => {
    const html = results([], { producedCount: 1, filesDenied: true });
    expect(html).not.toContain(agentsFr["run.deliverableLabel"]);
  });
});

describe("the produced list offers the rest when it was cut", () => {
  const two = [file({ name: "rapport.md" }), file({ name: "annexe.md" })];

  it("offers to load more when produced files are still on the next page", () => {
    expect(results(two, { hasMore: true, producedCount: 4 })).toContain(
      commonFr["pagination.loadMore"],
    );
  });

  it("offers nothing when the page held the whole container", () => {
    expect(results(two, { producedCount: 4 })).not.toContain(commonFr["pagination.loadMore"]);
  });

  it("stays silent when the page was cut but every produced file is on screen", () => {
    // `hasMore` describes the whole container, inputs included.
    const inputs = Array.from({ length: 5 }, (_, i) =>
      file({ name: `entree-${i}.csv`, purpose: "user_upload", runId: null }),
    );
    const html = results([...two, ...inputs], { hasMore: true, producedCount: 2 });
    expect(html).toContain("rapport.md");
    expect(html).not.toContain(commonFr["pagination.loadMore"]);
  });
});

describe("the single produced file", () => {
  it("leads in its viewer and keeps its row, where download, keep and delete live", () => {
    const only = file({
      name: "rapport.md",
      capabilities: {
        metadata: true,
        download: true,
        preview: false,
        keep: true,
        delete: true,
      },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const html = results([only]);
    expect(html).toContain(agentsFr["run.deliverableLabel"]);
    expect(html).toContain(`aria-label="Plus d'actions pour rapport.md"`);
  });
});
