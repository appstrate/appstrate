// SPDX-License-Identifier: Apache-2.0

/**
 * The `{ns}__api_call` tools of an integration, for a run the platform executes in-process: each
 * call is checked against the run's access rule (`run-integration-access.ts`), then sent through
 * the credential proxy's core (`proxyCall`, over `runApiCall`) on the run's bound connection, and
 * journaled as one connection call of the run.
 */

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { ApiCallSpec, IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import { isRasterImageMime, isTextShapedContentType, normalizeMime } from "@appstrate/core/mime";
import { isPlatformRequestHeader } from "@appstrate/connect/platform-request-headers";
import {
  decodeStrictBase64,
  inlineApiCallRequestJsonSchema,
  inlineApiCallRequestSchema,
  invalidApiCallArguments,
  templateHost,
} from "@appstrate/afps-runtime/resolvers";
import {
  UPSTREAM_HEADER_ALLOWLIST,
  UPSTREAM_META_KEY,
  type UpstreamMeta,
} from "@appstrate/mcp-transport";
import type { ToolSource } from "@appstrate/runner-pi";
import { withBufferedBody, type runCallGate } from "@appstrate/runner-pi/large-result";
import type { Actor } from "../../../lib/actor.ts";
import { ApiError } from "../../../lib/errors.ts";
import { trackAudit } from "../../audit.ts";
import { recordConnectionCalls } from "../../credential-proxy/call-journal.ts";
import { bodyReadError, proxyCall, ProxyCallError } from "../../credential-proxy/core.ts";
import { platformRunSelection } from "../../credential-proxy/integration-resolver.ts";
import { requireRunActor } from "../../integration-credentials-resolver.ts";
import { getCredentialProxyLimits } from "../../proxy-limits.ts";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
  type RunIntegrationAccessRun,
} from "../../run-integration-access.ts";
import { exposeSpecTools, upstreamTool, type SpecExposure } from "./exposure.ts";

/** The run an `api_call` acts for, as its access rule and journal read it. */
export interface ApiCallRun extends RunIntegrationAccessRun {
  id: string;
  /** `null` once the run's user or end-user is deleted: it then reads no credential. */
  actor: Actor | null;
  apiKeyId: string | null;
  resolvedConnections: ResolvedConnectionMap | null;
}

/** The connection a source of `spec` acts on, as {@link ToolSource.connection} names it. */
export const connectionOf = (spec: IntegrationSpawnSpec): Pick<ToolSource, "connection"> =>
  spec.connection
    ? { connection: { label: spec.connection.label, accountId: spec.connection.accountId } }
    : {};

/** A run's gate on its `api_call`s in flight. */
export type RunCallGate = ReturnType<typeof runCallGate>;

/** How a run's in-process `api_call` is recorded in the connection-call journal. */
export const RUN_LOOP_AUTH_METHOD = "run_token";

const apiCallDescriptor = (spec: IntegrationSpawnSpec, cfg: ApiCallSpec): Tool => ({
  name: cfg.toolName,
  description:
    `Make an authenticated request through the "${spec.integrationId}" integration's ` +
    "credential-injecting proxy. Supply method, target URL, optional headers and body. The " +
    "target must match the integration auth's authorized_uris.",
  inputSchema: inlineApiCallRequestJsonSchema as Tool["inputSchema"],
});

type ApiCallArgs = z.infer<typeof inlineApiCallRequestSchema>;

export function apiToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: ApiCallRun;
  required: boolean;
  signal: AbortSignal;
  /** The run's ceiling on calls in flight, shared by every `api_call` source of the run. */
  inFlight: RunCallGate;
  /** The run's outbound proxy: every `api_call` leaves through it, as in the sidecar. */
  proxyUrl: string | null;
}): ToolSource & { exposure: SpecExposure } {
  const { spec, run } = input;
  const exposure = exposeSpecTools(
    spec,
    (spec.apiCalls ?? []).map((cfg) => upstreamTool(apiCallDescriptor(spec, cfg))),
    { trusted: true },
  );
  return {
    integrationId: spec.integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: exposure.definitions,
    ready: Promise.resolve(exposure.definitions),
    exposure,
    call: async (name, args, signal) => {
      if (!exposure.upstreamNames.has(name)) throw new Error(`Tool '${name}' is not served`);
      // The arguments the announced schema admits, and nothing else.
      const parsed = inlineApiCallRequestSchema.safeParse(args);
      if (!parsed.success) throw new Error(invalidApiCallArguments(parsed.error));
      const callSignal = AbortSignal.any([input.signal, ...(signal ? [signal] : [])]);
      // Past the run's ceiling the call waits its turn; the run's abort takes it out of the queue.
      const slot = await input.inFlight.acquire(callSignal);
      try {
        return await callApi(spec, run, parsed.data, input.proxyUrl, callSignal);
      } finally {
        slot.release();
      }
    },
  };
}

async function callApi(
  spec: IntegrationSpawnSpec,
  run: ApiCallRun,
  args: ApiCallArgs,
  proxyUrl: string | null,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const integrationId = spec.integrationId;
  const body = requestBody(args, getCredentialProxyLimits().max_request_bytes);
  await assertRunDeclaresIntegration(integrationId, run, run.id);
  const bound = requireRunBoundConnection(
    integrationId,
    run,
    run.id,
    spec.connection?.id,
    "connection",
  );
  // A run with no actor reads no credential, as the sidecar's credential route refuses it.
  const actor = requireRunActor(integrationId, run.actor);
  const method = args.method ?? "GET";
  const started = Date.now();
  const journal = (connectionId: string, outcome: string) =>
    void trackAudit(
      recordConnectionCalls([
        {
          orgId: run.orgId,
          spaceId: run.spaceId,
          connectionId,
          integrationId,
          actor,
          apiKeyId: run.apiKeyId,
          authMethod: RUN_LOOP_AUTH_METHOD,
          runId: run.id,
          chatSessionId: null,
          requestId: null,
          method,
          host: templateHost(args.target),
          outcome,
          durationMs: Date.now() - started,
          calledAt: new Date(started),
        },
      ]),
    );
  const headers = Object.fromEntries(
    Object.entries(args.headers ?? {}).filter(
      ([key]) => !isPlatformRequestHeader(key.toLowerCase()),
    ),
  );
  let result;
  try {
    result = await proxyCall({
      orgId: run.orgId,
      spaceId: run.spaceId,
      actor,
      connectionId: bound.connectionId,
      connectionNaming: "connection_id",
      integrationId,
      method,
      target: args.target,
      headers,
      body,
      substituteBody: args.substituteBody === true,
      maxResponseBytes: getCredentialProxyLimits().max_response_bytes,
      ...(proxyUrl ? { proxyUrl } : {}),
      signal,
      run: platformRunSelection({
        orgId: run.orgId,
        spaceId: run.spaceId,
        runId: run.id,
        integrationId,
      }),
    });
  } catch (err) {
    if (err instanceof ProxyCallError) {
      if (err.sent && err.connectionId) journal(err.connectionId, err.code);
      throw new Error(`${err.code}: ${err.message}`, { cause: err });
    }
    if (err instanceof ApiError) throw new Error(err.message, { cause: err });
    throw err;
  }
  const contentType = result.headers.get("content-type");
  const upstream: UpstreamMeta = {
    status: result.status,
    headers: Object.fromEntries(
      [...result.headers].filter(([key]) => UPSTREAM_HEADER_ALLOWLIST.has(key.toLowerCase())),
    ),
  };
  const declared = result.headers.get("content-length") ?? "";
  let content: CallToolResult["content"][number];
  try {
    // A large body holds a process-wide slot while it is buffered and turned into the result.
    content = await withBufferedBody(
      result.body,
      /^\d+$/.test(declared) ? Number(declared) : null,
      signal,
      (bytes) =>
        responseBlock(
          integrationId,
          bytes,
          contentType,
          result.truncated ? "\n[response truncated by the proxy's size limit]" : "",
        ),
    );
  } catch (err) {
    // The credential went out: the failure is the upstream's, journaled as the route does.
    const failed = bodyReadError(err, result.redactedHost, result.connectionId);
    journal(result.connectionId, failed.code);
    throw new Error(`${failed.code}: ${failed.message}`, { cause: err });
  }
  journal(result.connectionId, String(result.status));
  return { content: [content], _meta: { [UPSTREAM_META_KEY]: upstream } };
}

/**
 * The upstream body as the model may see it: text inline, a raster image as an image (the loop's
 * inline-image policy bounds it), any other binary as an embedded resource, which the run's result
 * finisher names by media type and size without showing its bytes.
 */
function responseBlock(
  integrationId: string,
  bytes: Uint8Array,
  contentType: string | null,
  truncated: string,
): CallToolResult["content"][number] {
  if (bytes.byteLength === 0 || isTextShapedContentType(contentType)) {
    return { type: "text", text: new TextDecoder().decode(bytes) + truncated };
  }
  const mimeType = contentType ?? "application/octet-stream";
  if (!truncated && isRasterImageMime(mimeType)) {
    return { type: "image", data: bytes.toBase64(), mimeType: normalizeMime(mimeType) };
  }
  return {
    type: "resource",
    resource: { uri: `api-call://${integrationId}/response`, mimeType, blob: bytes.toBase64() },
  };
}

/**
 * The request body the proxy sends: a string as is, `fromBytes` decoded as the sidecar decodes it
 * (strict RFC 4648 §4), within the credential proxy's request cap.
 */
function requestBody(args: ApiCallArgs, maxBytes: number): string | Uint8Array | null {
  const { body } = args;
  if (body === undefined || body === null) return null;
  let size: number;
  let value: string | Uint8Array;
  if (typeof body === "string") {
    value = body;
    size = new TextEncoder().encode(body).byteLength;
  } else {
    if (args.substituteBody) {
      throw new Error(
        "substituteBody requires a text body — pass body as a string, not { fromBytes }.",
      );
    }
    const decoded = decodeStrictBase64(body.fromBytes);
    if (decoded === "invalid") {
      throw new Error(
        "body.fromBytes is not standard base64 (RFC 4648 §4, alphabet `+/`, no whitespace).",
      );
    }
    value = decoded;
    size = decoded.byteLength;
  }
  if (size > maxBytes) {
    throw new Error(`Request body exceeds CREDENTIAL_PROXY_LIMITS.max_request_bytes (${maxBytes})`);
  }
  return value;
}
