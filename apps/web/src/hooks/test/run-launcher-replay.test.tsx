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

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LaunchRefusal } from "../../lib/run-launch.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { render } = await import("../../test/render.tsx");
const { launchedRunSpace, useRunLauncher } = await import("../use-mutations.ts");
const { studioPath } = await import("../../lib/addresses.ts");
const { launchDraftKey } = await import("../../lib/run-launch.ts");
const { errorMessage } = await import("../../lib/mutation-error.ts");
const { queryClient: appClient } = await import("../../lib/query-client.ts");
const { drafts } = await import("../../stores/composer-drafts.ts");
const { uploads } = await import("../../stores/uploads.ts");

const AGENT = "@acme/mailer";
const CRM = "@acme/crm";
const MAIL = "@acme/mail";
const DRIVE = "@acme/drive";

const refusal = (integrationId: string, code: string) =>
  new ApiError("missing_integration_connection", "refused", 409, [
    { field: `integrations.${integrationId}`, code, message: "refused" },
  ]);

function launcher(queryClient = new QueryClient()) {
  const captured: ReturnType<typeof useRunLauncher>[] = [];
  function Probe() {
    captured.push(useRunLauncher(AGENT));
    return null;
  }
  render(<Probe />, { queryClient });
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
      body: { message?: unknown; input?: unknown; connection_overrides?: unknown };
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

  it("keeps what its box holds while it is refused, which ends with the replay that is accepted", async () => {
    post
      .mockRejectedValueOnce(refusal(CRM, "not_connected"))
      .mockResolvedValue({ data: { id: "run_1", warnings: [] } });
    const key = launchDraftKey(AGENT, "spc_b");
    drafts.write(key, "Trie", null);
    const launch = launcher();
    launch.launch({ message: { text: "Trie" }, drafted: true }, "spc_b");
    await settled();
    expect(drafts.get(key).text).toBe("Trie");
    launch.retry({ [CRM]: ["c_new"] });
    await settled();
    expect(drafts.get(key).text).toBe("");
  });
});

describe("useRunLauncher — a launch that leaves long after its files were chosen", () => {
  const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });
  const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
  /** What each launch answers, then a run. */
  let answers: Error[];
  /** What an upload answers instead of an address. */
  let noUpload: Error | undefined;

  beforeEach(() => {
    answers = [];
    noUpload = undefined;
    let made = 0;
    post.mockImplementation(async (path: string) => {
      const refused = path === "/api/uploads" ? noUpload : answers.shift();
      if (refused) throw refused;
      if (path !== "/api/uploads") return { data: { id: "run_1", warnings: [] } };
      const url = "https://sink.test/1";
      return { data: { uri: `upload://upl_${++made}`, url, method: "PUT", headers: {} } };
    });
    stubs.push(spyOn(globalThis, "fetch").mockResolvedValue(new Response()));
  });
  afterEach(() => {
    setSystemTime();
    uploads.clear();
    appClient.clear();
  });

  const requests = () => post.mock.calls as unknown as Sent;
  const launches = () =>
    requests().flatMap(([path, { body }]) => (path === "/api/uploads" ? [] : [body]));

  it("sends them again to the same space, under what it names them in, at each try", async () => {
    const [attached, filled] = [
      await uploads.stage(file, "spc_b"),
      await uploads.stage(file, "spc_b"),
    ];
    answers.push(refusal(CRM, "not_connected"));
    const launch = launcher();
    launch.launch(
      { message: { text: "lis", files: [attached] }, input: { bill: filled } },
      "spc_b",
    );
    await settled();
    later(15);
    launch.retry({ [CRM]: ["c_new"] });
    await settled();
    expect(launches()).toEqual([
      { message: { text: "lis", files: ["upload://upl_1"] }, input: { bill: "upload://upl_2" } },
      {
        message: { text: "lis", files: ["upload://upl_3"] },
        input: { bill: "upload://upl_4" },
        connection_overrides: { [CRM]: ["c_new"] },
      },
    ]);
    const spaces = requests().map(([, { params }]) => params.header["X-Space-Id"]);
    expect(spaces).toEqual(Array(6).fill("spc_b"));
  });

  it("does not leave without one, and says why as for a file being chosen", async () => {
    const attached = await uploads.stage(file, "spc_b");
    later(15);
    noUpload = new ApiError("upload_staging_limit_exceeded", "Too many staged uploads", 429);
    const said = spyOn(toast, "error").mockReturnValue(1);
    stubs.push(said);
    const launch = launcher(appClient);
    launch.launch({ message: { files: [attached] } }, "spc_b");
    await settled();
    expect(launches()).toEqual([]);
    expect(said.mock.calls.map(([sentence]) => sentence)).toEqual([errorMessage(noUpload)]);
    noUpload = undefined;
    launch.launch({ message: { files: [attached] } }, "spc_b");
    await settled();
    expect(launches()).toEqual([{ message: { files: ["upload://upl_2"] } }]);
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
