// SPDX-License-Identifier: Apache-2.0

/**
 * Returning spaces to the organization's default or pin of an integration removes their own floor,
 * which may disable schedules: both reset doors warn with the count the server answers
 * (`schedules_disabled_count`), as every other default and pin write does, and say nothing at 0.
 *
 * No DOM: a probe captures each hook during a static render (no observer subscribes, so a reset's
 * own `onSuccess` never fires: the test waits on the mutation cache), the typed client's POST is
 * stubbed.
 */

import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { OverridesReset } from "../../components/settings/overrides-pill.tsx";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const { useResetOrgDefaultSpaces, useResetOrgPinSpaces } =
  await import("../use-org-integrations.ts");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const INTEGRATION = "@acme/gmail";
const AGENT = "@acme/mailer";

let answered = 0;
const posted: string[] = [];
const post = spyOn(client, "POST").mockImplementation((async (path: string) => {
  posted.push(path);
  return { data: { schedules_disabled_count: answered }, response: new Response() };
}) as never);
const warned = spyOn(toast, "warning").mockImplementation(() => 0);
afterAll(() => {
  post.mockRestore();
  warned.mockRestore();
});

/** Mounts a reset hook, runs it over `spaceIds`, and resolves once its mutation settled. */
async function resetSpaces(useReset: () => OverridesReset, spaceIds: readonly string[]) {
  const qc = new QueryClient();
  let value!: OverridesReset;
  function Probe() {
    value = useReset();
    return null;
  }
  render(<Probe />, { queryClient: qc });
  value.reset(spaceIds);
  const settled = () => {
    const all = qc.getMutationCache().getAll();
    return all.length > 0 && all.every((m) => m.state.status !== "pending");
  };
  while (!settled()) await Bun.sleep(1);
  expect(qc.getMutationCache().getAll()[0]!.state.status).toBe("success");
}

const RESETS = [
  ["the default", () => useResetOrgDefaultSpaces(INTEGRATION), "/default/reset"],
  ["a pin", () => useResetOrgPinSpaces(INTEGRATION, AGENT), "/pins/{agentPackageId}/reset"],
] as const;

beforeEach(() => {
  posted.length = 0;
  warned.mockClear();
});

describe("returning spaces to the organization's setting", () => {
  for (const [what, useReset, door] of RESETS) {
    it(`warns about the schedules a reset of ${what} disabled`, async () => {
      answered = 2;
      await resetSpaces(useReset, ["spc_a", "spc_b"]);
      expect(posted).toEqual([`/api/org-integrations/{scope}/{name}${door}`]);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]![0]).toBe(
        i18nModule.default.t("agents:schedule.disabledUnnamed", { count: 2 }),
      );
    });

    it(`says nothing when a reset of ${what} disabled none`, async () => {
      answered = 0;
      await resetSpaces(useReset, ["spc_a"]);
      expect(posted).toHaveLength(1);
      expect(warned).not.toHaveBeenCalled();
    });
  }
});
