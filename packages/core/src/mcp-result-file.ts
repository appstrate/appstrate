// SPDX-License-Identifier: Apache-2.0

/**
 * The file a remote MCP server's tool answers inside its JSON, as base64, where MCP has a form for a
 * file (an embedded `resource`). The integration says which field holds it, in its manifest:
 *
 *     "_meta": { "dev.appstrate/files": { "tools": { "download": {
 *       "result": { "data": "$.content", "mime_type": "$.mimeType", "name": "$.title" } } } } }
 *
 * {@link embedResultFile} gives the answer the MCP form, which every reader of a result already
 * takes: a run with a workspace gets the file, another its text or its type and size.
 */

import { evaluateJsonPath, parseJsonPath } from "@appstrate/afps-shared/jsonpath";
import { z } from "zod";
import { getErrorMessage } from "./errors.ts";
import {
  getDeclaredToolNames,
  getIntegrationSourceKind,
  type IntegrationManifest,
} from "./integration.ts";
import { assistantVisibleMcpResult, mirrorStructuredContent } from "./mcp-result.ts";
import { isTextShapedContentType } from "./mime.ts";
import { toWellFormedName } from "./naming.ts";
import { isPlainObject } from "./safe-json.ts";

/** Integration-level `_meta` key `{ tools: { <tool>: { result } } }`, read for a remote source. */
const FILES_META_KEY = "dev.appstrate/files";

/** A JSONPath, in the notation of `identity_claims`, whose segments `accepts` takes. */
const pathSchema = (accepts: (segments: (string | number)[]) => string | null) =>
  z.string().superRefine((path, ctx) => {
    let refusal: string | null;
    try {
      refusal = accepts(parseJsonPath(path));
    } catch (err) {
      refusal = getErrorMessage(err);
    }
    if (refusal !== null) ctx.addIssue({ code: "custom", message: refusal });
  });

const resultFileSchema = z.strictObject({
  data: pathSchema((segments) =>
    segments.length > 0 && segments.every((segment) => typeof segment === "string")
      ? null
      : "must name a member of the answer, such as $.content",
  ),
  mime_type: pathSchema(() => null).optional(),
  name: pathSchema(() => null).optional(),
});
const filesMetaSchema = z.strictObject({
  tools: z.record(z.string(), z.strictObject({ result: resultFileSchema })),
});

/** Where a tool's JSON answer holds a file: `data` its base64, `mime_type` and `name` its own. */
export type ResultFilePaths = z.infer<typeof resultFileSchema>;

function filesMeta(manifest: unknown): unknown {
  return isPlainObject(manifest) && isPlainObject(manifest._meta)
    ? manifest._meta[FILES_META_KEY]
    : undefined;
}

/**
 * The tools `manifest` says answer a file, by upstream name; `undefined` when it declares none, or
 * declares them wrong (a manifest published before a rule still runs).
 */
export function resultFileTools(manifest: unknown): Record<string, ResultFilePaths> | undefined {
  const declared = filesMetaSchema.safeParse(filesMeta(manifest)).data?.tools;
  return (
    declared &&
    Object.fromEntries(Object.entries(declared).map(([name, { result }]) => [name, result]))
  );
}

/**
 * WRITE-path rule of {@link FILES_META_KEY}: its schema and nothing else, on a remote source, for
 * tools the integration declares. A reader leaves the answer as it is otherwise, silently.
 */
export function findInvalidFilesMeta(
  manifest: unknown,
): { path: (string | number)[]; message: string }[] {
  const value = filesMeta(manifest);
  if (value === undefined) return [];
  const path = ["_meta", FILES_META_KEY];
  const parsed = filesMetaSchema.safeParse(value);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      path: [...path, ...issue.path.map(String)],
      message: issue.message,
    }));
  }
  const integration = manifest as IntegrationManifest;
  if (getIntegrationSourceKind(integration) !== "remote") {
    return [{ path, message: `_meta["${FILES_META_KEY}"] requires source.kind "remote"` }];
  }
  const declared = getDeclaredToolNames(integration);
  return Object.keys(parsed.data.tools)
    .filter((name) => declared.length > 0 && !declared.includes(name))
    .map((name) => ({
      path: [...path, "tools", name],
      message: `"${name}" is not a tool this integration exposes`,
    }));
}

/**
 * `result` with the file its JSON answer carries as an embedded `resource`, and the answer without
 * its base64. A failed result, an answer without the declared field and one whose field is not base64
 * stay as they are.
 */
export function embedResultFile<
  T extends {
    content: Array<{ type: string; annotations?: { audience?: readonly string[] } }>;
    structuredContent?: unknown;
    isError?: boolean;
  },
>(result: T, paths: ResultFilePaths): T {
  if (result.isError === true) return result;
  const visible = mirrorStructuredContent(assistantVisibleMcpResult(result));
  let resource: ReturnType<typeof fileResource> | undefined;
  /** `answer` without the file's base64; `undefined` when it carries none. */
  const withoutFile = (answer: unknown): unknown => {
    const data = evaluateJsonPath(answer, paths.data);
    const bytes = typeof data === "string" ? base64Bytes(data) : null;
    if (!bytes) return undefined;
    resource ??= fileResource(bytes, answer, paths);
    return withoutMember(answer, parseJsonPath(paths.data));
  };
  const content = visible.content.map((block) => {
    const text = "text" in block && block.type === "text" ? block.text : undefined;
    const rest = typeof text === "string" ? withoutFile(parsedJson(text)) : undefined;
    return rest === undefined ? block : { ...block, text: JSON.stringify(rest) };
  });
  const structured = withoutFile(visible.structuredContent);
  if (!resource) return result;
  // Every MCP content union holds the text and resource blocks.
  return {
    ...visible,
    content: [...content, { type: "resource", resource }],
    ...(structured === undefined ? {} : { structuredContent: structured }),
  } as T;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The bytes of a base64 text, in either alphabet; `null` for any other text. */
function base64Bytes(data: string): Buffer | null {
  const packed = data.replace(/[\r\n]/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(packed)) return null;
  if (packed.replace(/=+$/, "").length % 4 === 1) return null;
  return Buffer.from(packed, "base64");
}

/** `value` without the member at `path`, which it holds. */
function withoutMember(value: unknown, [name, ...rest]: readonly (string | number)[]): unknown {
  const object = value as Record<string, unknown>;
  if (rest.length > 0) return { ...object, [name!]: withoutMember(object[name!], rest) };
  const { [name!]: _file, ...others } = object;
  return others;
}

/** `bytes` as an embedded resource: a text one when their type is a text's and they are UTF-8. */
function fileResource(bytes: Buffer, answer: unknown, paths: ResultFilePaths) {
  const said = (path: string | undefined) => {
    const value = path === undefined ? undefined : evaluateJsonPath(answer, path);
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };
  const mimeType = said(paths.mime_type);
  const name = said(paths.name) ?? "file";
  const named = {
    uri: `tool-result:///${encodeURIComponent(toWellFormedName(name))}`,
    ...(mimeType === undefined ? {} : { mimeType }),
  };
  if (isTextShapedContentType(mimeType)) {
    try {
      // `ignoreBOM` keeps the BOM of a file that has one: the text encodes back to the same bytes.
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      return { ...named, text: decoder.decode(bytes) };
    } catch {
      // Not UTF-8, whatever its type says: kept as bytes.
    }
  }
  return { ...named, blob: bytes.toString("base64") };
}
