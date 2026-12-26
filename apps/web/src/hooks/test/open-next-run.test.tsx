// SPDX-License-Identifier: Apache-2.0

/** Where the reader lands once what they sent, a launch, an answer or a message, has launched a run. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
const location = { pathname: "", origin: "http://localhost" };
installSpaStorage({ location });

const { client } = await import("../../api/client.ts");
const { i18nReady } = await import("../../i18n.ts");
const { runKeys } = await import("../../lib/query-keys.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { continuing, makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { useAnswerRun, useRunLauncher, useSendMessage } = await import("../use-mutations.ts");
await i18nReady;

const PAGE = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1";
const ELSEWHERE = "/o/acme/s/spc_a/dashboard";
const run = makeRun({ id: "run_1", spaceId: "spc_a" });
const launched = {
  ...makeRun({ id: "run_2", spaceId: "spc_a", ...continuing({ id: "run_1" }) }),
  conversation_id: "run_1",
  warnings: [],
};

describe("a run launched from a run's page", () => {
  const { mount, spies } = inAcme(container);

  it.each(["Répondre", "Envoyer"])(
    "(%s) is opened, unless its reader went elsewhere",
    async (label) => {
      for (const leaves of [false, true]) {
        let answer = () => {};
        const answered = new Promise<void>((resolve) => (answer = resolve));
        spies.push(
          spyOn(client, "GET").mockResolvedValue({ data: { data: [] }, response: new Response() }),
          spyOn(client, "POST").mockImplementation((async () => {
            await answered;
            return { data: launched, response: new Response() };
          }) as never),
        );
        let go: ReturnType<typeof useNavigate>;
        let here = "";
        function Probe() {
          go = useNavigate();
          const { pathname, hash } = useLocation();
          here = `${useNavigationType()} ${pathname}${hash}`;
          const reply = useAnswerRun(run, { onSettle: () => {} });
          const { send } = useSendMessage(run, "message", { onSent: () => {} });
          return (
            <>
              <button onClick={() => reply.launch({ skipped: true }, "spc_a")}>Répondre</button>
              <button onClick={() => send("Et la suite ?")}>Envoyer</button>
            </>
          );
        }
        location.pathname = PAGE;
        const page = await mount(
          <Probe />,
          [testSpace("spc_a", ["runs:read", "agents:read"])],
          PAGE,
        );
        await page.press(label);
        if (leaves) {
          location.pathname = ELSEWHERE;
          await act(async () => void go(ELSEWHERE));
        }
        answer();
        await page.settle();
        const next = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2#journal";
        expect(here).toBe(leaves ? `PUSH ${ELSEWHERE}` : `REPLACE ${next}`);
        // Its page opens drawn.
        const { queryClient } = page;
        expect(queryClient.getQueryData(runKeys.detail("org_1", "spc_a", "run_2"))).toEqual(
          launched,
        );
      }
    },
  );

  it("is opened from its agent, on the Journal when the agent is made to be talked to", async () => {
    for (const [message_field, hash] of [
      ["request", "#journal"],
      [null, ""],
    ] as const) {
      spies.push(
        spyOn(client, "GET").mockResolvedValue({ data: { data: [] }, response: new Response() }),
        spyOn(client, "POST").mockResolvedValue({
          data: { ...launched, message_field },
          response: new Response(),
        } as never),
      );
      let here = "";
      function Probe() {
        const { pathname, hash } = useLocation();
        here = pathname + hash;
        const launcher = useRunLauncher("@acme/reporter");
        return <button onClick={() => launcher.launch({}, "spc_a")}>Lancer</button>;
      }
      const page = await mount(<Probe />, [testSpace("spc_a", ["agents:run"])], ELSEWHERE);
      await page.press("Lancer");
      await page.settle();
      expect(here).toBe(`/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2${hash}`);
    }
  });
});
