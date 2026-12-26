// SPDX-License-Identifier: Apache-2.0

/** Where the reader lands once what they sent in an exchange, an answer or a message, has launched a run. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { useLocation, useNavigate } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
const location = { pathname: "", origin: "http://localhost" };
installSpaStorage({ location });

const { client } = await import("../../api/client.ts");
const { i18nReady } = await import("../../i18n.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { continuing, makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { useAnswerRun, useSendMessage } = await import("../use-mutations.ts");
await i18nReady;

const EXCHANGE = "/o/acme/s/spc_a/runs/conversations/run_1";
const ELSEWHERE = "/o/acme/s/spc_a/dashboard";
const run = makeRun({ id: "run_1", spaceId: "spc_a" });
const launched = {
  ...makeRun({ id: "run_2", spaceId: "spc_a", ...continuing({ id: "run_1" }) }),
  conversation_id: "run_1",
  warnings: [],
};

describe("a run launched from an exchange", () => {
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
          const { pathname, search } = useLocation();
          here = pathname + search;
          const reply = useAnswerRun(run, { onSettle: () => {} });
          const { send } = useSendMessage(run, { onSent: () => {} });
          return (
            <>
              <button onClick={() => reply.launch({ skipped: true }, "spc_a")}>Répondre</button>
              <button onClick={() => send("Et la suite ?")}>Envoyer</button>
            </>
          );
        }
        location.pathname = EXCHANGE;
        const page = await mount(<Probe />, [testSpace("spc_a", ["runs:read"])], EXCHANGE);
        await page.press(label);
        if (leaves) {
          location.pathname = ELSEWHERE;
          await act(async () => void go(ELSEWHERE));
        }
        answer();
        await page.settle();
        expect(here).toBe(leaves ? ELSEWHERE : `${EXCHANGE}?message=run_2`);
      }
    },
  );
});
