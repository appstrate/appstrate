// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP Skills extension (SEP-2640) of the spaces a connection reaches (the
 * space it entered, or every space of an org-wide connection): `skills/list`,
 * `skills/get` and `resources/read` on `skill://`, over the skills
 * `services/served-skills.ts` serves — the function the package routes of
 * `appstrate code sync` serve too, so both surfaces serve the same entries and
 * the same bytes.
 *
 * `skills/list` holds the published entries; with the request `_meta`
 * `dev.appstrate/definition: "draft"`, it holds the drafts instead, at their
 * `@draft` URIs: the list `GET /api/packages/skills/served?definition=draft`
 * serves. The `search` tool takes the same `_meta` (`discovery.ts`). A changed
 * injected draft is refused with its own error, never as a not-found.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  type AppstrateSkillProvider,
  type ReadResourceResult,
} from "@appstrate/mcp-transport";
import { SKILL_DEFINITION_META_KEY } from "@appstrate/core/skill-uri";
import { parseSkillUri } from "@appstrate/core/skill-address";
import type { SkillDefinitionSelector } from "../../services/skill-read.ts";
import {
  buildServedSkills,
  isInjectedDraftChanged,
  type ServedSkills,
  type ServedSkillsContext,
} from "../../services/served-skills.ts";

/** The definition a request names in its `_meta`: `published` when absent, `null` for any other value. */
export function requestedDefinition(
  meta: Record<string, unknown> | undefined,
): SkillDefinitionSelector | null {
  const definition = meta?.[SKILL_DEFINITION_META_KEY] ?? "published";
  return definition === "published" || definition === "draft" ? definition : null;
}

export const INVALID_DEFINITION = `\`${SKILL_DEFINITION_META_KEY}\` must be "published" or "draft"`;

/**
 * Why no read answers at `uri`, and what to do next where the `skill` kind is declared
 * (`searchable`): models rebuild these URIs, sometimes wrong.
 */
export function noSkillAt(uri: string, searchable: boolean): string {
  const next = searchable
    ? ' Take a skill\'s URI from `search` with `kinds: ["skill"]`, and those of its files from `describe` of that URI.'
    : "";
  return parseSkillUri(uri)
    ? `No skill file readable at ${uri}.${next}`
    : `Not a skill URI: ${uri}. The form is \`skill://<space id>/<scope>/<package>/<name>/SKILL.md\`, the scope without its \`@\`, a draft's package as \`<package>@draft\`.${next}`;
}

export interface SkillServer extends ServedSkills {
  provider: AppstrateSkillProvider;
  /** `resources/read` of a `skill://` URI. */
  read: (uri: string) => Promise<ReadResourceResult>;
}

/** Bytes the round trip through a JSON string keeps exactly: UTF-8 without a BOM to strip. */
function exactText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The read `read`, with a changed injected draft as an MCP `InvalidRequest` naming its code. */
async function explained<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (isInjectedDraftChanged(err)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, err.message, { code: err.code });
    }
    throw err;
  }
}

export function buildSkillServer(ctx: ServedSkillsContext, searchable: boolean): SkillServer {
  const served = buildServedSkills(ctx);

  const provider: AppstrateSkillProvider = {
    list: async (extra) => {
      const definition = requestedDefinition(extra._meta);
      if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, INVALID_DEFINITION);
      return served.list(definition);
    },
    get: async (uri) => {
      const found = await explained(() => served.entry(uri));
      if (!found) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, noSkillAt(uri, searchable), {
          uri,
        });
      }
      return found;
    },
  };

  const read = async (uri: string): Promise<ReadResourceResult> => {
    const bytes = await explained(() => served.file(uri));
    if (!bytes) {
      throw new ResourceNotFoundError(uri, noSkillAt(uri, searchable));
    }
    const text = exactText(bytes);
    const mimeType = uri.endsWith(".md") ? "text/markdown" : "text/plain";
    return {
      contents: [
        text !== null
          ? { uri, mimeType, text }
          : {
              uri,
              mimeType: "application/octet-stream",
              blob: Buffer.from(bytes).toString("base64"),
            },
      ],
    };
  };

  return { ...served, provider, read };
}
