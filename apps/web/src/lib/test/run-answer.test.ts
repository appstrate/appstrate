// SPDX-License-Identifier: Apache-2.0

/** Who gave the answer a run opens on. */

import { expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { makeRun } from "../../test/run-fixture.ts";
import { answeredBy } from "../run-answer.ts";

installSpaStorage();
const { default: i18n, i18nReady } = await import("../../i18n.ts");
await i18nReady;
await i18n.changeLanguage("fr");

const by = (over: Partial<EnrichedRun>) => answeredBy(makeRun(over), i18n.t);

it("names what launched the run before the person it runs for", () => {
  expect(by({})).toBe("Par Alice");
  expect(by({ end_user_name: "Sam" })).toBe("Par Sam");
  expect(by({ user_name: null })).toBeNull();
  expect(by({ origin_run_id: "run_0", origin_chat_session_id: "chs_1" })).toBe(
    "Répondu dans une conversation avec l’assistant",
  );
  const origin_run = { agent_name: "Veille" } as EnrichedRun["origin_run"];
  expect(by({ origin_run_id: "run_0", origin_run })).toBe("Par l’agent Veille");
  expect(by({ origin_run_id: "run_0" })).toBe("Par l’agent qui a lancé ce run");
});
