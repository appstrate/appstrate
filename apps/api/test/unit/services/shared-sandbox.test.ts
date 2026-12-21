// SPDX-License-Identifier: Apache-2.0

/** What may share a run's sandbox: the truth table of `sharedSandboxRefusal`, one test per row. */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import {
  sharedSandbox,
  sharedSandboxRefusal,
  type SandboxOwner,
  type SharedSandbox,
} from "../../../src/services/run-loop/shared-sandbox.ts";
import type { SandboxSession } from "../../../src/services/run-loop/sandbox-session.ts";
import { defaultTestAgentResources } from "../../helpers/run-resources.ts";

const MAIL = "@acme/mail";

function spec(
  connectionId: string | null,
  overrides: Partial<IntegrationSpawnSpec> = {},
): IntegrationSpawnSpec {
  return {
    integrationId: MAIL,
    namespace: "mail",
    sourceKind: "local",
    manifest: { name: MAIL, version: "1.0.0", server: { type: "node", entry_point: "index.js" } },
    ...(connectionId
      ? { connection: { id: connectionId, label: `Box ${connectionId}`, accountId: null } }
      : {}),
    spawnEnv: { TOKEN: "live-secret" },
    httpDeliveryAuths: {
      primary: {
        authType: "oauth2",
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        value: "live-secret",
        allowServerOverride: false,
        authorizedUris: ["https://mail.test/**"],
        expiresAtEpochMs: 1,
      },
    },
    egress: { authorizedUris: ["https://mail.test/**"], declaredUris: [], allowAllUris: false },
    toolAllowlist: ["search"],
    ...overrides,
  };
}

const login = (
  inputs: Record<string, string>,
  toolName = "login",
): NonNullable<IntegrationSpawnSpec["connectLogin"]> => ({
  toolName,
  authKey: "primary",
  authType: "custom",
  authorizedUris: ["https://mail.test/**"],
  deliveryHttp: {} as NonNullable<IntegrationSpawnSpec["connectLogin"]>["deliveryHttp"],
  variables: {},
  inputs,
});

const AT_1 = { [MAIL]: { version: "1.0.0", source: "version" as const } };

const runs = (
  specs: IntegrationSpawnSpec[],
  integrationVersions: SandboxOwner["integrationVersions"] = AT_1,
) => ({ specs, integrationVersions });

const sandboxOf = (
  specs: IntegrationSpawnSpec[],
  integrationVersions?: SandboxOwner["integrationVersions"],
): SharedSandbox =>
  sharedSandbox({
    runId: "run_owner",
    runSize: null,
    resources: defaultTestAgentResources(),
    ...runs(specs, integrationVersions),
  });

const refusal = (owner: IntegrationSpawnSpec[], child: ReturnType<typeof runs>) => {
  const error = sharedSandboxRefusal(sandboxOf(owner), child);
  return error && { code: error.code, detail: error.message };
};

function expectMismatch(
  owner: IntegrationSpawnSpec[],
  child: ReturnType<typeof runs>,
  difference: string,
) {
  const refused = refusal(owner, child);
  expect(refused?.code).toBe("run_tree_sandbox_mismatch");
  expect(refused?.detail).toContain(`'${MAIL}'`);
  expect(refused?.detail).toContain(difference);
  expect(refused?.detail).toContain('`workspace: "separate"`');
  expect(refused?.detail).not.toContain("live-secret");
}

describe("the start of a shared sandbox", () => {
  it("cut by its owner's end is no failure to share, and any other failure is the sharer's", async () => {
    const run = (signal: AbortSignal) => ({ runToken: "t", callTimeoutMs: 1_000, signal });
    const owner = new AbortController();
    const cut = sandboxOf([spec("a")]);
    const opening = Promise.withResolvers<SandboxSession>();
    cut.open(opening.promise, owner.signal);
    const sharer = new AbortController();
    const waiting = cut.attach(run(sharer.signal));
    owner.abort(new Error("the owner ended"));
    opening.reject(new Error("start interrupted"));
    await Bun.sleep(0);
    // The sharer ends by the cancel of its owner's end, not by a start it would read as failed.
    sharer.abort(new Error("Cancelled: its parent run ended"));
    await expect(waiting).rejects.toThrow("Cancelled: its parent run ended");

    const failed = sandboxOf([spec("a")]);
    failed.open(Promise.reject(new Error("no image")), new AbortController().signal);
    await expect(failed.attach(run(new AbortController().signal))).rejects.toThrow("no image");
  });
});

describe("sharedSandboxRefusal", () => {
  it("passes the same runner, whatever either run selects of its tools or its credential's age", () => {
    const refreshed = spec("a", {
      namespace: "mail_2",
      spawnEnv: { TOKEN: "newer" },
      httpDeliveryAuths: {
        primary: {
          ...spec("a").httpDeliveryAuths!.primary!,
          value: "newer",
          expiresAtEpochMs: 2,
        },
      },
      toolAllowlist: ["send"],
      hiddenTools: ["x"],
    });
    expect(refusal([spec("a")], runs([refreshed]))).toBeNull();
  });

  it("asks nothing of a child with no local integration, not even a sandbox", () => {
    expect(sharedSandboxRefusal(null, runs([]))).toBeNull();
  });

  it("passes over an integration only the sandbox runs", () => {
    const shell = spec(null, { integrationId: "@acme/shell" });
    expect(refusal([spec("a"), shell], runs([spec("a")]))).toBeNull();
  });

  it("refuses when there is no sandbox to share, or its owner is ending", async () => {
    const ending = sandboxOf([spec("a")]);
    await ending.end();
    for (const sandbox of [null, ending]) {
      const refused = sharedSandboxRefusal(sandbox, runs([spec("a")]));
      expect(refused?.code).toBe("run_tree_no_sandbox_to_share");
      expect(refused?.message).toContain(`'${MAIL}'`);
      expect(refused?.message).toContain('`workspace: "separate"`');
    }
  });

  it("refuses a sandbox that did not start, or was lost", async () => {
    const failed = sandboxOf([spec("a")]);
    failed.open(Promise.reject(new Error("no image")), new AbortController().signal);
    const lost = sandboxOf([spec("a")]);
    const session = { lostError: () => new Error("gone") } as unknown as SandboxSession;
    lost.open(Promise.resolve(session), new AbortController().signal);
    await Bun.sleep(0);
    for (const sandbox of [failed, lost]) {
      expect(sharedSandboxRefusal(sandbox, runs([spec("a")]))?.code).toBe(
        "run_tree_no_sandbox_to_share",
      );
    }
  });

  it("refuses an integration the sandbox does not run", () => {
    expectMismatch(
      [spec(null, { integrationId: "@acme/shell" })],
      runs([spec("a")]),
      "not running",
    );
  });

  it("refuses another version, or the same one from another source", () => {
    expectMismatch(
      [spec("a")],
      runs([spec("a")], { [MAIL]: { version: "1.1.0", source: "version" } }),
      "runs there at 1.0.0, the child run resolves 1.1.0",
    );
    expectMismatch(
      [spec("a")],
      runs([spec("a")], { [MAIL]: { version: null, source: "system" } }),
      "runs there at 1.0.0, the child run resolves system",
    );
  });

  it("refuses a draft the owner was launched with: a child resolves a published version", () => {
    const owner = sandboxOf([spec("a")], { [MAIL]: { version: null, source: "draft" } });
    expect(sharedSandboxRefusal(owner, runs([spec("a")]))?.message).toContain(
      "runs there at draft, the child run resolves 1.0.0",
    );
  });

  it("refuses any other set of connections: another, fewer, more, none", () => {
    const sets: [IntegrationSpawnSpec[], IntegrationSpawnSpec[]][] = [
      [[spec("a")], [spec("b")]],
      [[spec("a"), spec("b")], [spec("a")]],
      [[spec("a")], [spec("a"), spec("b")]],
      [[spec("a")], [spec(null)]],
      [[spec(null)], [spec("a")]],
    ];
    for (const [owner, child] of sets) expectMismatch(owner, runs(child), "other connections");
  });

  it("refuses a runner started otherwise, in every field that shapes it", () => {
    const delivery = spec("a").httpDeliveryAuths!.primary!;
    const shapes: [Partial<IntegrationSpawnSpec>, string][] = [
      [
        { manifest: { name: MAIL, version: "1.0.0", server: { type: "python" } } },
        "another server",
      ],
      [{ workspaceMount: { mount: "/workspace", access: "rw" } }, "another mount"],
      [{ network: "proxy" }, "other network rules"],
      [
        { egress: { authorizedUris: [], declaredUris: [], allowAllUris: true } },
        "other network rules",
      ],
      [{ sized: true }, "another machine"],
      [{ spawnEnv: { TOKEN: "live-secret", REGION: "eu" } }, "another credential delivery"],
      [
        { fileMounts: { "/run/key": { content_b64: "live-secret", mode: "0400" } } },
        "another credential delivery",
      ],
      [
        { httpDeliveryAuths: { primary: { ...delivery, headerName: "X-Key" } } },
        "another credential delivery",
      ],
      [{ connectLogin: login({ password: "live-secret" }) }, "another login"],
    ];
    for (const [shape, difference] of shapes) {
      expectMismatch([spec("a")], runs([spec("a", shape)]), difference);
    }
    const signedIn = (inputs: Record<string, string>, tool?: string) =>
      spec("a", { connectLogin: login(inputs, tool) });
    const owner = [signedIn({ password: "live-secret" })];
    expect(refusal(owner, runs([signedIn({ password: "newer" })]))).toBeNull();
    expectMismatch(owner, runs([signedIn({ code: "live-secret" })]), "another login");
    expectMismatch(owner, runs([signedIn({ password: "live-secret" }, "sso")]), "another login");
  });
});
