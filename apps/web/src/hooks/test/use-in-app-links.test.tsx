// SPDX-License-Identifier: Apache-2.0

/** A link of a package that knows no router is followed in place, and every other press left alone. */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ location: { pathname: "/" } });

const { mountNode } = await import("../../test/mount-node.tsx");
const { useInAppLinks } = await import("../use-in-app-links.ts");

const HERE = "/o/acme/s/spc_a/chat/chs_1";
const RUN = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2";
let unmount = () => {};
afterEach(() => unmount());

function Page() {
  const { pathname, search, hash } = useLocation();
  return <main onClick={useInAppLinks()}>{pathname + search + hash}</main>;
}

/** Where a press on a link leads, and whether the browser is kept from following it. */
async function press(attributes: Record<string, string>, event: object = {}) {
  const page = await mountNode(container(), <Page />, [], HERE);
  unmount = page.unmount;
  const link = {
    getAttribute: (name: string) => attributes[name] ?? null,
    hasAttribute: (name: string) => name in attributes,
  };
  let prevented = false;
  await act(async () =>
    propsOf(page.elements().find(({ tagName }) => tagName === "MAIN")!).onClick({
      target: { closest: () => link },
      preventDefault: () => (prevented = true),
      ...event,
    }),
  );
  return { at: page.text(), prevented };
}

describe("a press on a link", () => {
  it("goes to a page of the application without a reload", async () => {
    const href = `${RUN}?traceFilter=errors#trace`;
    expect(await press({ href })).toEqual({ at: href, prevented: true });
  });

  for (const [what, attributes, event] of [
    ["another tab is asked for", { href: RUN }, { metaKey: true }],
    ["the link already answered it", { href: RUN }, { defaultPrevented: true }],
    ["the link opens a tab", { href: RUN, target: "_blank" }, {}],
    ["the link downloads", { href: RUN, download: "" }, {}],
    ["the address is the API's", { href: "/api/files/file_1/content" }, {}],
    ["the address is another site's", { href: "https://example.com/o/acme" }, {}],
  ] as const) {
    it(`is the browser's when ${what}`, async () => {
      expect(await press(attributes, event)).toEqual({ at: HERE, prevented: false });
    });
  }
});
