// SPDX-License-Identifier: Apache-2.0

/** The files an author imports into a package, or puts in place of one: each only staged. */

import { describe, expect, it, spyOn } from "bun:test";
import { useState } from "react";
import { toast } from "sonner";
import { installComposerDocument } from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { projectDraftFiles } from "../../lib/package-file-drafts.ts";
import type { PackageFileEntry, PackageFileWriteOperation } from "../../lib/package-file-tree.ts";
import { inAcme } from "../../test/mount-node.tsx";
import { useStagedPackageFiles } from "../package-files/use-staged-package-files.tsx";

const { mount, spies } = inAcme(installPlainDocument());
const { picker, choose } = installComposerDocument();
await i18nReady;
await i18n.changeLanguage("fr");

const SCRIPT = "scripts/run.py";
const TREE: PackageFileEntry[] = [{ path: SCRIPT, size: 1, media_kind: "text" }];

interface Made {
  operations: PackageFileWriteOperation[];
  selected?: string;
  imports: number;
}
const Draft = (_: Made) => null;

/** A package open in its editor, its tree `read` already, or once « Charger » is pressed. */
async function open(read = true) {
  function Editor() {
    const [base, setBase] = useState(read ? TREE : undefined);
    const [operations, setOperations] = useState<PackageFileWriteOperation[]>([]);
    const [selected, setSelected] = useState<string>();
    const { pickUpload, imports } = useStagedPackageFiles({
      type: "agent",
      base,
      entries: projectDraftFiles(base ?? [], operations, "agent"),
      operations,
      onChange: setOperations,
      onSelect: setSelected,
      disabled: false,
    });
    return (
      <>
        <button onClick={() => setBase(TREE)}>Charger</button>
        <button onClick={() => pickUpload(null)}>Importer</button>
        <button onClick={() => pickUpload(SCRIPT)}>Remplacer</button>
        <Draft operations={operations} selected={selected} imports={imports} />
      </>
    );
  }
  const { press, settle, propsOf } = await mount(<Editor />, []);
  const refusals = spyOn(toast, "error").mockReturnValue("");
  spies.push(refusals);
  const answer = async (...files: File[]) => {
    await choose(...files);
    await settle();
  };
  return {
    press,
    answer,
    refusals,
    made: () => propsOf(Draft)[0]!,
    /**
     * Answers the file picker that button opens, as that one was: empty, since a browser says nothing
     * of a file its input already holds.
     */
    pick: async (label: string, ...files: File[]) => {
      await press(label);
      const { accept, multiple, files: held } = picker()!;
      await answer(...files);
      return { accept, multiple, held };
    },
  };
}

const file = (name: string, text: string) => new File([text], name);
const write = (path: string, text: string): PackageFileWriteOperation => ({
  op: "write",
  path,
  bytes_base64: btoa(text),
});

describe("useStagedPackageFiles", () => {
  it("imports any files, several at once, under their own names", async () => {
    const { pick, made, refusals } = await open();
    const offered = { accept: undefined, multiple: true, held: undefined };
    expect(await pick("Importer", file("a.md", "1"), file("b.bin", "2"))).toEqual(offered);
    const first = {
      operations: [write("a.md", "1"), write("b.bin", "2")],
      selected: "a.md",
      imports: 1,
    };
    expect(made()).toEqual(first);
    // The same one again is read again: its name is taken by now.
    expect(await pick("Importer", file("a.md", "3"))).toEqual(offered);
    expect(refusals.mock.calls).toEqual([
      [
        "Impossible d’importer « a.md » : ce chemin est déjà utilisé. Pour remplacer un fichier, utilisez « Remplacer ».",
      ],
    ]);
    expect(made()).toEqual(first);
  });

  it("puts one file in place of another, which keeps its path, and the same one again", async () => {
    const { pick, made, refusals } = await open();
    const offered = { accept: undefined, multiple: false, held: undefined };
    for (const [imports, text] of [
      [1, "x"],
      [2, "y"],
    ] as const) {
      expect(await pick("Remplacer", file("new.py", text))).toEqual(offered);
      expect(made()).toEqual({ operations: [write(SCRIPT, text)], selected: SCRIPT, imports });
    }
    expect(refusals).not.toHaveBeenCalled();
  });

  it("stages nothing when nothing is chosen, and forgets the file that was to be replaced", async () => {
    const { press, pick, made } = await open();
    await pick("Importer");
    await press("Remplacer");
    picker()!.oncancel!(new Event("cancel"));
    expect(made()).toEqual({ operations: [], selected: undefined, imports: 0 });
    await pick("Importer", file("a.md", "1"));
    expect(made()).toEqual({ operations: [write("a.md", "1")], selected: "a.md", imports: 1 });
  });

  it("stages what is chosen over the tree read while the file picker was open", async () => {
    const { press, answer, made } = await open(false);
    await press("Importer");
    await press("Charger");
    await answer(file("a.md", "1"));
    expect(made().operations).toEqual([write("a.md", "1")]);
  });
});
