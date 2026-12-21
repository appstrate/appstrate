// SPDX-License-Identifier: Apache-2.0

/**
 * The `{ns}__api_call` tools of an integration, for a run the platform executes in-process: each
 * call is checked against the run's access rule (`run-integration-access.ts`), then sent through
 * the credential proxy's core (`proxyCall`, over `runApiCall`) on the run's bound connection, and
 * journaled as one connection call of the run.
 *
 * The run's calls keep one sticky-cookie jar per connection (`runCookieJar`): a cookie an upstream
 * sets on one call goes back on the next call of the same run through the same connection, never
 * through another connection, another run, or a REST caller's session.
 *
 * A run whose sandbox gives it a workspace also gets each auth's `{ns}__api_upload` when the auth
 * declares an upload protocol: the file is read from the workspace through its port and sent in
 * chunks, each one an `api_call` of this source. The credential stays here and the bytes never
 * pass through the model. A run without a workspace has no file to upload, and no `api_upload`.
 */

import type { CallToolResult, Tool } from "@appstrate/mcp-transport";
import type { z } from "zod";
import type { ApiCallSpec, IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { apiUploadToolNameFor, type ResolvedConnectionMap } from "@appstrate/core/integration";
import {
  apiMethodAllowed,
  apiUploadProtocolsAllowed,
  describeApiAccess,
  type ApiAccess,
} from "@appstrate/core/api-access";
import { isRasterImageMime, isTextShapedContentType, normalizeMime } from "@appstrate/core/mime";
import { isPlatformRequestHeader } from "@appstrate/connect/platform-request-headers";
import {
  decodeStrictBase64,
  inlineApiCallRequestSchema,
  serializeInlineMultipart,
  type CookieJar,
  invalidApiCallArguments,
  templateHost,
} from "@appstrate/afps-runtime/resolvers";
import { ResolverError } from "@appstrate/afps-runtime/errors";
import {
  apiUploadToolDescriptor,
  createApiUploadEngine,
  type ApiUploadEngine,
  type UploadProtocol,
} from "@appstrate/afps-runtime/resolvers/upload";
import {
  UPSTREAM_HEADER_ALLOWLIST,
  UPSTREAM_META_KEY,
  type UpstreamMeta,
} from "@appstrate/mcp-transport";
import {
  apiCallSurface,
  apiUploadCallThrough,
  portFileReader,
  shapeApiCallResponse,
  type ApiCallSurface,
  type RuntimeEventEmitter,
  type ToolSource,
  type WorkspacePort,
} from "@appstrate/runner-pi";
import { withBufferedBody, type runCallGate } from "@appstrate/runner-pi/large-result";
import type { Actor } from "../../../lib/actor.ts";
import { ApiError } from "../../../lib/errors.ts";
import { instanceUpstreamProxy } from "../../../lib/instance-egress.ts";
import { trackAudit } from "../../audit.ts";
import { recordConnectionCalls } from "../../credential-proxy/call-journal.ts";
import {
  bodyReadError,
  proxyCall,
  ProxyCallError,
  type CookieJarAdapter,
} from "../../credential-proxy/core.ts";
import { platformRunSelection } from "../../credential-proxy/integration-resolver.ts";
import { requireRunActor } from "../../integration-credentials-resolver.ts";
import { getCredentialProxyLimits } from "../../proxy-limits.ts";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
  type RunIntegrationAccessRun,
} from "../../run-integration-access.ts";
import { exposeSpecTools, upstreamTool } from "./exposure.ts";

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

const apiCallDescriptor = (
  spec: IntegrationSpawnSpec,
  cfg: ApiCallSpec,
  surface: ApiCallSurface,
): Tool => ({
  name: cfg.toolName,
  description:
    `Make an authenticated request through the "${spec.integrationId}" integration's ` +
    "credential-injecting proxy. Supply method, target URL, optional headers and body. The " +
    "target must match the integration auth's authorized_uris." +
    (cfg.apiAccess ? ` This agent's api_call ${describeApiAccess(cfg.apiAccess)}.` : ""),
  inputSchema: limitedInputSchema(surface.inputSchema, cfg.apiAccess),
});

/** The announced schema, its `method` enum narrowed to what the agent's limit allows. */
function limitedInputSchema(
  schema: ApiCallSurface["inputSchema"],
  access: ApiAccess | undefined,
): Tool["inputSchema"] {
  const announced = schema as Tool["inputSchema"];
  if (!access?.methods) return announced;
  const properties = announced.properties as Record<string, { enum: string[] }>;
  const allowed = properties.method!.enum.filter((method) => apiMethodAllowed(access, method));
  // An empty enum is no valid schema: an unreadable limit is said in the description only.
  if (allowed.length === 0) return announced;
  return {
    ...announced,
    properties: { ...properties, method: { ...properties.method, enum: allowed } },
  };
}

type ApiCallArgs = z.infer<typeof inlineApiCallRequestSchema>;

/** An auth's `api_upload`: its descriptor, and the protocols the auth declares. */
interface ApiUploadTool {
  descriptor: Tool;
  protocols: ReadonlySet<string>;
  /** The upstream name of the `api_call` its chunks go through. */
  apiCallToolName: string;
}

/**
 * The `api_upload` of `cfg` (`apiUploadToolDescriptor`), or `null`
 * when the auth declares no upload protocol the agent's limit can serve.
 */
function apiUploadTool(spec: IntegrationSpawnSpec, cfg: ApiCallSpec): ApiUploadTool | null {
  const protocols = apiUploadProtocolsAllowed(cfg.apiAccess, cfg.uploadProtocols ?? []);
  const descriptor = apiUploadToolDescriptor({
    apiCallToolName: cfg.toolName,
    integrationId: spec.integrationId,
    uploadProtocols: protocols,
  });
  if (!descriptor) return null;
  return {
    descriptor: descriptor as Tool,
    protocols: new Set(protocols),
    apiCallToolName: cfg.toolName,
  };
}

/**
 * The tools of `spec`'s `api_call` server: every one it lists (the
 * platform already kept only what the selection grants and the space does not block), its
 * `api_upload` hidden with its `api_call`.
 */
function apiToolsSpec(spec: IntegrationSpawnSpec): IntegrationSpawnSpec {
  const hidden = new Set(spec.hiddenTools ?? []);
  for (const cfg of spec.apiCalls ?? []) {
    if (hidden.has(cfg.toolName)) hidden.add(apiUploadToolNameFor(cfg.toolName));
  }
  const { toolAllowlist: _selection, ...rest } = spec;
  return { ...rest, ...(hidden.size > 0 ? { hiddenTools: [...hidden] } : {}) };
}

/** A run's sticky cookies: the proxy's jar store, and the release of every jar it holds. */
export interface RunCookieJar {
  store: CookieJarAdapter;
  clear(): void;
}

/**
 * The cookie jars of one run, one per connection, in this process's memory: a run's `api_call`s are
 * all served by the process hosting its loop. Nothing outlives the run: `clear` releases them when
 * its sources close, and a cookie's own expiry still applies inside the jar.
 */
export function runCookieJar(): RunCookieJar {
  const jars = new Map<string, CookieJar>();
  return {
    store: {
      get: async (_runId, connectionId) => {
        let jar = jars.get(connectionId);
        if (!jar) jars.set(connectionId, (jar = new Map()));
        return jar;
      },
      set: async (_runId, connectionId, jar) => {
        jars.set(connectionId, jar);
      },
    },
    clear: () => jars.clear(),
  };
}

export function apiToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: ApiCallRun;
  required: boolean;
  signal: AbortSignal;
  /** The run's sticky cookies, shared by every `api_call` source of the run. */
  cookies: RunCookieJar;
  /** The run's ceiling on calls in flight, shared by every `api_call` source of the run. */
  inFlight: RunCallGate;
  /**
   * The run's workspace in its sandbox: a `{ fromFile }` body is read from it and
   * `responseMode.toFile` writes to it. `null`: the inline arguments only.
   */
  workspace: WorkspacePort | null;
  /** Receives what the run's workspace writes emit. */
  emit: RuntimeEventEmitter;
}): ToolSource {
  const { spec, run, workspace } = input;
  const surface = apiCallSurface(workspace);
  /** Each `api_upload` by its upstream name, with a workspace only. */
  const uploads = new Map<string, ApiUploadTool>();
  if (surface.upload) {
    for (const cfg of spec.apiCalls ?? []) {
      const upload = apiUploadTool(spec, cfg);
      if (upload) uploads.set(upload.descriptor.name, upload);
    }
  }
  const exposure = exposeSpecTools(
    apiToolsSpec(spec),
    (spec.apiCalls ?? []).flatMap((cfg) => {
      const upload = uploads.get(apiUploadToolNameFor(cfg.toolName));
      return [
        upstreamTool(apiCallDescriptor(spec, cfg, surface)),
        ...(upload ? [upstreamTool(upload.descriptor)] : []),
      ];
    }),
    { trusted: true },
  );

  /** One `api_call`: its arguments planned against the workspace, then sent once. */
  const callApiTool = async (
    args: Record<string, unknown>,
    callSignal: AbortSignal,
  ): Promise<CallToolResult> => {
    // A file body is read from the workspace, and `responseMode` taken off for the result.
    const planned = await surface.plan(args, callSignal);
    if ("error" in planned) throw new Error(planned.error);
    // The arguments the announced schema admits, and nothing else.
    const parsed = inlineApiCallRequestSchema.safeParse(planned.args);
    if (!parsed.success) throw new Error(invalidApiCallArguments(parsed.error));
    // Past the run's ceiling the call waits its turn; the run's abort takes it out of the queue.
    const slot = await input.inFlight.acquire(callSignal);
    let result: CallToolResult;
    try {
      result = await callApi(spec, run, parsed.data, input.cookies, callSignal);
    } finally {
      slot.release();
    }
    if (!workspace || planned.responseToFile === undefined) return result;
    return shapeApiCallResponse(result, {
      workspace,
      toFile: planned.responseToFile,
      signal: callSignal,
      // Read only to spill a result kept aside, which a written response never is.
      toolCallId: "",
      runId: run.id,
      emit: input.emit,
      readResource: (uri) => Promise.reject(new Error(`${uri} is not kept by this call`)),
    });
  };

  // Each chunk of an upload is one `api_call` of this source, whichever auth's: the connection
  // the source acts on decides the credential.
  const uploadEngine: ApiUploadEngine | null =
    workspace && uploads.size > 0
      ? createApiUploadEngine({
          files: portFileReader(workspace),
          callApi: apiUploadCallThrough((_name, args, signal) => callApiTool(args, signal)),
        })
      : null;
  return {
    integrationId: spec.integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: exposure.definitions,
    ready: Promise.resolve(exposure.definitions),
    call: async (name, args, signal) => {
      const upstream = exposure.upstreamNames.get(name);
      if (upstream === undefined) throw new Error(`Tool '${name}' is not served`);
      const callSignal = AbortSignal.any([input.signal, ...(signal ? [signal] : [])]);
      const upload = uploads.get(upstream);
      if (upload && uploadEngine) {
        return runUpload(uploadEngine, name, upload, args, callSignal);
      }
      return callApiTool(args, callSignal);
    },
  };
}

/**
 * One `api_upload`, as the agent-side extension of a sandboxed run answers it: the engine's
 * result as JSON text, an error when it did not complete.
 */
async function runUpload(
  engine: ApiUploadEngine,
  exposedName: string,
  { protocols, apiCallToolName }: ApiUploadTool,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const refuse = (text: string): CallToolResult => ({
    content: [{ type: "text", text: `${exposedName}: ${text}` }],
    isError: true,
  });
  const { target, fromFile, uploadProtocol, metadata, sourceMimeType, partSizeBytes } = args;
  if (typeof target !== "string" || typeof fromFile !== "string" || !uploadProtocol) {
    return refuse("missing one of target/fromFile/uploadProtocol");
  }
  if (typeof uploadProtocol !== "string" || !protocols.has(uploadProtocol)) {
    return refuse(
      `protocol '${String(uploadProtocol)}' not declared by this integration. ` +
        `Allowed: ${[...protocols].join(", ")}`,
    );
  }
  const result = await engine.executeUpload(
    {
      apiCallToolName,
      target,
      fromFile,
      uploadProtocol: uploadProtocol as UploadProtocol,
      ...(metadata && typeof metadata === "object"
        ? { metadata: metadata as Record<string, unknown> }
        : {}),
      ...(typeof sourceMimeType === "string" ? { sourceMimeType } : {}),
      ...(typeof partSizeBytes === "number" ? { partSizeBytes } : {}),
    },
    { signal },
  );
  return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !result.ok };
}

async function callApi(
  spec: IntegrationSpawnSpec,
  run: ApiCallRun,
  args: ApiCallArgs,
  cookies: RunCookieJar,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const integrationId = spec.integrationId;
  const { value: body, contentType: bodyContentType } = await requestBody(
    args,
    getCredentialProxyLimits().max_request_bytes,
  );
  await assertRunDeclaresIntegration(integrationId, run, run.id);
  const bound = requireRunBoundConnection(
    integrationId,
    run,
    run.id,
    spec.connection?.id,
    "connection",
  );
  // A run with no actor reads no credential.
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
      ([key]) =>
        !isPlatformRequestHeader(key.toLowerCase()) &&
        // A serialized multipart body carries its own boundary.
        !(bodyContentType && key.toLowerCase() === "content-type"),
    ),
  );
  if (bodyContentType) headers["content-type"] = bodyContentType;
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
      // The instance's egress route, never the run's to choose.
      upstreamProxy: instanceUpstreamProxy(),
      // The run's own jar, keyed by its id: the proxy writes only with a positive TTL, which this
      // in-memory store does not apply (the run's lifetime bounds the jar).
      cookieJar: cookies.store,
      jarSessionId: run.id,
      cookieJarTtlSeconds: getCredentialProxyLimits().session_ttl_seconds,
      signal,
      run: platformRunSelection({
        orgId: run.orgId,
        spaceId: run.spaceId,
        runId: run.id,
        integrationId,
        // One limit per integration: every config of the spec carries the same.
        apiAccess: spec.apiCalls?.[0]?.apiAccess,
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
 * The request body the proxy sends: a string as is, `fromBytes` decoded as strict base64
 * (RFC 4648 §4), a multipart serialized with its `Content-Type`, within the credential proxy's
 * request cap.
 */
async function requestBody(
  args: ApiCallArgs,
  maxBytes: number,
): Promise<{ value: string | Uint8Array | null; contentType?: string }> {
  const { body } = args;
  if (body === undefined || body === null) return { value: null };
  if (typeof body === "object" && args.substituteBody) {
    throw new Error(
      "substituteBody requires a text body — pass body as a string, not { fromBytes } or { multipart }.",
    );
  }
  if (typeof body === "object" && "multipart" in body) {
    try {
      const { bytes, contentType } = await serializeInlineMultipart(body, maxBytes);
      return { value: bytes, contentType };
    } catch (err) {
      if (err instanceof ResolverError) throw new Error(err.message, { cause: err });
      throw err;
    }
  }
  let size: number;
  let value: string | Uint8Array;
  if (typeof body === "string") {
    value = body;
    size = new TextEncoder().encode(body).byteLength;
  } else {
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
  return { value };
}
