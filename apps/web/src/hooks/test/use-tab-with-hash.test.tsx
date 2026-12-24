// SPDX-License-Identifier: Apache-2.0

/** A detail page's tab moves the hash alone: what the address asks for besides stays. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, useEffect } from "react";
import { useLocation } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ location: { pathname: "/", hash: "" } });

const { mountNode } = await import("../../test/mount-node.tsx");
const { useTabWithHash } = await import("../use-tab-with-hash.ts");

const RUN = "/o/acme/s/spc_a/agents/@acme/worker/runs/run_1";
let unmount = () => {};
afterEach(() => unmount());

describe("useTabWithHash", () => {
  it("keeps the notification a run's page shows, from tab to tab and back", async () => {
    let show = (_tab: "overview" | "journal") => {};
    function Page() {
      const [tab, setTab] = useTabWithHash(["overview", "journal"] as const, "overview");
      const { pathname, search, hash } = useLocation();
      useEffect(() => {
        show = setTab;
        // The memory router leaves the window's address alone.
        window.location.hash = hash;
      }, [setTab, hash]);
      return <p>{`${tab} ${pathname}${search}${hash}`}</p>;
    }
    const page = await mountNode(container(), <Page />, [], `${RUN}?notification=ntf_1`);
    unmount = page.unmount;
    await act(async () => show("journal"));
    expect(page.text()).toBe(`journal ${RUN}?notification=ntf_1#journal`);
    await act(async () => show("overview"));
    expect(page.text()).toBe(`overview ${RUN}?notification=ntf_1`);
  });
});
