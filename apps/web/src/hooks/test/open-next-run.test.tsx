// SPDX-License-Identifier: Apache-2.0

/** Where the reader lands once they launched an agent. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { useLocation } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage();

const { client } = await import("../../api/client.ts");
const { RunAgentButton } = await import("../../components/run-agent-button.tsx");
const { i18nReady } = await import("../../i18n.ts");
const { reporter } = await import("../../test/agent-detail.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { useRunLauncher } = await import("../use-mutations.ts");
await i18nReady;

describe("a run launched from its agent", () => {
  const { mount, spies } = inAcme(container);
  const RUN = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2";
  beforeEach(() => {
    spies.push(
      spyOn(client, "POST").mockResolvedValue({
        data: { ...makeRun({ id: "run_2", spaceId: "spc_a" }), warnings: [] },
        response: new Response(),
      }),
    );
  });

  it("is opened", async () => {
    spies.push(
      spyOn(client, "GET").mockResolvedValue({ data: { data: [] }, response: new Response() }),
    );
    let here = "";
    function Probe() {
      const { pathname, hash } = useLocation();
      here = pathname + hash;
      const launcher = useRunLauncher("@acme/reporter");
      return <button onClick={() => launcher.launch({}, "spc_a")}>Lancer</button>;
    }
    const page = await mount(<Probe />, [testSpace("spc_a", ["agents:run"])]);
    await page.press("Lancer");
    expect(here).toBe(RUN);
  });

  it("is opened from a list, whose button waits for its agent to be read", async () => {
    const read = Promise.withResolvers<object>();
    spies.push(spyOn(client, "GET").mockReturnValue(read.promise));
    const page = await mount(<RunAgentButton packageId="@acme/reporter" spaceIds={["spc_a"]} />, [
      testSpace("spc_a", ["agents:read", "agents:run"]),
    ]);
    const waits = () => page.buttons().map(({ attributes }) => attributes.has("aria-busy"));
    await page.pressAtOnce("Lancer");
    expect(waits()).toEqual([true]);
    read.resolve({ data: reporter(), response: new Response() });
    await page.settle();
    expect(waits()).toEqual([false]);
    expect(page.address()).toBe(RUN);
  });
});
