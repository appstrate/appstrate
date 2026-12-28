// SPDX-License-Identifier: Apache-2.0

/** What a press on a listed file does where the list opens its files beside it. */

import { describe, expect, it } from "bun:test";
import { act } from "react";
import {
  installPlainDocument,
  propsOf,
  type Drawn,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { DocumentListPanel } = await import("../document-list-panel.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount } = inAcme(container);
const LIST = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1";
const file = (id: string, preview: boolean) =>
  fileFixture({
    id,
    name: `${id}.txt`,
    capabilities: { metadata: true, download: true, preview, keep: false, delete: false },
  });

async function listed(display: "table" | "compact", opens: boolean) {
  const opened: string[] = [];
  const drawn = await mount(
    <DocumentListPanel
      documents={[file("file_1", true), file("file_2", false)]}
      display={display}
      isLoading={false}
      error={null}
      empty={{ message: "Vide" }}
      onOpen={opens ? ({ id }) => opened.push(id) : undefined}
    />,
    [testSpace("spc_a", ["files:read"])],
    LIST,
  );
  const links = () => drawn.elements().filter(({ tagName }) => tagName === "A");
  /** Clicks as the browser does: `true` when the link is left to follow its address in a new tab. */
  const click = async (at: Drawn, held: object = {}) => {
    let prevented = false;
    await act(async () =>
      propsOf(at).onClick({
        button: 0,
        ...held,
        get defaultPrevented() {
          return prevented;
        },
        preventDefault() {
          prevented = true;
        },
      }),
    );
    return !prevented;
  };
  return { ...drawn, opened, links, click };
}

describe.each(["table", "compact"] as const)("a file of a %s list", (display) => {
  it("opens beside the list on a plain press, its address kept", async () => {
    const list = await listed(display, true);
    const links = list.links();
    expect(links.length).toBeGreaterThan(0);
    // The one without a preview has no page to open, here or there.
    expect(new Set(links.map((at) => at.attributes.get("href")))).toEqual(
      new Set(["/o/acme/s/spc_a/files/file_1"]),
    );
    for (const link of links) expect(await list.click(link)).toBe(false);
    expect(list.opened).toEqual(links.map(() => "file_1"));
    expect(list.address()).toBe(LIST);
  });

  it("is left to its link by a modified press", async () => {
    const list = await listed(display, true);
    for (const held of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) {
      expect(await list.click(list.links()[0]!, held)).toBe(true);
    }
    expect(list.opened).toEqual([]);
    expect(list.address()).toBe(LIST);
  });

  it("goes to its page where the list opens nothing itself", async () => {
    const list = await listed(display, false);
    await list.click(list.links()[0]!);
    expect(list.address()).toBe("/o/acme/s/spc_a/files/file_1");
  });
});
