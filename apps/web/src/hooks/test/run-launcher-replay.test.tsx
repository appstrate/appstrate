// SPDX-License-Identifier: Apache-2.0

/**
 * `useRunLauncher` against a launch the server refuses twice. Each "Re-run" replays what the
 * refused request sent, without its own pick for the integrations THAT refusal names — so a
 * pick dropped by the first replay stays dropped in the second, and a pick no refusal named
 * rides along to the end.
 *
 * No DOM: a probe captures the launcher during a static render, the typed client's POST is
 * stubbed, and the launcher is driven by hand.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LaunchRefusal } from "../../lib/run-launch.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { render } = await import("../../test/render.tsx");
const { launchedRunSpace, useRunLauncher } = await import("../use-mutations.ts");
const { studioPath } = await import("../../lib/addresses.ts");

const AGENT = "@acme/mailer";
const CRM = "@acme/crm";
const MAIL = "@acme/mail";
const DRIVE = "@acme/drive";

const refusal = (integrationId: string, code: string) =>
  new ApiError("missing_integration_connection", "refused", 409, [
    { field: `integrations.${integrationId}`, code, message: "refused" },
  ]);

function launcher() {
  const captured: ReturnType<typeof useRunLauncher>[] = [];
  function Probe() {
    captured.push(useRunLauncher(AGENT));
    return null;
  }
  render(<Probe />, { queryClient: new QueryClient() });
  return captured[0]!;
}

const settled = () => Bun.sleep(1);

let post: ReturnType<typeof spyOn>;
let stubs: { mockRestore: () => void }[];
beforeEach(() => {
  post = spyOn(client, "POST");
  // A launch leaves for the run page; outside an effect the router only warns about it.
  stubs = [post, spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  for (const s of stubs) s.mockRestore();
});

type Sent = Array<
  [
    string,
    {
      body: { input?: unknown; connection_overrides?: unknown };
      params: { header: Record<string, string | undefined> };
    },
  ]
>;

/** The body of each launch request, in order. */
const sentBodies = () => (post.mock.calls as unknown as Sent).map(([, init]) => init.body);
/** Their `connection_overrides` (`undefined`: none sent). */
const sentPicks = () => sentBodies().map((body) => body.connection_overrides);

describe("useRunLauncher — replaying a refused launch", () => {
  it("replays what each refused request sent, without the picks that refusal names", async () => {
    post
      .mockRejectedValueOnce(refusal(CRM, "override_outranked"))
      .mockRejectedValueOnce(refusal(DRIVE, "override_connection_unavailable"))
      .mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();

    const picks = { [CRM]: ["c_out"], [MAIL]: ["c_m"], [DRIVE]: ["c_d"] };
    launch.launch({ input: { prompt: "bonjour" }, connectionOverrides: picks }, "spc_b");
    await settled();
    launch.retry({});
    await settled();
    launch.retry({});
    await settled();

    expect(sentPicks()).toEqual([
      picks,
      // The first refusal names crm: its pick is dropped.
      { [MAIL]: ["c_m"], [DRIVE]: ["c_d"] },
      // The second names drive: its pick goes too, crm does not come back, mail still rides.
      { [MAIL]: ["c_m"] },
    ]);
    // The input typed in the run modal rides every replay.
    const input = { prompt: "bonjour" };
    expect(sentBodies().map((body) => body.input)).toEqual([input, input, input]);
    // Every replay names the space the launch was made in.
    const spaces = (post.mock.calls as unknown as Sent).map(([, init]) => init.params.header);
    expect(spaces).toEqual(Array(3).fill({ "X-Org-Id": undefined, "X-Space-Id": "spc_b" }));
  });

  it("names what was chosen in place of the picks refused, and names it again", async () => {
    post
      .mockRejectedValueOnce(refusal(CRM, "override_connection_unavailable"))
      .mockRejectedValueOnce(refusal(DRIVE, "not_connected"))
      .mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();
    launch.launch({ rerun_from: "run_0" }, "spc_b");
    await settled();
    launch.retry({ [CRM]: ["c_new"] });
    await settled();
    launch.retry({ [DRIVE]: [] });
    await settled();
    expect(sentPicks()).toEqual([
      undefined,
      { [CRM]: ["c_new"] },
      { [CRM]: ["c_new"], [DRIVE]: [] },
    ]);
  });

  it("drops every pick a refusal names, sending no empty map", async () => {
    post
      .mockRejectedValueOnce(refusal(CRM, "override_connection_unavailable"))
      .mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();
    launch.launch({ connectionOverrides: { [CRM]: ["c_gone"] } }, "spc_b");
    await settled();
    launch.retry({});
    await settled();
    expect(sentPicks()).toEqual([{ [CRM]: ["c_gone"] }, undefined]);
  });
});

describe("useRunLauncher — a refusal known before the launch", () => {
  const known: LaunchRefusal = {
    errors: [{ field: `integrations.${CRM}`, code: "not_connected", message: "refused" }],
    version: undefined,
  };

  it("posts nothing until the question is answered, then sends the launch once", async () => {
    post.mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();
    launch.ask(known, { version: "draft" }, "spc_b");
    await settled();
    expect(post).not.toHaveBeenCalled();

    launch.retry({});
    await settled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("a stale verdict still ends in the 409 path: the next answer replays the refused launch", async () => {
    post
      .mockRejectedValueOnce(refusal(CRM, "override_outranked"))
      .mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();
    launch.ask(known, { connectionOverrides: { [CRM]: ["c_out"], [MAIL]: ["c_m"] } }, "spc_b");
    launch.retry({});
    await settled();
    launch.retry({});
    await settled();
    // The answer is the modal's pin, never the launch's own pick for the refused integration.
    expect(sentPicks()).toEqual([{ [MAIL]: ["c_m"] }, { [MAIL]: ["c_m"] }]);
  });

  it("carries on with the step before the launch (the input form) instead of posting", async () => {
    const launch = launcher();
    let resumed = 0;
    launch.ask(known, () => resumed++, "spc_b");
    launch.retry({});
    await settled();
    expect(resumed).toBe(1);
    expect(post).not.toHaveBeenCalled();
    // Answered once: a later retry is the 409 path's, not this step again.
    post.mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    launch.retry({});
    await settled();
    expect(resumed).toBe(1);
  });

  it("forgets the step when the question is dismissed", async () => {
    post.mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const launch = launcher();
    let resumed = 0;
    launch.ask(known, () => resumed++, "spc_b");
    launch.dismiss();
    launch.retry({});
    await settled();
    expect(resumed).toBe(0);
  });
});

describe("the page a launch opens", () => {
  // What `useStudioPath` builds: an address without a space falls to the remembered Work scope.
  const studio = (rest: string, space?: Parameters<typeof studioPath>[0]["space"]) =>
    studioPath({ org: "acme", space: space ?? "spc_last" }, rest as never);

  it("opens a run launched from a package sheet in the space it was launched in, not the remembered one", () => {
    expect(studio("agents/@acme/mailer/runs/run_1", launchedRunSpace(false, "spc_b"))).toBe(
      "/o/acme/s/spc_b/agents/@acme/mailer/runs/run_1",
    );
  });

  it("stays under « Tous les espaces » when launched there", () => {
    expect(launchedRunSpace(true, "spc_b")).toBeUndefined();
  });
});
