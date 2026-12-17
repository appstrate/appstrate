// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { ApiError } from "../../api/errors.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DocumentListPanel } from "../document-list-panel.tsx";
import { ListFooter } from "../list-toolbar.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { fileFixture, render } from "../../test/render.tsx";
import type { FileDto } from "../../hooks/use-files.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";

await i18nReady;
await i18n.changeLanguage("fr");

describe("the documents panel", () => {
  it("keeps the honest footer on an empty result", () => {
    const html = render(
      <QueryClientProvider client={new QueryClient()}>
        <DocumentListPanel
          documents={[]}
          isLoading={false}
          error={null}
          empty={{ message: "Aucun résultat", compact: true }}
          footer={<ListFooter count="0 document · 2.2 GB utilisés" />}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain("Aucun résultat");
    expect(html).toContain("0 document · 2.2 GB utilisés");
  });
});

const file = fileFixture({
  name: "rapport.txt",
  capabilities: {
    visible: true,
    metadata: true,
    download: true,
    preview: true,
    keep: false,
    delete: false,
  },
});

/** Renders on the Files page of `spc_1`, in `org_1`, or of « Tous les espaces ». */
function inSpace1(
  node: React.ReactElement,
  overview = false,
  queryClient = new QueryClient(),
): string {
  return renderInSpace(node, {
    queryClient,
    spanning: overview,
    // The Files page reads in no page space.
    readSpace: false,
    spaceId: "spc_1",
    rest: "files",
  });
}

it("links each tile to its file's page and keeps the shared action menu in the grid", () => {
  const html = inSpace1(
    <DocumentListPanel
      documents={[file]}
      display="cards"
      isLoading={false}
      error={null}
      empty={{ message: "Vide" }}
    />,
  );
  expect(html).toContain('aria-label="Ouvrir: rapport.txt"');
  expect(html).toContain(`href="/o/acme/s/spc_1/files/${file.id}"`);
  expect(html).toContain("Plus d'actions pour rapport.txt");
  expect(html).not.toContain("<table");
});

it("does not offer content actions for an opaque image", () => {
  const opaque = fileFixture({
    name: "Fichier privé",
    mime: "image/png",
    capabilities: {
      visible: true,
      metadata: false,
      download: false,
      preview: false,
      keep: false,
      delete: false,
    },
  });
  const html = render(
    <DocumentListPanel
      documents={[opaque]}
      display="cards"
      isLoading={false}
      error={null}
      empty={{ message: "Vide" }}
    />,
  );
  expect(html).toContain("Fichier privé");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("<img");
});

it("offers a download when a file has no preview", () => {
  const html = render(
    <DocumentListPanel
      documents={[fileFixture({ name: "archive.zip" })]}
      display="cards"
      isLoading={false}
      error={null}
      empty={{ message: "Vide" }}
    />,
  );
  expect(html).toContain('aria-label="Télécharger: archive.zip"');
});

it("keeps the same empty and error states in the grid", () => {
  const props: Omit<ComponentProps<typeof DocumentListPanel>, "error"> = {
    documents: [],
    display: "cards",
    isLoading: false,
    empty: { message: "Vide" },
  };
  expect(render(<DocumentListPanel {...props} error={null} />)).toContain("Vide");
  const failed = render(
    <DocumentListPanel
      {...props}
      error={new ApiError("forbidden", "private server detail", 403)}
    />,
  );
  expect(failed).not.toContain("Vide");
  expect(failed).not.toContain("private server detail");
  expect(failed).toContain("Une erreur est survenue.");
});

describe("a list spanning spaces", () => {
  const elsewhere = fileFixture({
    ...file,
    id: "file_ailleurs",
    name: "ailleurs.txt",
    spaceId: "spc_2",
  });
  const panel = (spanning: boolean) =>
    inSpace1(
      <DocumentListPanel
        documents={[file, elsewhere]}
        isLoading={false}
        error={null}
        empty={{ message: "Vide" }}
        spanning={spanning}
      />,
      spanning,
    );

  it("opens every file on the reader, in the scope the list is read in, without switching", () => {
    const html = panel(true);
    // « Tous les espaces » names no space: the reader finds the file's own.
    expect(html).toContain(`href="/o/acme/s/all/files/${elsewhere.id}"`);
    // The current space's file opens on the same page: no in-place preview.
    expect(html).toContain(`href="/o/acme/s/all/files/${file.id}"`);
  });

  it("names each row's space at the end of its sub-line, only when spanning", () => {
    const spaces = () =>
      memberSpaceClient([testSpace("spc_1", [], "Atelier"), testSpace("spc_2", [], "Coffre")]);
    const table = (spanning: boolean) =>
      inSpace1(
        <DocumentListPanel
          documents={[file, elsewhere]}
          isLoading={false}
          error={null}
          empty={{ message: "Vide" }}
          spanning={spanning}
        />,
        spanning,
        spaces(),
      );
    const spanned = table(true);
    expect(spanned).not.toContain('data-column="space"');
    expect(spanned).toContain('title="Coffre"');
    expect(spanned).toContain('title="Atelier"');
    expect(table(false)).not.toContain('title="Coffre"');
  });

  it("offers each row the writes its own space grants, spanning or not", () => {
    // Keep and delete are its only deeds: its « … » menu shows exactly when one is offered.
    const writable = fileFixture({
      ...file,
      expiresAt: "2026-12-01T00:00:00.000Z",
      capabilities: {
        ...file.capabilities,
        download: false,
        preview: false,
        keep: true,
        delete: true,
      },
    });
    const rows = (spanning: boolean) =>
      inSpace1(
        <DocumentListPanel
          documents={[
            writable,
            { ...writable, id: "file_ailleurs", name: "ailleurs.txt", spaceId: "spc_2" },
            {
              ...writable,
              id: "file_lu",
              name: "lu.txt",
              spaceId: "spc_3",
              capabilities: { ...writable.capabilities, keep: false, delete: false },
            },
          ]}
          display="compact"
          isLoading={false}
          error={null}
          empty={{ message: "Vide" }}
          spanning={spanning}
        />,
      );
    for (const spanning of [false, true]) {
      const html = rows(spanning);
      expect(html).toContain(`Plus d'actions pour ${writable.name}`);
      expect(html).toContain("Plus d'actions pour ailleurs.txt");
      // Its space grants it neither.
      expect(html).not.toContain("Plus d'actions pour lu.txt");
    }
  });
});

describe("the table's name cell", () => {
  const KIB = 1024;
  const image = (name: string, overrides: Partial<FileDto> = {}) =>
    fileFixture({ name, mime: "image/png", size: 40 * KIB, ...overrides });
  const qualifying = [image("petite.png"), image("au-plafond.png", { size: 2 * KIB * KIB })];
  const iconOnly = [
    image("grande.png", { size: 2 * KIB * KIB + 1 }),
    image("privee.png", { capabilities: { ...file.capabilities, download: false } }),
    fileFixture({ name: "rapport.pdf", mime: "application/pdf" }),
  ];
  const table = (queryClient: QueryClient) =>
    inSpace1(
      <DocumentListPanel
        documents={[...qualifying, ...iconOnly]}
        isLoading={false}
        error={null}
        empty={{ message: "Vide" }}
      />,
      false,
      queryClient,
    );
  /** A member whose space grants reading its files. */
  const reader = () => memberSpaceClient([testSpace("spc_1", ["files:read"])]);
  const reads = (queryClient: QueryClient) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: ["file-blob"] })
      .map((query) => query.queryKey[1]);

  it("reads only the images it may draw: downloadable, within the cap", () => {
    const queryClient = reader();
    table(queryClient);
    expect(reads(queryClient).sort()).toEqual(qualifying.map((doc) => doc.id).sort());
  });

  it("shows the type icon while an image loads, then its thumbnail from the shared cache", () => {
    const queryClient = reader();
    const loading = table(queryClient);
    expect(loading).not.toContain("<img");
    expect(loading).not.toContain("animate-pulse");
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ["file-blob"] })) {
      queryClient.setQueryData(query.queryKey, `blob:${String(query.queryKey[1])}`);
    }
    const loaded = table(queryClient);
    for (const doc of qualifying) expect(loaded).toContain(`src="blob:${doc.id}"`);
    expect(loaded.match(/<img /g)).toHaveLength(qualifying.length);
  });

  it("describes the file on one sub-line and keeps the exact type on hover", () => {
    const html = table(reader());
    expect(html).toContain("Image · 40 Ko · Sortie d'agent");
    expect(html).toContain('title="image/png"');
    for (const removed of ["purpose", "type", "size", "space"]) {
      expect(html).not.toContain(`data-column="${removed}"`);
    }
  });
});
