// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  buildEventEnvelope,
  credentialWebhookObject,
  runStatusWebhookObject,
} from "../../service.ts";
import { CURRENT_API_VERSION } from "../../../../lib/api-versions.ts";

describe("buildEventEnvelope", () => {
  it("builds a valid event envelope in full mode", () => {
    const { eventId, payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: {
        id: "run_123",
        status: "success",
        result: "output data",
      },
      payloadMode: "full",
    });

    expect(eventId).toStartWith("evt_");
    expect(payload.type).toBe("run.success");
    expect(payload.object).toBe("event");
    expect(payload.id).toBe(eventId);
    // Standard Webhooks' `timestamp`, RFC 3339 — no epoch-seconds `created`.
    expect(new Date(payload.timestamp as string).toISOString()).toBe(payload.timestamp as string);
    expect(payload).not.toHaveProperty("created");

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.result).toBe("output data");
  });

  it("stamps the envelope with the registry's current API version", () => {
    // Asserted against CURRENT_API_VERSION, never a literal: the envelope used
    // to hardcode the date, which silently drifted from the registry. Comparing
    // to the constant means a version bump cannot leave this payload stale.
    const { payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: { id: "run_123", status: "success" },
      payloadMode: "full",
    });

    expect(payload.apiVersion).toBe(CURRENT_API_VERSION);
  });

  it("strips result in summary mode", () => {
    const { payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: { id: "run_123", status: "success", result: "output" },
      payloadMode: "summary",
    });

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.result).toBeUndefined();
    expect(data.object.status).toBe("success");
  });

  it("carries the questions of a run that ended on them, in full mode alone", () => {
    const questions = [{ question: "Which country?", choices: [{ label: "France" }] }];
    const object = (payloadMode: "full" | "summary") =>
      buildEventEnvelope({
        eventType: "run.input_required",
        subject: { id: "run_123", status: "input_required", questions },
        payloadMode,
      }).payload.data;
    const run = { object: "run", id: "run_123", status: "input_required" };
    expect(object("full")).toEqual({ object: { ...run, questions } });
    expect(object("summary")).toEqual({ object: run });
  });

  it("surfaces inline-run marker as package: { ephemeral: true } in the envelope", () => {
    // Mirrors the payload the webhooks module constructs from
    // RunStatusChangeParams.packageEphemeral — downstream consumers
    // must be able to branch on package.ephemeral without an extra DB call.
    const { payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: {
        id: "run_123",
        status: "success",
        packageId: "@inline/r-abc",
        package: { ephemeral: true },
      },
      payloadMode: "full",
    });

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.package).toEqual({ ephemeral: true });
  });

  it("omits the package marker for classic (non-inline) runs", () => {
    const { payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: { id: "run_123", status: "success", packageId: "@acme/agent" },
      payloadMode: "full",
    });

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.package).toBeUndefined();
  });

  it("lets the caller override the inner `object` discriminator (run.connection_missing path)", () => {
    // run.connection_missing fires before a run row exists, so the caller
    // tags the `run` payload with `object: "run_attempt"` to make it
    // self-describing. The envelope passes the caller's `object` through.
    const { payload } = buildEventEnvelope({
      eventType: "run.connection_missing",
      subject: {
        object: "run_attempt",
        packageId: "@acme/agent",
        actor: { type: "user", id: "u1" },
        errors: [{ field: "integrations.@acme/x", code: "missing_integration_connection" }],
      },
      payloadMode: "full",
    });

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.object).toBe("run_attempt");
    expect(data.object.packageId).toBe("@acme/agent");
  });

  it("defaults the inner `object` to 'run' when the caller omits it", () => {
    const { payload } = buildEventEnvelope({
      eventType: "run.success",
      subject: { id: "run_xyz", status: "success" },
      payloadMode: "full",
    });

    const data = payload.data as { object: Record<string, unknown> };
    expect(data.object.object).toBe("run");
  });
});

describe("runStatusWebhookObject", () => {
  const started = {
    orgId: "org_1",
    runId: "run_123",
    packageId: "@acme/agent",
    spaceId: "spc_1",
    status: "started" as const,
  };

  it("carries the integrations a run.started run starts without", () => {
    const integrationsUnbound = [
      { integrationId: "@acme/slack", code: "not_connected" as const },
      {
        integrationId: "@acme/notion",
        code: "integration_unbound" as const,
        source: "admin_pin" as const,
      },
    ];
    expect(runStatusWebhookObject({ ...started, integrationsUnbound })).toEqual({
      id: "run_123",
      packageId: "@acme/agent",
      status: "started",
      // Named as on the run resource (`integration_package_id`), camelCased.
      integrationsUnbound: [
        { integrationPackageId: "@acme/slack", code: "not_connected" },
        { integrationPackageId: "@acme/notion", code: "integration_unbound", source: "admin_pin" },
      ],
    });
  });

  it("keeps `[]` (recorded, all bound) apart from absent (not recorded)", () => {
    expect(runStatusWebhookObject({ ...started, integrationsUnbound: [] })).toHaveProperty(
      "integrationsUnbound",
      [],
    );
    expect(runStatusWebhookObject(started)).not.toHaveProperty("integrationsUnbound");
  });
});

describe("credential.needs_reconnection body", () => {
  const body = (params: Parameters<typeof credentialWebhookObject>[0]) =>
    (
      buildEventEnvelope({
        eventType: "credential.needs_reconnection",
        subject: credentialWebhookObject(params),
        payloadMode: "full",
      }).payload as { type: string; data: { object: unknown } }
    ).data.object;

  it("names an integration connection by its package, auth, space and owner", () => {
    expect(
      body({
        kind: "integration_connection",
        orgId: "org_1",
        spaceId: "spc_1",
        connectionId: "conn_1",
        packageId: "@acme/gmail",
        authKey: "primary",
        owner: { type: "user", id: "u_1" },
        cause: "refresh_token_revoked",
      }),
    ).toEqual({
      object: "credential",
      kind: "integration_connection",
      spaceId: "spc_1",
      connectionId: "conn_1",
      packageId: "@acme/gmail",
      authKey: "primary",
      owner: { type: "user", id: "u_1" },
      cause: "refresh_token_revoked",
    });
  });

  it("names a model-provider credential by its id and provider, with no space", () => {
    expect(
      body({
        kind: "model_provider_credential",
        orgId: "org_1",
        credentialId: "cred_1",
        providerId: "openai",
        cause: "unrefreshable",
      }),
    ).toEqual({
      object: "credential",
      kind: "model_provider_credential",
      credentialId: "cred_1",
      providerId: "openai",
      cause: "unrefreshable",
    });
  });
});
