// SPDX-License-Identifier: Apache-2.0

/** Where the reader lands once they launched an agent. */

import { describe, expect, it, spyOn } from "bun:test";
import { useLocation } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage();

const { client } = await import("../../api/client.ts");
const { i18nReady } = await import("../../i18n.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { useRunLauncher } = await import("../use-mutations.ts");
await i18nReady;

describe("a run launched from its agent", () => {
  const { mount, spies } = inAcme(container);

  it("is opened, on the Journal when the agent is made to be talked to", async () => {
    for (const [message_field, hash] of [
      ["request", "#journal"],
      [null, ""],
    ] as const) {
      spies.push(
        spyOn(client, "GET").mockResolvedValue({ data: { data: [] }, response: new Response() }),
        spyOn(client, "POST").mockResolvedValue({
          data: { ...makeRun({ id: "run_2", spaceId: "spc_a", message_field }), warnings: [] },
          response: new Response(),
        }),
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
      await page.settle();
      expect(here).toBe(`/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2${hash}`);
    }
  });
});
