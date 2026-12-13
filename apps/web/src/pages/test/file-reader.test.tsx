// SPDX-License-Identifier: Apache-2.0

/**
 * The file reader under « Tous les espaces »: it names the file's own space and offers to reopen
 * the file there; a file whose space it cannot address reads as unavailable, never as a button
 * that does nothing.
 */

import { describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router-dom";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { FileReaderPage } = await import("../file-reader.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [testSpace("spc_a", ["files:read"], "Studio"), testSpace("spc_b", ["files:read"])];

function renderReader(spaceId: string): string {
  const queryClient = memberSpaceClient(SPACES);
  queryClient.setQueryData(
    ["get", "/api/orgs/{orgId}/files/{id}", { params: { path: { orgId: "org_1", id: "fil_1" } } }],
    {
      id: "fil_1",
      name: "notes.txt",
      mime: "text/plain",
      preview_kind: "text",
      spaceId,
      capabilities: { visible: true, metadata: true, download: true, preview: true },
    },
  );
  return renderInSpace(
    <Routes>
      <Route path="/o/:org/s/:space/files/:fileId" element={<FileReaderPage />} />
    </Routes>,
    { spanning: true, readSpace: false, queryClient, rest: "files/fil_1" },
  );
}

describe("the file reader under « Tous les espaces »", () => {
  // The header's « Ouvrir dans l'espace » is portalled into the shell, which a static render
  // does not draw: the page's own body tells the two cases apart.
  it("reads a file of a space an address names", () => {
    const html = renderReader("spc_b");
    expect(html).not.toContain(i18n.t("reader.unavailable", { ns: "files" }));
    expect(html).toContain(i18n.t("artifact.copy", { ns: "files" }));
  });

  it("reads as unavailable when the file's space is not one an address can name", () => {
    const html = renderReader("not-a-space");
    expect(html).toContain(i18n.t("reader.unavailable", { ns: "files" }));
    expect(html).not.toContain(i18n.t("artifact.copy", { ns: "files" }));
  });
});
