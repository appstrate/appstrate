// SPDX-License-Identifier: Apache-2.0

/**
 * The launches the SPA builds before `useRunAgent` puts them on the wire.
 *
 * The replay of a launch refused with `409 missing_integration_connection` changes
 * its connections alone, and only for the integrations the 409 refused: dropping
 * anything else changes the run, or gets it refused (an agent with a required
 * input refuses a replay without it). "Lancer avec options…" sends an
 * option only when set, so an untouched modal launches what plain "Lancer" does.
 */

import { describe, it, expect } from "bun:test";
import { ApiError } from "../../api/errors.ts";
import type { MissingIntegrationFieldError } from "../connection-choice.ts";
import { makeRun } from "../../test/run-fixture.ts";
import {
  changedFromRun,
  inheritedEntry,
  launchFromOptions,
  launchRefusal,
  readinessRefusal,
  launchFlight,
  replayLaunch,
  retryLaunch,
  runAgentRequest,
  type ConnectionPicks,
  type RunLaunch,
  type Said,
} from "../run-launch.ts";

describe("launchFlight", () => {
  /** A launch whose request the test settles by hand. */
  function pendingLaunch() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    let started = 0;
    const start = () => {
      started += 1;
      return promise;
    };
    return { start, resolve, reject, started: () => started };
  }
  const settled = () => new Promise((r) => setTimeout(r, 0));
  /** A flight and the pending flag it reports, as the launcher shows it. */
  function flightWithBusy() {
    const busy: boolean[] = [];
    return { flight: launchFlight((b) => busy.push(b)), busy };
  }

  it("sends one request for a double click", async () => {
    const { flight } = flightWithBusy();
    const first = pendingLaunch();
    const second = pendingLaunch();
    // Both clicks land before React re-renders with `isPending`.
    flight.run(first.start, {});
    flight.run(second.start, {});
    expect([first.started(), second.started()]).toEqual([1, 0]);
    first.resolve();
    await settled();
  });

  it("frees the slot when the launch succeeds, and when it fails", async () => {
    const { flight, busy } = flightWithBusy();
    const ok = pendingLaunch();
    const seen: string[] = [];
    flight.run(ok.start, { onSuccess: () => seen.push("ok") });
    ok.resolve();
    await settled();

    const refused = pendingLaunch();
    flight.run(refused.start, { onError: (e) => seen.push(e.message) });
    expect(refused.started()).toBe(1);
    refused.reject(new Error("409"));
    await settled();

    expect(seen).toEqual(["ok", "409"]);
    expect(busy).toEqual([true, false, true, false]);
    const next = pendingLaunch();
    flight.run(next.start, {});
    expect(next.started()).toBe(1);
  });

  it("a launch dismissed while in flight keeps the slot, reports nothing, then frees it", async () => {
    const { flight, busy } = flightWithBusy();
    const retry = pendingLaunch();
    const seen: string[] = [];
    flight.run(retry.start, { onError: (e) => seen.push(e.message) });
    flight.forget();

    // Still being created server-side: a click now would be a second run.
    const tooEarly = pendingLaunch();
    flight.run(tooEarly.start, {});
    expect(tooEarly.started()).toBe(0);
    expect(busy).toEqual([true]);

    retry.reject(new Error("409"));
    await settled();
    expect(seen).toEqual([]);
    expect(busy).toEqual([true, false]);
    const next = pendingLaunch();
    flight.run(next.start, {});
    expect(next.started()).toBe(1);
  });
});

describe("changedFromRun", () => {
  const note = {
    uri: "appfile://file_note2026",
    name: "note.txt",
    mime_type: "text/plain",
    size: 3,
  };
  const mars = "appfile://file_mars2026";
  const avril = "appfile://file_avril2026";
  const input = { lang: "fr", facture: mars, pieces: [] };
  const ran = makeRun({ message: { text: "Bonjour\n", files: [note] }, input });
  const asSent = { text: "Bonjour\n", files: [{ uri: note.uri }] };
  /** Beside `rerun_from`, what the server does not take from the run; no box drawn: `said` is `null`. */
  const sent = (
    values: Record<string, unknown>,
    { edited = false, said = asSent }: { edited?: boolean; said?: Said } = {},
  ) => {
    const form = { values, edited, files: ["facture", "pieces"] };
    const launch = replayLaunch(ran, true, changedFromRun(ran, said, form));
    const { rerun_from, ...body } = runAgentRequest("@acme/agent", launch, null).body as {
      rerun_from?: string;
    } & Record<string, unknown>;
    expect(rerun_from).toBe(ran.id);
    return body;
  };

  it("sends the parameters whole once one is edited, emptied ones too, the message left to the run", () => {
    const values = { ...input, lang: "en" };
    expect(sent(values, { edited: true })).toEqual({ input: values });
    expect(sent({}, { edited: true })).toEqual({ input: {} });
  });

  it("sends nothing while the fields hold the files of the run, none and an empty list being one", () => {
    expect(sent(input)).toEqual({});
    expect(sent({ lang: "fr", facture: mars })).toEqual({});
  });

  it.each([
    ["lost its file", { lang: "fr" }],
    ["was given another", { lang: "fr", facture: avril }],
    ["was given one", { ...input, pieces: [avril] }],
  ])("sends the parameters whole once a field of the box %s", (_, values) => {
    expect(sent(values)).toEqual({ input: values });
  });

  it("leaves to the run what no one edited in a form without a box, whose settings may give more", () => {
    expect(sent({ ...input, pieces: [avril] }, { said: null })).toEqual({});
  });
});

describe("launchRefusal", () => {
  const ITEM = {
    field: "integrations.@acme/crm",
    code: "not_connected",
    message: "connect",
  } as const;
  const refusal = (extensions?: Record<string, unknown>) =>
    new ApiError("missing_integration_connection", "refused", 409, [ITEM], extensions);

  it("reads the version the 409 judged, so recovery reads that version's readiness", () => {
    expect(launchRefusal(refusal({ version_ref: "1.2.0" }))).toEqual({
      errors: [ITEM],
      version: "1.2.0",
    });
    expect(launchRefusal(refusal({ version_ref: "draft" }))?.version).toBe("draft");
  });

  it("names no version the server did not", () => {
    expect(launchRefusal(refusal())).toEqual({ errors: [ITEM], version: undefined });
  });

  it("is null for any other failure", () => {
    expect(launchRefusal(new ApiError("not_found", "gone", 404))).toBeNull();
    expect(launchRefusal(new Error("network"))).toBeNull();
  });
});

describe("readinessRefusal", () => {
  const item = (field: string, code: MissingIntegrationFieldError["code"] | "agent_not_active") =>
    ({ field, code, message: "blocks" }) as MissingIntegrationFieldError;

  it("asks the readiness's run-blocking integration items, for the version it judged", () => {
    const crm = item("integrations.@acme/crm", "not_connected");
    expect(readinessRefusal({ errors: [crm] }, "1.2.0")).toEqual({
      errors: [crm],
      version: "1.2.0",
    });
  });

  it("leaves the agent's own switch to the run button: no connection question", () => {
    const off = item("agent", "agent_not_active");
    const crm = item("integrations.@acme/crm", "integration_not_active");
    expect(readinessRefusal({ errors: [off] }, undefined)).toBeNull();
    expect(readinessRefusal({ errors: [off, crm] }, undefined)?.errors).toEqual([crm]);
  });

  it("asks nothing when nothing blocks or no verdict was read", () => {
    expect(readinessRefusal({ errors: [] }, undefined)).toBeNull();
    expect(readinessRefusal(undefined, undefined)).toBeNull();
  });
});

describe("retryLaunch", () => {
  const retry = (
    launch: RunLaunch,
    errors: Parameters<typeof retryLaunch>[1],
    chosen: ConnectionPicks = {},
  ) => retryLaunch(launch, errors, chosen);

  it("replays the input typed in the run modal", () => {
    expect(
      retry(
        {
          input: { prompt: "bonjour" },
          version: "draft",
          connectionOverrides: { "@acme/crm": ["conn_1"] },
        },
        [],
      ),
    ).toEqual({
      input: { prompt: "bonjour" },
      version: "draft",
      connectionOverrides: { "@acme/crm": ["conn_1"] },
    });
  });

  it("replays a rerun_from launch without inventing an input", () => {
    expect(retry({ rerun_from: "run_1", version: "1.0.0" }, [])).toEqual({
      rerun_from: "run_1",
      version: "1.0.0",
    });
  });

  it("keeps the launch's run options, the run it continues included", () => {
    const launch = {
      version: "draft",
      previous_response_id: "run_1",
      modelId: "model_1",
      generation: { temperature: 0.2 },
      dependencyOverrides: { "@acme/skill": "draft" },
    };
    expect(retry(launch, [])).toEqual(launch);
  });

  it("drops the launch's own pick of each refused integration, whatever the code", () => {
    const codes = [
      "override_outranked",
      "override_connection_unavailable",
      "auth_serves_no_selected_tool",
      "needs_reconnection",
      "insufficient_scopes",
      "must_choose_connection",
      "required_integration_unbound",
    ] as const;
    const launch = { input: { prompt: "bonjour" }, connectionOverrides: { "@acme/crm": ["c1"] } };
    for (const code of codes) {
      expect(
        retry(launch, [
          { field: "integrations.@acme/crm", code, message: code, connection_id: "c1" },
        ]),
      ).toEqual({ input: { prompt: "bonjour" } });
    }
  });

  it("keeps the own pick of an integration the 409 does not name", () => {
    expect(
      retry(
        { connectionOverrides: { "@acme/crm": ["conn_expired"], "@acme/mail": ["conn_mail"] } },
        [{ field: "integrations.@acme/crm", code: "needs_reconnection", message: "reconnect" }],
      ),
    ).toEqual({ connectionOverrides: { "@acme/mail": ["conn_mail"] } });
  });

  it("replays a launch without picks unchanged", () => {
    const launch = { input: { prompt: "bonjour" }, version: "draft" };
    expect(
      retry(launch, [
        { field: "integrations.@acme/crm", code: "not_connected", message: "connect" },
      ]),
    ).toEqual(launch);
  });

  it("states what was chosen for the refused integrations, beside the picks that hold", () => {
    const refused = [
      { field: "integrations.@acme/crm", code: "override_connection_unavailable", message: "gone" },
      { field: "integrations.@acme/docs", code: "not_connected", message: "connect" },
    ] as const;
    const own = { "@acme/crm": ["c_gone"], "@acme/mail": ["c_mail"] };
    const chosen = { "@acme/crm": ["c_new"], "@acme/docs": [] };
    expect(retry({ connectionOverrides: own }, refused, chosen)).toEqual({
      connectionOverrides: { "@acme/mail": ["c_mail"], ...chosen },
    });
    expect(retry({ rerun_from: "run_1" }, refused, chosen)).toEqual({
      rerun_from: "run_1",
      connectionOverrides: chosen,
    });
  });
});

describe("launchFromOptions", () => {
  const untouched = {
    version: "draft",
    overrides: {},
    declaredIntegrations: ["@acme/crm"],
    dependencyOverrides: {},
  };

  it("sends only the version when nothing was set, like plain Lancer", () => {
    expect(launchFromOptions(untouched)).toEqual({ version: "draft" });
  });

  it("sends an override of 'no connection' as an empty set", () => {
    expect(
      launchFromOptions({ ...untouched, overrides: { connection_overrides: { "@acme/crm": [] } } }),
    ).toEqual({ version: "draft", connectionOverrides: { "@acme/crm": [] } });
  });

  it("maps every set option onto its launch field", () => {
    expect(
      launchFromOptions({
        message: { text: "Bonjour" },
        input: { prompt: "bonjour" },
        version: "1.0.0",
        overrides: {
          model_id_override: "model_1",
          generation_config_override: { temperature: 0.2 },
          connection_overrides: { "@acme/crm": ["conn_1"] },
        },
        declaredIntegrations: ["@acme/crm"],
        dependencyOverrides: { "@acme/skill": "draft" },
      }),
    ).toEqual({
      message: { text: "Bonjour" },
      input: { prompt: "bonjour" },
      version: "1.0.0",
      modelId: "model_1",
      generation: { temperature: 0.2 },
      connectionOverrides: { "@acme/crm": ["conn_1"] },
      dependencyOverrides: { "@acme/skill": "draft" },
    });
  });

  it("drops a pick for an integration the launched version does not declare", () => {
    const picks = { "@acme/crm": ["conn_1"], "@acme/retired": ["conn_9"] };
    expect(
      launchFromOptions({ ...untouched, overrides: { connection_overrides: picks } })
        .connectionOverrides,
    ).toEqual({ "@acme/crm": ["conn_1"] });
  });

  it("keeps every pick while the version's integrations have not loaded", () => {
    const picks = { "@acme/crm": ["conn_1"], "@acme/drive": ["conn_2"] };
    expect(
      launchFromOptions({
        ...untouched,
        overrides: { connection_overrides: picks },
        declaredIntegrations: undefined,
      }).connectionOverrides,
    ).toEqual(picks);
  });

  it("leaves out empty overrides instead of sending blanks", () => {
    expect(
      launchFromOptions({
        ...untouched,
        overrides: { model_id_override: "" },
      }),
    ).toEqual({ version: "draft" });
  });
});

describe("the launch body", () => {
  it("carries every option a launch sets", () => {
    const { body } = runAgentRequest(
      "@acme/reporter",
      launchFromOptions({
        input: { prompt: "bonjour" },
        version: "1.0.0",
        overrides: {
          model_id_override: "model_1",
          generation_config_override: { temperature: 0.2 },
          connection_overrides: { "@acme/crm": ["conn_1"] },
        },
        declaredIntegrations: ["@acme/crm"],
        dependencyOverrides: { "@acme/skill": "draft" },
      }),
      "spc_a",
    );
    // Read as a plain record: the spec types free-form input as `Record<string, never>`.
    const sent: Record<string, unknown> = body;
    expect(sent).toEqual({
      input: { prompt: "bonjour" },
      connection_overrides: { "@acme/crm": ["conn_1"] },
      modelId: "model_1",
      generation: { temperature: 0.2 },
      dependency_overrides: { "@acme/skill": "draft" },
    });
  });
});

describe("replayLaunch", () => {
  const ran = { id: "run_2", version_ref: "1.2.0" };
  /** What reaches the API: a launch field its body leaves out would be lost silently. */
  const sent = (launch: ReturnType<typeof replayLaunch>) => {
    const { params, body } = runAgentRequest("@acme/reporter", launch, "spc_a");
    return { version: params.query.version, body: body as Record<string, unknown> };
  };

  it("names the run, on the version it executed, with what was changed of it", () => {
    expect(sent(replayLaunch(ran, true))).toEqual({
      version: "1.2.0",
      body: { rerun_from: "run_2" },
    });
    const changed = { message: { text: "Bonsoir" }, input: { topic: "reviewed" } };
    expect(sent(replayLaunch(ran, true, changed))).toEqual({
      version: "1.2.0",
      body: { rerun_from: "run_2", ...changed },
    });
  });

  it("replays a draft for its author alone", () => {
    const draft = { ...ran, version_ref: "draft" };
    expect(sent(replayLaunch(draft, true)).version).toBe("draft");
    expect(sent(replayLaunch(draft, false)).version).toBeUndefined();
  });
});

describe("inheritedEntry", () => {
  const m1 = { id: "m1", enabled: true };
  const m2 = { id: "m2", enabled: true };
  const off = { id: "off", enabled: false };
  const usable = (m: { id: string; enabled: boolean }) => m.enabled;

  it("names the agent's own setting ahead of the organization default", () => {
    expect(inheritedEntry([m1, m2], "m2", m1, usable)).toBe(m2);
  });

  it("falls to the organization default with no setting, or one whose entry is gone", () => {
    expect(inheritedEntry([m1, m2], null, m1, usable)).toBe(m1);
    expect(inheritedEntry([m1], "deleted", m1, usable)).toBe(m1);
    expect(inheritedEntry(undefined, "m2", undefined, usable)).toBeUndefined();
  });

  it("falls to the organization default past a setting the server skips", () => {
    expect(inheritedEntry([m1, off], "off", m1, usable)).toBe(m1);
  });
});
