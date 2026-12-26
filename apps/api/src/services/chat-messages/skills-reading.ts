// SPDX-License-Identifier: Apache-2.0

/**
 * The skills of a message, read over the platform's MCP server as any client reads them: the
 * catalogue the model picks from, and those shown whole (the assistant's own, the conversation's
 * pins, the ones a message names).
 */

import {
  isModelInvocable,
  SKILL_DEFINITION_META_KEY,
  SKILL_LOCK_VERSION_META_KEY,
  skillFileDigest,
} from "@appstrate/core/skill-uri";
import {
  parseSkillUri,
  parseSkillUriPackage,
  SKILL_URI_PREFIX,
} from "@appstrate/core/skill-address";
import { flattenName } from "@appstrate/core/mcp-spaces";
import type { AppstrateMcpClient, ListedSkillEntry } from "@appstrate/mcp-transport";
import type { SkillContent } from "@appstrate/shared-types/chat/skills";
import { logger } from "../../lib/logger.ts";
import { withCallerClient } from "./platform-connection.ts";
import type { ContextSpace } from "./space-acts.ts";
import {
  readSpaceDetails,
  type DetailSpace,
  type SpaceDetail,
  type SpaceDetailsClient,
} from "./space-details.ts";

// How to load a listed skill, told once, ahead of the listing it applies to. A skill is listed only
// when the turn `readsSkills`, which implies the transport, so `read_resource` and `read` are
// both declared.
const SKILLS_LISTED_LEAD =
  "Each skill is listed once, by the path of its `SKILL.md`, under a space it is active in, whose URI prefix stands beside the space's name. Load one when it applies by reading `<prefix><path>`, the path copied whole (a skill's name often stands in it twice), with `read_resource` or `read`. Its package id is `@` and the first two segments of its path, without `@draft`: `acme/pdf@draft/pdf/SKILL.md` is `@acme/pdf`. A load serves the rest of the conversation; only the user pins a skill, in the skills panel of the composer, to have it shown on every message.";
const SKILLS_SHORTENED_NOTE =
  'Descriptions are shortened for room: `search` with `kinds: ["skill"]` gives them whole.';
const SKILLS_UNDESCRIBED_NOTE =
  'Descriptions are left out for room: `search` with `kinds: ["skill"]` gives them whole.';
/** A skill of the catalogue: an entry of `skills/list`, loaded by its `uri`. */
export interface CatalogueSkill {
  packageId: string;
  name: string;
  description: string;
  /** The published version; `null` for a draft. */
  version: string | null;
  uri: string;
  /** The listed UTF-8 size of its `SKILL.md`; `null` when the entry lists no files. */
  bytes: number | null;
  /** Listed to the model (`isModelInvocable`); the user picks any skill. */
  modelInvocable: boolean;
}

const SKILLS_LISTING_MAX_CHARS = 40_000;

/** What the listed skills may take, in characters: 2 % of the window at 4 characters per token. */
export function skillsListingBudget(contextWindow: number): number {
  return Math.min(Math.floor((contextWindow * 4 * 2) / 100), SKILLS_LISTING_MAX_CHARS);
}

/** Cut shorter than this, a description no longer helps choosing: none is shown instead. */
const MIN_SKILL_DESCRIPTION_CHARS = 40;

/** `text` in at most `max` characters, never ending on half a surrogate pair. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * The listed skills, grouped by the space their URI names, each line holding what is left of the
 * URI. Every skill is always named, whatever the budget: only descriptions give way, all cut to
 * the same length, the longest that fits, or left out below {@link MIN_SKILL_DESCRIPTION_CHARS}.
 */
export function listedSkillLines(
  listed: readonly CatalogueSkill[],
  spaces: readonly ContextSpace[],
  budget: number,
): string[] {
  const spaceNames = new Map(spaces.map((space) => [space.id, space.name]));
  const skills = listed.flatMap((skill) => {
    // Not canonical: no read answers at it.
    const address = parseSkillUri(skill.uri);
    if (!address) return [];
    const prefix = `${SKILL_URI_PREFIX}${address.spaceId}/`;
    return [
      {
        heading: `### ${JSON.stringify(flattenName(spaceNames.get(address.spaceId) ?? address.spaceId))} — \`${prefix}\``,
        line:
          `- \`${skill.uri.slice(prefix.length)}\`` + (skill.version ? ` (v${skill.version})` : ""),
        // Member-written: one quoted, flattened string.
        description: flattenName(skill.description, Infinity),
      },
    ];
  });
  const groups = [...Map.groupBy(skills, (skill) => skill.heading)];
  /** The section with descriptions of at most `max` characters (0: none), under `note`. */
  const render = (max: number, note?: string) => [
    SKILLS_LISTED_LEAD,
    ...(note ? [note] : []),
    ...groups.flatMap(([heading, group]) => [
      heading,
      ...group.map(({ line, description }) =>
        max > 0 && description ? `${line} — ${JSON.stringify(cutText(description, max))}` : line,
      ),
    ]),
  ];
  const fits = (lines: string[]) => lines.join("\n").length <= budget;
  const whole = render(Infinity);
  if (fits(whole)) return whole;
  const cut = (max: number) => render(max, SKILLS_SHORTENED_NOTE);
  if (!fits(cut(MIN_SKILL_DESCRIPTION_CHARS))) return render(0, SKILLS_UNDESCRIBED_NOTE);
  let low = MIN_SKILL_DESCRIPTION_CHARS;
  let high = Math.max(...skills.map((skill) => skill.description.length));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

/** The whole `SKILL.md`, front matter included. Member-written: it neither closes nor opens a tag. */
export function skillBlock(
  skill: Omit<SkillContent, "served"> & { served: Pick<SkillContent["served"], "definition"> },
): string {
  // A draft has no version: name the definition instead.
  const served =
    skill.served.definition === "draft"
      ? ' definition="draft"'
      : skill.version
        ? ` version="${skill.version}"`
        : "";
  return `<skill id="${skill.packageId}" uri="${skill.uri}"${served}>\n${skill.content.trim().replace(/<(?=\/?skill\b)/gi, "&lt;")}\n</skill>`;
}

/**
 * What the chat reads a turn's skills through: a platform MCP connection
 * with the caller's own permissions and no injected-skills claim, closed once
 * they are read.
 */
type ChatSkillsClient = Pick<AppstrateMcpClient, "listSkills" | "readResource" | "close">;

/** The caller's connection the preamble reads through: the turn's skills and its spaces' details. */
type ChatCallerClient = ChatSkillsClient & SpaceDetailsClient;

/**
 * The entries of a `skills/list` by package. The server lists one per package, the copy of the
 * first space that serves it, among the spaces the turn's bearer reaches.
 */
function entriesByPackage(entries: readonly ListedSkillEntry[]): Map<string, ListedSkillEntry> {
  const byPackage = new Map<string, ListedSkillEntry>();
  for (const entry of entries) {
    const pkg = parseSkillUriPackage(entry.uri);
    if (pkg) byPackage.set(pkg.packageId, entry);
  }
  return byPackage;
}

/** The injected skills' contents and the catalogue of a turn. */
interface ChatSkillsRead {
  unavailable?: ("published_skills" | "draft_skills")[];
  contents: Map<string, SkillContent | null>;
  catalogue: CatalogueSkill[];
}

/**
 * The turn's skills over the MCP Skills extension (SEP-2640), with the caller's own permissions:
 * one definition per skill (see `turnUsesDrafts`) for the catalogue and the injection. A
 * skill to read that no listing holds is left out (unavailable), one whose read failed or answered
 * malformed is kept as `null` (unreadable). Beside them, what `details` hold (`readSpaceDetails`).
 * ONE connection for both, opened only when there is something to read.
 */
export async function readPreamble(
  openCaller: (signal: AbortSignal) => Promise<ChatCallerClient>,
  opts: SkillsReadOptions,
  details: readonly DetailSpace[],
): Promise<ChatSkillsRead & { details: SpaceDetail[] }> {
  const readsSkills = opts.catalogue || opts.read.length > 0;
  const noSkills: ChatSkillsRead = { contents: new Map(), catalogue: [] };
  if (!readsSkills && details.length === 0) return { ...noSkills, details: [] };
  return withCallerClient(
    openCaller,
    async (client, signal) => {
      const [skills, read] = await Promise.all([
        readsSkills ? readSkillsOver(client, signal, opts) : noSkills,
        readSpaceDetails(client, signal, details),
      ]);
      return { ...skills, details: read };
    },
    (err) => {
      logger.warn("caller connection unavailable — the turn's skills and space details left out", {
        err: String(err),
      });
      return {
        contents: new Map(opts.read.map((id) => [id, null])),
        catalogue: [],
        details: [],
      };
    },
  );
}

interface SkillsReadOptions {
  catalogue: boolean;
  /** See `turnUsesDrafts`. */
  drafts: boolean;
  /** The skills whose `SKILL.md` the turn may inject: its pins, then the ones its history cites. */
  read: readonly string[];
}

/** The skills half of {@link readPreamble}, over a connection the caller owns and closes. */
export async function readSkillsOver(
  client: ChatSkillsClient,
  signal: AbortSignal,
  opts: SkillsReadOptions,
): Promise<ChatSkillsRead> {
  const failed = { published: false, draft: false };
  const list = (meta?: Record<string, unknown>) =>
    client.listSkills(meta ? { meta, signal } : { signal }).then(
      ({ skills }) => entriesByPackage(skills),
      (err: unknown) => {
        logger.warn("skills/list failed — its skills left out of the turn", {
          definition: meta ? "draft" : "published",
          err: String(err),
        });
        failed[meta ? "draft" : "published"] = true;
        return new Map<string, ListedSkillEntry>();
      },
    );
  // Drafts are never asked for unused: a failing draft list would make missing skills unreadable.
  const [published, usedDrafts] = await Promise.all([
    list(),
    opts.drafts
      ? list({ [SKILL_DEFINITION_META_KEY]: "draft" })
      : new Map<string, ListedSkillEntry>(),
  ]);
  // The one definition the turn lists and injects for each skill.
  const injectedFrom = new Map([...published, ...usedDrafts]);
  const read: ChatSkillsRead = {
    contents: new Map(),
    catalogue: [],
  };
  if (opts.catalogue) {
    // A draft stands for its package's published version: one line per skill.
    read.catalogue = [...injectedFrom.keys()].sort().map((packageId) => {
      const entry = injectedFrom.get(packageId)!;
      const served = servedAs(entry, usedDrafts.has(packageId));
      return {
        packageId,
        name: entry.frontmatter.name,
        description: entry.frontmatter.description,
        version: served?.definition === "published" ? served.version : null,
        uri: entry.uri,
        bytes:
          entry.resources === "dynamic"
            ? null
            : (entry.resources.find((resource) => resource.uri === entry.uri)?.size ?? null),
        modelInvocable: isModelInvocable(entry.frontmatter),
      };
    });
  }
  await Promise.all(
    opts.read.map(async (id) => {
      // Without the draft listing a skill's draft is unknown: never its published version instead.
      if (failed.draft) {
        read.contents.set(id, null);
        return;
      }
      const entry = injectedFrom.get(id);
      if (!entry) {
        // Missing from a listing that failed is not known to be unavailable.
        if (failed.published) read.contents.set(id, null);
        return;
      }
      const content = await client.readResource({ uri: entry.uri }, { signal }).then(
        ({ contents }) => contents.find((item) => item.uri === entry.uri),
        (err: unknown) => {
          logger.warn("resources/read of an injected skill failed — left out", {
            uri: entry.uri,
            err: String(err),
          });
          return undefined;
        },
      );
      if (!content) {
        read.contents.set(id, null);
        return;
      }
      const served = servedAs(entry, usedDrafts.has(id));
      // A blob, or text that is not the listed `SKILL.md` (a draft saved between the list and the
      // read), is not the definition the claim pins.
      read.contents.set(
        id,
        served &&
          "text" in content &&
          typeof content.text === "string" &&
          isListedSkillMd(entry, content.text)
          ? {
              packageId: id,
              version: served.definition === "published" ? served.version : null,
              uri: entry.uri,
              content: content.text,
              served,
            }
          : null,
      );
    }),
  );
  if (failed.published || failed.draft) {
    read.unavailable = [];
    if (failed.published) read.unavailable.push("published_skills");
    if (failed.draft) read.unavailable.push("draft_skills");
  }
  return read;
}

/** Whether `text` is the `SKILL.md` its entry lists: its UTF-8 bytes have the listed `digest`. */
function isListedSkillMd(entry: ListedSkillEntry, text: string): boolean {
  // A `dynamic` entry lists no digest to check the text against.
  if (entry.resources === "dynamic") return false;
  const listed = entry.resources.find((resource) => resource.uri === entry.uri);
  return listed?.digest === skillFileDigest(text);
}

/**
 * The claim entry of a served skill — a draft pinned to the `lock_version` its
 * entry carries, a published skill to its `metadata.version` — or `null` for a
 * draft entry without one.
 */
function servedAs(entry: ListedSkillEntry, draft: boolean): SkillContent["served"] | null {
  const spaceId = parseSkillUri(entry.uri)?.spaceId;
  if (spaceId === undefined) return null;
  if (draft) {
    const lockVersion = entry._meta?.[SKILL_LOCK_VERSION_META_KEY];
    return Number.isSafeInteger(lockVersion)
      ? { definition: "draft", lockVersion: lockVersion as number, spaceId }
      : null;
  }
  const version = (entry.frontmatter.metadata as { version?: unknown } | undefined)?.version;
  return {
    definition: "published",
    version: typeof version === "string" ? version : null,
    spaceId,
  };
}
