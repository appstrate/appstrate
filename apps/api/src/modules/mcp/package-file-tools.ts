// SPDX-License-Identifier: Apache-2.0

/** File-backed package validation/import and MCP runtime discovery tools. */

import type { AppstrateToolDefinition, CallToolResult, Tool } from "@appstrate/mcp-transport";
import { parseFileUri, fileUri } from "@appstrate/core/file-uri";
import { getErrorMessage } from "@appstrate/core/errors";
import { MCP_SERVER_RUNTIME_CAPABILITIES, MCP_SERVER_RUNTIMES } from "@appstrate/core/mcp-server";
import { AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import { PACKAGE_ZIP_MAX_COMPRESSED_BYTES } from "@appstrate/core/zip";
import type { Actor } from "@appstrate/connect";
import type { SpaceScope } from "../../lib/scope.ts";
import {
  resolveFileAcrossSpaces,
  streamFileContent,
  type FileAccess,
} from "../../services/files.ts";
import {
  bundleImportAuditRecords,
  handleImportBundle,
  preflightBundleImport,
} from "../../services/bundle-import.ts";
import type { ContextAuditInput } from "../../services/audit.ts";
import { asString, jsonResult, refusalResult, ToolRefusal } from "./tool-results.ts";
import { OPERATION_SPACES_META_KEY } from "@appstrate/core/mcp-spaces";
import { recordOperationSpaces, type OrgWideSpaces } from "./spaces.ts";
import type { McpSurface } from "./tools.ts";

interface PackageFileToolContext {
  permissions: ReadonlySet<string>;
  actor: Actor;
  scope: SpaceScope;
  /** How the archive's file id reaches the file's own space (`requestFileAccess`), read on use. */
  fileAccess: () => Promise<FileAccess>;
  /**
   * Package-level authorisation for the bundle about to be read. Required:
   * the preflight and the import both hand it every package they found,
   * and a context without it would import unauthorised ones.
   */
  authorizeBundle: NonNullable<Parameters<typeof preflightBundleImport>[2]>;
  /**
   * Who places a root re-imported from ANOTHER home space here, as
   * `POST /api/packages/import-bundle` decides; `null` → `root_active: false`.
   */
  placeRootAs: (
    packageId: string,
    record?: (ids: readonly string[]) => Promise<boolean>,
  ) => ReturnType<Parameters<typeof handleImportBundle>[4]>;
  /**
   * Records an event of this request in the space the tool acted in (`recordAuditFromContext`):
   * the principal, the client it came through and the request are the caller's, as on a REST route.
   */
  recordAudit: (event: ContextAuditInput, spaceId: string) => Promise<void>;
  orgSpaces?: OrgWideSpaces;
}

interface PackageFileBytes {
  bytes: Uint8Array;
  fileId: string;
  name: string;
  mime: string;
}

function packageSizeError(): ToolRefusal {
  return new ToolRefusal({
    code: "too_large",
    error: `File exceeds the package import limit of ${PACKAGE_ZIP_MAX_COMPRESSED_BYTES} bytes.`,
    arguments: ["file_uri"],
  });
}

/** Materialize a web stream without ever allocating beyond the package cap. */
async function readPackageStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > PACKAGE_ZIP_MAX_COMPRESSED_BYTES) {
        await reader.cancel().catch(() => {});
        throw packageSizeError();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Read downloadable file bytes through the canonical file ACL. */
async function readPackageFileBytes(
  ctx: PackageFileToolContext,
  uri: string,
): Promise<PackageFileBytes> {
  const fileId = parseFileUri(uri);
  if (!fileId) {
    throw new ToolRefusal({
      code: "invalid_argument",
      error: `Not a file URI: ${uri}`,
      arguments: ["file_uri"],
    });
  }
  // Validating or importing an archive reads its bytes: `files:read` in the file's space.
  const resolved = await resolveFileAcrossSpaces(
    ctx.scope.orgId,
    ctx.actor,
    fileId,
    await ctx.fileAccess(),
  );
  if (!resolved) {
    throw new ToolRefusal({
      code: "not_found",
      error: `File not found: ${uri}`,
      arguments: ["file_uri"],
    });
  }
  if (!resolved.capabilities.download) {
    throw new ToolRefusal({
      code: "not_granted",
      error: `File is not downloadable: ${uri}`,
      arguments: ["file_uri"],
    });
  }
  if (resolved.row.size > PACKAGE_ZIP_MAX_COMPRESSED_BYTES) throw packageSizeError();
  const stream = await streamFileContent(resolved.row.storageKey);
  if (!stream) {
    throw new ToolRefusal({
      code: "not_found",
      error: `File content is missing: ${uri}`,
      arguments: ["file_uri"],
    });
  }
  return {
    bytes: await readPackageStream(stream),
    fileId,
    name: resolved.row.name,
    mime: resolved.row.mime,
  };
}

function packageFileInputSchema(): Tool["inputSchema"] {
  return {
    type: "object",
    additionalProperties: false,
    required: ["file_uri"],
    properties: {
      file_uri: {
        type: "string",
        description: "Downloadable appfile:// URI containing .afps, .zip, or .afps-bundle bytes.",
      },
    },
  };
}

function buildValidatePackageFileTool(ctx: PackageFileToolContext): AppstrateToolDefinition {
  const descriptor: Tool = {
    name: "validate_package_file",
    description:
      "Validate a file-backed .afps/.zip/.afps-bundle using the exact import preflight. " +
      "Performs no mutation. Returns package identities, root, integrity and conflicts.",
    annotations: {
      title: "Validate package file",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: packageFileInputSchema(),
  };
  const handler = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const uri = asString(args.file_uri);
    if (!uri) {
      return refusalResult({
        code: "missing_argument",
        error: "file_uri is required.",
        arguments: ["file_uri"],
      });
    }
    try {
      const file = await readPackageFileBytes(ctx, uri);
      const { bundle, conflicts } = await preflightBundleImport(
        file.bytes,
        ctx.scope,
        ctx.authorizeBundle,
      );
      return jsonResult({
        valid: true,
        importable: conflicts.length === 0,
        file: {
          id: file.fileId,
          uri: fileUri(file.fileId),
          name: file.name,
          mime: file.mime,
          size: file.bytes.byteLength,
        },
        root: bundle.root,
        integrity: bundle.integrity,
        packages: [...bundle.packages].map(([identity, pkg]) => ({
          identity,
          type: pkg.manifest.type ?? null,
          integrity: pkg.integrity,
        })),
        conflicts: conflicts.map(({ identity, reason }) => ({ identity, reason })),
      });
    } catch (err) {
      if (err instanceof ToolRefusal) return refusalResult(err.refusal);
      return jsonResult({ valid: false, importable: false, error: getErrorMessage(err) }, true);
    }
  };
  return { descriptor, handler };
}

function buildImportPackageFileTool(ctx: PackageFileToolContext): AppstrateToolDefinition {
  const descriptor: Tool = {
    name: "import_package_file",
    description:
      "Import a package or bundle directly from an appfile:// URI, and activate its root in " +
      "the current space. Bytes stay server-side and pass through the exact same preflight, " +
      "conflict, version and placement contracts as multipart bundle import. Call " +
      "validate_package_file first and continue only when it returns valid:true and " +
      "importable:true.",
    annotations: {
      title: "Import package file",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: packageFileInputSchema(),
  };
  const handler = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const uri = asString(args.file_uri);
    if (!uri) {
      return refusalResult({
        code: "missing_argument",
        error: "file_uri is required.",
        arguments: ["file_uri"],
      });
    }
    const operation = recordOperationSpaces(ctx.orgSpaces, [ctx.scope.spaceId]);
    try {
      const file = await readPackageFileBytes(ctx, uri);
      const result = await handleImportBundle(
        file.bytes,
        ctx.scope,
        ctx.actor.id,
        ctx.authorizeBundle,
        (packageId) => ctx.placeRootAs(packageId, operation.record),
      );
      for (const audit of bundleImportAuditRecords(result, {
        via: "import:file",
        fileId: file.fileId,
      })) {
        await ctx.recordAudit(
          {
            action: "package.version_created",
            resourceType: "package",
            resourceId: audit.resourceId,
            after: audit.after,
          },
          ctx.scope.spaceId,
        );
      }
      const response = jsonResult({ ...result, file_uri: fileUri(file.fileId) });
      if (operation.record) response._meta = { [OPERATION_SPACES_META_KEY]: [...operation.ids] };
      return response;
    } catch (err) {
      if (err instanceof ToolRefusal) return refusalResult(err.refusal);
      return jsonResult({ error: getErrorMessage(err) }, true);
    }
  };
  return { descriptor, handler };
}

function runtimeManifestTemplate(runtime: (typeof MCP_SERVER_RUNTIMES)[number]) {
  const capability = MCP_SERVER_RUNTIME_CAPABILITIES[runtime];
  const entryPoint = "<archive-relative-entry-point>";
  const command = capability.manifestCommand ?? entryPoint;
  const args = capability.manifestCommand
    ? [...capability.manifestArgsBeforeEntryPoint, entryPoint]
    : [];
  return {
    schema_version: AFPS_SCHEMA_VERSION,
    type: "integration",
    name: "@<organization-scope>/<package-name>",
    version: "1.0.0",
    display_name: "<human-readable-name>",
    source: {
      kind: "local",
      server: {
        type: capability.manifestServerType,
        entry_point: entryPoint,
        mcp_config: { command, args },
      },
    },
    ...("runtimeOverride" in capability && capability.runtimeOverride
      ? { _meta: { "dev.appstrate/mcp-server": { runtime: capability.runtimeOverride } } }
      : {}),
  };
}

function buildRuntimeCapabilitiesTool(): AppstrateToolDefinition {
  const descriptor: Tool = {
    name: "get_runtime_capabilities",
    description:
      "Return the executable MCP-server runtimes this Appstrate build supports and an exact " +
      "minimal local-integration manifest template for each. Call this before authoring a " +
      "local MCP integration.",
    annotations: {
      title: "Get MCP runtime capabilities",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  };
  const handler = async (): Promise<CallToolResult> =>
    jsonResult({
      archive_required: true,
      package_archive_max_bytes: PACKAGE_ZIP_MAX_COMPRESSED_BYTES,
      schema_version: AFPS_SCHEMA_VERSION,
      entry_point_must_exist: true,
      required_archive_files: ["manifest.json", "<source.server.entry_point>"],
      runtimes: MCP_SERVER_RUNTIMES.map((runtime) => ({
        runtime,
        server_type: MCP_SERVER_RUNTIME_CAPABILITIES[runtime].manifestServerType,
        entry_point: MCP_SERVER_RUNTIME_CAPABILITIES[runtime].entryPoint,
        manifest_template: runtimeManifestTemplate(runtime),
      })),
    });
  return { descriptor, handler };
}

/**
 * Each tool on its `McpSurface` act. `importsPackages` is the only check on `mcp:invoke` and on
 * the actor being a user; the import service re-checks each package's `write`. Authoring starts
 * from `get_runtime_capabilities`, inside an inline run (`composes`).
 */
export function buildPackageFileTools(
  ctx: PackageFileToolContext,
  surface: Pick<McpSurface, "validatesPackages" | "importsPackages" | "composes">,
): AppstrateToolDefinition[] {
  return [
    ...(surface.validatesPackages ? [buildValidatePackageFileTool(ctx)] : []),
    ...(surface.importsPackages ? [buildImportPackageFileTool(ctx)] : []),
    ...(surface.composes ? [buildRuntimeCapabilitiesTool()] : []),
  ];
}
