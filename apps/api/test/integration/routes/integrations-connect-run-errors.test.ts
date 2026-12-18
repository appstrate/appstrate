// SPDX-License-Identifier: Apache-2.0
/**
 * Failure legibility of the connect-run substrate AT THE ROUTE BOUNDARY.
 *
 * Both connect surfaces —
 *   - `POST /api/integrations/{packageId}/auths/{authKey}/connect/fields` (member,
 *     programmatic), and
 *   - `POST /api/integrations/connect/submit` (the HOSTED end-user form, reachable
 *     by someone who is not a member of the organization)
 * — reach `OrchestratedStrategy` → `ConnectRunExecutor`, whose failures used to
 * collapse into one opaque `500 / internal_error / "An internal error occurred"`.
 * The unit suite covers the thrown shapes; this suite proves the shapes actually
 * survive the routes' `if (err instanceof ApiError) throw err;` passthrough and
 * come out of the HTTP boundary with the right status, message — and, for the
 * hosted form, WITHOUT operator- or sidecar-internal detail.
 *
 * The real `createConnectRunExecutor()` runs: only the instance's sandbox backend is swapped for
 * a fake whose sidecar answers the connect result verbatim.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { fieldsConnect, hostedSubmit, type ProblemBody } from "../../helpers/connect-surfaces.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
  connectToolBlock,
} from "../../helpers/integration-manifests.ts";
import { startFakeSandbox, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";

const INTEGRATION_ID = "@myorg/portal";

/** A `custom` auth whose connect is a `runAt: "link"` connect.tool → OrchestratedStrategy. */
function connectToolManifest(): IntegrationManifest {
  return localIntegrationManifest({
    name: INTEGRATION_ID,
    displayName: "Portal",
    auths: {
      session: {
        type: "custom",
        authorizedUris: ["https://portal.example.test/**"],
        credentialFields: ["email", "password"],
        connect: connectToolBlock({ tool: "login", runAt: "link", produces: ["session_token"] }),
        delivery: httpHeaderDelivery({
          name: "Authorization",
          prefix: "Bearer ",
          field: "session_token",
        }),
      },
    },
  });
}

let fake: FakeSandbox | undefined;
/** A sandbox backend whose connect sidecar answers `error`. */
function failingSandbox(error: string): void {
  fake = startFakeSandbox({ connectResult: () => ({ error }) });
  _setSandboxBackendForTesting(fake.backend);
}

/** Both connect doors for this integration's `session` auth. */
const submitFields = (ctx: TestContext) =>
  fieldsConnect(ctx, INTEGRATION_ID, "session", { email: "a@b.c", password: "pw" });
const submitHosted = (ctx: TestContext, credentials: Record<string, unknown>) =>
  hostedSubmit(ctx, INTEGRATION_ID, "session", credentials);

describe("connect-run failures at the route boundary", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedPackage({
      id: INTEGRATION_ID,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: connectToolManifest(),
    });
  });

  afterEach(() => {
    fake?.close();
    fake = undefined;
    _setSandboxBackendForTesting(undefined);
  });

  it("surfaces a login-tool rejection to the member flow as a 400 naming cause and remedy", async () => {
    failingSandbox("connect-login: login tool reported an error: MFA code required");

    const res = await submitFields(ctx);

    expect(res.status).toBe(400);
    const body = (await res.json()) as ProblemBody;
    expect(body.detail).toContain("MFA code required");
    expect(body.detail).toContain("Check the credentials you submitted");
    expect(body.code).toBe("login_rejected");
    expect(body.param).toBe("credentials");
  });

  it("surfaces a login-tool rejection to the HOSTED end-user form as a 400 with the same diagnostic", async () => {
    failingSandbox("connect-login: login tool reported an error: Wrong password");

    const res = await submitHosted(ctx, { email: "a@b.c", password: "nope" });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ProblemBody;
    // The end user's own credential problem — safe to tell them, and the only
    // thing that makes the hosted form actionable.
    expect(body.detail).toContain("Wrong password");
  });

  it("keeps a sidecar-internal failure a generic 500 that leaks no internals", async () => {
    // A runner-spawn fault lands on the SAME channel as the login diagnostic, but its text
    // carries namespaces / host paths / env-var names.
    failingSandbox(
      "runConnectOnce: spec has no manifest.server to spawn (/tmp/afps-ca-connect-9f2/ca.pem, CONNECT_RESULT_KEY)",
    );

    const res = await submitFields(ctx);

    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(JSON.parse(raw).detail).toBe("An internal error occurred");
    for (const internal of [
      "runConnectOnce",
      "manifest.server",
      "/tmp/afps-ca-connect",
      "CONNECT_RESULT_KEY",
    ]) {
      expect(raw).not.toContain(internal);
    }
  });

  it("refuses both doors with 409 sandbox_backend_missing on an instance with no sandbox backend", async () => {
    _setSandboxBackendForTesting(null);

    for (const res of [
      await submitFields(ctx),
      await submitHosted(ctx, { email: "a@b.c", password: "pw" }),
    ]) {
      expect(res.status).toBe(409);
      const body = (await res.json()) as ProblemBody;
      expect(body.code).toBe("sandbox_backend_missing");
      // The hosted form is reachable from outside the organization: the remedy is logged only.
      expect(JSON.stringify(body)).not.toContain("SANDBOX_ADAPTER");
    }
  });
});
