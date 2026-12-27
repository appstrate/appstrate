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
  apiUploadProtocolsAllowed,
  describeApiAccess,
  narrowApiCallSchema,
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
  RESOURCE_BLOB_MAX_BYTES,
  stoppedOutcome,
  UPSTREAM_HEADER_ALLOWLIST,
  UPSTREAM_META_KEY,
  type UpstreamMeta,
} from "@appstrate/mcp-transport";
import {
  apiCallSurface,
  apiUploadCallThrough,
  portFileReader,
  saveApiCallResponse,
  type ApiCallSurface,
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
import { READ_AS_FILE_DESCRIPTION, responseFile } from "../../response-file.ts";
import { exposeSpecTools, upstreamTool } from "./exposure.ts";

/** The run an `api_call` acts for, as its access rule and journal read it. */
export interface ApiCallRun extends RunIntegrationAccessRun {
  id: string;
  /** `null` once the run's user or end-user is deleted: it then reads no credential. */
  actor: Actor | null;
  apiKeyId: string | null;
  resolvedConnections: ResolvedConnectionMap | null;
  /** The conversation the run answers a message of, which the journal of its calls names. */
  messageSessionId: string | null;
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
  readsFiles: boolean,
): Tool => ({
  name: cfg.toolName,
  description:
    `Make an authenticated request through the "${spec.integrationId}" integration's ` +
    "credential-injecting proxy. Supply method, target URL, optional headers and body. The " +
    "target must match the integration auth's authorized_uris." +
    (cfg.apiAccess ? ` This agent's api_call ${describeApiAccess(cfg.apiAccess)}.` : ""),
  inputSchema: narrowApiCallSchema(
    readsFiles
      ? readingFiles(surface.inputSchema as Tool["inputSchema"])
      : (surface.inputSchema as Tool["inputSchema"]),
    cfg.apiAccess,
  ),
});

/** `schema` with `read_as_file`, for a model that is handed the file. */
const readingFiles = (schema: Tool["inputSchema"]): Tool["inputSchema"] => ({
  ...schema,
  properties: {
    ...schema.properties,
    read_as_file: { type: "boolean", description: READ_AS_FILE_DESCRIPTION },
  },
});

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
 * `spec` as its `api_call` tools are exposed: the launch kept only those the run is granted, and
 * what the spec withholds is its server's.
 */
function apiToolsSpec(spec: IntegrationSpawnSpec): IntegrationSpawnSpec {
  const { toolAllowlist: _selection, hiddenTools: _hidden, blockedTools: _blocked, ...rest } = spec;
  return rest;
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
  /** `read_as_file` is taken: the run's model is handed the files its results embed. */
  readsFiles: boolean;
}): ToolSource {
  const { spec, run, workspace, readsFiles } = input;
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
        upstreamTool(apiCallDescriptor(spec, cfg, surface, readsFiles)),
        ...(upload ? [upstreamTool(upload.descriptor)] : []),
      ];
    }),
    { from: "platform" },
  );

  /** One `api_call`: its arguments planned against the workspace, then sent once. */
  const callApiTool = async (
    { read_as_file: asked, ...sent }: Record<string, unknown>,
    callSignal: AbortSignal,
    toolCallId: string | undefined,
  ): Promise<CallToolResult> => {
    const args = readsFiles || asked === undefined ? sent : { ...sent, read_as_file: asked };
    const asFile = readsFiles && asked === true;
    // A file body is read from the workspace, and `responseMode` taken off for the result.
    const planned = await surface.plan(args, callSignal);
    if ("error" in planned) throw new Error(planned.error);
    // The arguments the announced schema admits, and nothing else.
    const parsed = inlineApiCallRequestSchema.safeParse(planned.args);
    if (!parsed.success) throw new Error(invalidApiCallArguments(parsed.error));
    if (asFile && (parsed.data.method ?? "GET") !== "GET") {
      throw new Error("read_as_file requires a GET.");
    }
    // Past the run's ceiling the call waits its turn; the run's abort takes it out of the queue.
    const slot = await input.inFlight.acquire(callSignal);
    const toFile = planned.responseToFile;
    try {
      return await callApi(
        spec,
        run,
        parsed.data,
        input.cookies,
        callSignal,
        toolCallId,
        asFile
          ? fileResponse
          : workspace && toFile !== undefined
            ? (bytes, upstream) =>
                saveApiCallResponse(bytes, upstream, { workspace, toFile, signal: callSignal })
            : (bytes, upstream) => inlineResponse(spec.integrationId, bytes, upstream),
        // One file is read whole up to what a resource carries.
        asFile ? RESOURCE_BLOB_MAX_BYTES : Infinity,
      );
    } finally {
      slot.release();
    }
  };

  return {
    integrationId: spec.integrationId,
    required: input.required,
    servesApiCalls: true,
    ...connectionOf(spec),
    announced: exposure.definitions,
    ready: Promise.resolve(exposure.definitions),
    call: async (name, args, signal, toolCallId) => {
      const upstream = exposure.upstreamNames.get(name);
      if (upstream === undefined) throw new Error(`Tool '${name}' is not served`);
      const callSignal = AbortSignal.any([input.signal, ...(signal ? [signal] : [])]);
      const upload = uploads.get(upstream);
      if (upload && workspace) {
        // Each chunk of an upload is one `api_call` of this source, whichever auth's: the connection
        // the source acts on decides the credential.
        const engine = createApiUploadEngine({
          files: portFileReader(workspace),
          callApi: apiUploadCallThrough((_name, chunk, chunkSignal) =>
            callApiTool(chunk, chunkSignal, toolCallId),
          ),
        });
        return runUpload(engine, name, upload, args, callSignal);
      }
      return callApiTool(args, callSignal, toolCallId);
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

/** Turns an upstream body into the call's result, while its bytes are held. */
type DeliverResponse = (
  bytes: Uint8Array,
  upstream: UpstreamMeta,
) => CallToolResult | Promise<CallToolResult>;

async function callApi(
  spec: IntegrationSpawnSpec,
  run: ApiCallRun,
  args: ApiCallArgs,
  cookies: RunCookieJar,
  signal: AbortSignal,
  toolCallId: string | undefined,
  deliver: DeliverResponse,
  maxBytes: number,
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
  const maxResponseBytes = Math.min(maxBytes, getCredentialProxyLimits().max_response_bytes);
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
          toolCallId,
          chatSessionId: run.messageSessionId,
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
      maxResponseBytes,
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
      if (err.sent && err.connectionId)
        journal(err.connectionId, stoppedOutcome(signal) ?? err.code);
      throw new Error(`${err.code}: ${err.message}`, { cause: err });
    }
    if (err instanceof ApiError) throw new Error(err.message, { cause: err });
    throw err;
  }
  const upstream: UpstreamMeta = {
    status: result.receivedStatus,
    headers: Object.fromEntries(
      [...result.headers].filter(([key]) => UPSTREAM_HEADER_ALLOWLIST.has(key.toLowerCase())),
    ),
  };
  const declared = result.headers.get("content-length") ?? "";
  let received = false;
  try {
    // A large body holds a process-wide slot while it is buffered and turned into the result.
    return await withBufferedBody(
      result.body,
      /^\d+$/.test(declared) ? Number(declared) : null,
      signal,
      (bytes) => {
        received = true;
        journal(result.connectionId, String(upstream.status));
        // `truncated` is known only once the body is read. A cut text stays useful; a cut binary
        // would only be a corrupt file.
        if (result.truncated && !isTextShapedContentType(result.headers.get("content-type"))) {
          throw new Error(
            `upstream_response_too_large: the request was sent and answered HTTP ${upstream.status}, ` +
              `but its binary body is over the ${maxResponseBytes}-byte limit and was not kept. ` +
              "Ask for a smaller part of it.",
          );
        }
        return deliver(bytes, { ...upstream, ...(result.truncated ? { truncated: true } : {}) });
      },
    );
  } catch (err) {
    // The upstream answered: a body over the limit or a failed workspace write names its own reason.
    if (received) throw err;
    // The credential went out: the failure is the upstream's, unless the call was stopped.
    const failed = bodyReadError(err, result.redactedHost, result.connectionId);
    journal(result.connectionId, stoppedOutcome(signal) ?? failed.code);
    throw new Error(`${failed.code}: ${failed.message}`, { cause: err });
  }
}

/** The body as a file the model is handed, or why it is none: an error's body is not shown. */
function fileResponse(bytes: Uint8Array, upstream: UpstreamMeta): CallToolResult {
  const contentType = upstream.headers["content-type"] ?? "";
  const read = responseFile({
    status: upstream.status,
    contentType,
    bytes,
    truncated: upstream.truncated === true,
  });
  const told = { mime_type: normalizeMime(contentType), bytes: bytes.byteLength };
  const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
  return {
    ...("error" in read
      ? { content: [text({ ...told, error: { code: read.error } })], isError: true }
      : { content: [text(told), read.file] }),
    _meta: { [UPSTREAM_META_KEY]: upstream },
  };
}

/** The body for the model, its status on `_meta` for the run's result finisher. */
function inlineResponse(
  integrationId: string,
  bytes: Uint8Array,
  upstream: UpstreamMeta,
): CallToolResult {
  return {
    content: [responseBlock(integrationId, bytes, upstream)],
    _meta: { [UPSTREAM_META_KEY]: upstream },
  };
}

/**
 * The upstream body as the model may see it: text inline, a raster image as an image (the loop's
 * inline-image policy bounds it), any other binary as an embedded resource, which the run's result
 * finisher names by media type and size without showing its bytes.
 */
function responseBlock(
  integrationId: string,
  bytes: Uint8Array,
  { headers }: UpstreamMeta,
): CallToolResult["content"][number] {
  const contentType = headers["content-type"] ?? null;
  if (bytes.byteLength === 0 || isTextShapedContentType(contentType)) {
    return { type: "text", text: new TextDecoder().decode(bytes) };
  }
  const mimeType = contentType ?? "application/octet-stream";
  if (isRasterImageMime(mimeType)) {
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
