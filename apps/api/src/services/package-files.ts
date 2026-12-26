// SPDX-License-Identifier: Apache-2.0

/**
 * Draft and immutable-version file reads, plus the serialized draft writer.
 * Draft reads overlay DB-authoritative manifest/content on the stored ZIP;
 * version reads return exactly the pinned bytes. Conditional read validators
 * can avoid downloading a pinned ZIP, while draft validators hash its bytes.
 * Creation, saves, restores and imports use the same draft lock.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { logger } from "../lib/logger.ts";
import { conflict, notFound } from "../lib/errors.ts";
import { downloadPackageFiles, uploadPackageFiles } from "./package-items/storage.ts";
import { downloadVersionZip } from "./package-storage.ts";
import { unzipPackageArchive } from "./package-archive.ts";
import { getVersionForDownload, versionArtifactUnavailable } from "./package-versions.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import { withPackageDraftLock } from "./package-locks.ts";
import {
  CONFIG_BY_TYPE,
  SYSTEM_STORAGE_NAMESPACE,
  assertArchiveContentConforms,
} from "./package-items/config.ts";
import { createOrgItem, updateOrgItem, type CreateItemInput } from "./package-items/crud.ts";
import { VERSION_SELECTOR_DRAFT } from "./agent-version-resolver.ts";
import {
  PACKAGE_CONTENT_ENTRY,
  PACKAGE_FILE_INLINE_MAX_BYTES,
  PACKAGE_MANIFEST_FILE,
} from "@appstrate/core/package-files";
import { ARCHIVE_MAX_FILES, PACKAGE_ZIP_MAX_DECOMPRESSED_BYTES } from "@appstrate/core/zip";
import {
  applyFileTreeOperations,
  decodePackageFileText,
  PackageFileWriteError,
} from "@appstrate/core/package-file-operations";
import {
  checkCompanionFiles,
  companionFilesFromRecord,
} from "@appstrate/afps-shared/companion-files";
import { asRecord } from "@appstrate/core/safe-json";
import { isStorableText } from "@appstrate/core/storable-text";
import { isManifestTextFallback } from "../lib/manifest-utils.ts";
import type { PackageType } from "@appstrate/core/validation";

type PackageFileMediaKind = "text" | "binary";

/** One row of the flat file index. Wire shape — snake_case. */
interface PackageFileEntry {
  path: string;
  size: number;
  media_kind: PackageFileMediaKind;
  /**
   * Full decoded text, or absent. NEVER a truncated prefix: a partial file
   * presented as complete is worse than no preview at all, because nothing in
   * the payload says it was cut. Absent means "fetch it from
   * `/files/content`", which always serves the whole file.
   */
  inline?: string;
}

export interface PackageFileSnapshot {
  /** Normalized (path-sanitized) file map, draft overlay already applied. */
  files: Record<string, Uint8Array>;
  /**
   * Opaque identity of this exact set of bytes, UNQUOTED and NOT itself an
   * ETag — {@link indexEtag} / {@link fileEtag} derive the per-representation
   * validators from it.
   */
  snapshotId: string;
}

/** The `packages` columns a snapshot read needs. */
export interface PackageFileSource {
  id: string;
  type: PackageType;
  orgId: string | null;
  draftManifest: unknown;
  draftContent: string | null;
}

/**
 * Ceiling on the *serialized* weight of all `inline` strings in one index
 * response, counted in UTF-8 BYTES OF RESPONSE BODY — see
 * {@link serializedInlineBytes}. Escaping is part of the weight: a file of
 * quotes and newlines inflates ~2× once serialized, and a budget counted on
 * raw file size alone would let the response blow past its own limit.
 */
export const INDEX_JSON_BUDGET_BYTES = 2_097_152;

/**
 * How many bytes of response body `text` will occupy once serialized as a JSON
 * string — escaping and the two delimiting quotes included.
 *
 * `JSON.stringify(text).length` is NOT that number: `String.length` counts
 * UTF-16 code units, not bytes. A CJK character is 1 unit but 3 UTF-8 bytes and
 * an astral emoji is 2 units but 4 bytes, so that measure undercounts by up to
 * 3×. Measured on this exact path, five files of 1,048,575 bytes of `中` each
 * scored 349,527 — all five inlined, for a 5,242,875-byte response under a
 * "2 MiB" budget.
 *
 * Re-encoding the serialized string (`new TextEncoder().encode(json)`) would
 * answer exactly, but at the cost of a second full copy of every file in
 * memory. It is not needed, because `JSON.stringify` only ever ADDS ASCII: it
 * emits the two quotes and rewrites `"`, `\` and the C0 controls — every one of
 * them a single-byte ASCII character — into `\"` / `\\` / `\n` / `\uXXXX`,
 * which are pure ASCII too. It never drops, reorders or re-encodes a character
 * (U+2028/U+2029 are notably NOT escaped). So each UTF-16 unit the
 * serialization adds is worth exactly one UTF-8 byte, and the length delta
 * alone converts the raw byte count into the serialized one.
 *
 * The two inputs cannot disagree: `bytes` is the file's exact UTF-8 length and
 * `text` is its strict-`fatal` decode of those same bytes. The one input for
 * which `JSON.stringify` escapes a NON-ASCII unit — a lone surrogate, emitted
 * as `\uD800` — cannot reach here: {@link classifyPackageFile}'s strict decode refuses it
 * and calls the file binary.
 *
 * Verified by exhaustive comparison against `TextEncoder().encode(...)` over
 * every Unicode code point (surrogates excluded) plus a randomized sweep of
 * mixed control/quote/multi-byte/astral strings.
 */
function serializedInlineBytes(text: string, bytes: Uint8Array): number {
  return bytes.byteLength + (JSON.stringify(text).length - text.length);
}

/**
 * Extensions we accept as text WITHOUT decoding. Only consulted for files too
 * large to inline — a >1 MiB blob can never be previewed, so decoding it just
 * to print a label would be pure waste. Deliberately short: this is a display
 * hint, not a MIME database.
 */
const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".sh",
  ".bash",
  ".css",
  ".html",
  ".svg",
  ".xml",
  ".csv",
  ".tsv",
  ".sql",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".log",
]);

/**
 * Lowercased extension of a path, including the leading dot. A leading-dot
 * basename with no other dot (`.gitignore`) IS its own extension — that is how
 * the interesting dotfiles are named.
 */
function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "";
  return base.slice(dot);
}

/**
 * Classify by content when the file is small enough to decode, by extension
 * otherwise. The content test is `decodePackageFileText` — strict UTF-8, BOM
 * kept — the one the editor and the CLI ask too, so a file is text or binary
 * the same way on every side of the wire.
 */
function classifyPackageFile(
  path: string,
  bytes: Uint8Array,
): { kind: PackageFileMediaKind; text: string | null } {
  if (bytes.byteLength > PACKAGE_FILE_INLINE_MAX_BYTES) {
    return { kind: TEXT_EXTENSIONS.has(extensionOf(path)) ? "text" : "binary", text: null };
  }
  const text = decodePackageFileText(bytes);
  return { kind: text === null ? "binary" : "text", text };
}

/**
 * Content-addressed identity of the OVERLAID file map.
 *
 * `packages.updated_at` / `lock_version` are NOT usable here: the row is
 * written before the storage object is replaced, so a validator derived from
 * row metadata can go stale-negative (bump with no byte change) and, worse,
 * stale-positive during the window where the row moved but the ZIP has not.
 * Hashing the bytes we are about to serve is the only validator that cannot
 * disagree with the response.
 *
 * Each entry contributes `path \0 length \0 bytes`. The LENGTH term is what
 * keeps the stream unambiguous: without it, `{a:"x", b:"y"}` and `{a:"xb\0y"}`
 * serialize to the same digest.
 */
export function draftSnapshotId(files: Record<string, Uint8Array>): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const path of Object.keys(files).sort()) {
    const bytes = files[path]!;
    hasher.update(`${path}\0${bytes.byteLength}\0`);
    hasher.update(bytes);
  }
  return `pd-${hasher.digest("hex")}`;
}

/**
 * Per-representation validators — RFC 9110 §8.8.1: an entity-tag identifies
 * ONE representation, not a resource or a snapshot.
 *
 * The index and a file are different representations of different URLs, and
 * two files of the same artifact are different representations of the SAME
 * URL (they differ by `?path=`). Giving them all one snapshot-wide tag is what
 * lets a client present a validator it obtained for file A — or for the index
 * — and be told `304` for file B, or for a path that does not exist at all.
 * So the path is folded in, and the two route families get distinct prefixes.
 */
export function indexEtag(snapshotId: string): string {
  return `"i-${snapshotId}"`;
}

export function fileEtag(snapshotId: string, path: string): string {
  // 128 bits of the path digest: this discriminates paths within one artifact,
  // it is not a security boundary (the snapshot id already pins the content).
  const pathDigest = new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 32);
  return `"f-${snapshotId}-${pathDigest}"`;
}

/** The whole tree as one ZIP (`GET …/draft/download`) — a third representation. */
export function archiveEtag(snapshotId: string): string {
  return `"z-${snapshotId}"`;
}

/**
 * Apply the DB-authoritative draft columns on top of the stored ZIP, in place.
 * Exported so the per-type overlay matrix can be asserted without a database
 * or object storage — it is the part of the draft path most likely to drift
 * away from `parsePackageZip`.
 *
 * Which entry `packages.draft_content` is the authoritative copy of — and
 * whether that entry is mandatory — both come from `PACKAGE_CONTENT_ENTRY`:
 * this overlay is the exact inverse of the extraction that populates the
 * column, so the two read one declaration instead of mirroring each other's
 * switch.
 */
export function applyDraftOverlay(files: Record<string, Uint8Array>, pkg: PackageFileSource): void {
  const encoder = new TextEncoder();

  const entry = PACKAGE_CONTENT_ENTRY[pkg.type];
  if (pkg.draftContent !== null) {
    // An OPTIONAL entry (`required: false`, i.e. INTEGRATION.md) is overlaid
    // only on top of one that already exists AND only when the column actually
    // holds it: when a bundle ships without one, `parsePackageZip` falls back
    // to storing the manifest text in `draft_content`. Materializing that with
    // no file underneath would invent a companion the package does not have —
    // and overlaying it on top of a REAL `INTEGRATION.md` (which every write
    // path that produces a manifest copy used to leave behind) serves the
    // package's own manifest UNDER THE NAME OF ITS DOCUMENTATION, the entry
    // the explorer pre-selects. The stored file is intact in both cases, so
    // declining the overlay shows the truth rather than a stale guess.
    //
    // An EMPTY column counts as "no authoritative copy" for the same reason
    // and is listed explicitly, because `isManifestTextFallback` short-circuits
    // on a falsy input and would otherwise call `""` the real doc: overlaying
    // it truncated a genuine `INTEGRATION.md` to a 0-byte file in the explorer
    // while `?version=…` on the same package still served it. `forkPackage`
    // produced exactly that column until it started reading
    // `PACKAGE_CONTENT_ENTRY`; the guard stays regardless, since any future
    // writer that leaves the column empty must degrade to the stored bytes
    // rather than erase them.
    //
    // A REQUIRED entry has no such fallback — its column is genuinely its only
    // file, a freshly created package with no stored ZIP must still list it,
    // and a JSON-shaped `prompt.md` must never be mistaken for a manifest. An
    // empty one there is an empty prompt, which is the truth.
    const isFallback =
      !entry.required && (!pkg.draftContent || isManifestTextFallback(pkg.draftContent));
    if (!isFallback && (entry.required || Object.hasOwn(files, entry.path))) {
      files[entry.path] = encoder.encode(pkg.draftContent);
    }
  }

  if (pkg.draftManifest !== null && pkg.draftManifest !== undefined) {
    files[PACKAGE_MANIFEST_FILE] = encoder.encode(JSON.stringify(pkg.draftManifest, null, 2));
  }
}

/**
 * Resolve the public content field for the optional integration companion.
 * A manifest-shaped value refreshes a manifest copy, but cannot replace stored
 * documentation. Explicit file operations bypass this overloaded field.
 * Required primary files accept the supplied value.
 */
export function resolveDraftContent(
  type: PackageType,
  stored: string | null,
  incoming: string,
): string {
  const entry = PACKAGE_CONTENT_ENTRY[type];
  // REQUIRED (prompt.md / SKILL.md): `incoming` IS that file, so the column
  // cannot mean two things and is not guarded.
  if (entry.required) return incoming;
  // Nothing to protect — and returning `stored` here would hand back the very
  // `null` / `""` the signature promises never to produce.
  if (!stored) return incoming;
  return isManifestTextFallback(incoming) && !isManifestTextFallback(stored) ? stored : incoming;
}

/**
 * The stored-tree entry a resolved `draft_content` must also be written to,
 * or `null`. Publish and every version read freeze the STORED tree, so the
 * column and that entry must hold one document. A required entry is already
 * the `content` field's storage sink (`storageFileName`); the optional
 * `INTEGRATION.md` is not (an integration's sink is `manifest.json`), so a
 * JSON `content` write puts it there — and an empty one removes it, or the
 * stored copy would outlive the cleared column into the next publish. The
 * manifest-text fallback is no document (the predicate
 * {@link applyDraftOverlay} uses) and governs nothing.
 */
export function optionalContentEntryPath(
  type: PackageType,
  content: string | undefined,
): string | null {
  const entry = PACKAGE_CONTENT_ENTRY[type];
  if (entry.required || content === undefined || isManifestTextFallback(content)) return null;
  return entry.path;
}

/**
 * What a read WILL produce, resolved without touching object storage.
 *
 * A published version is content-addressed by the `integrity` column, so its
 * snapshot identity is a plain DB read — which means a conditional request for
 * a version can be answered for the cost of one query, with no download and no
 * decompression. The draft has no such shortcut: its identity is derived from
 * the bytes themselves (see {@link draftSnapshotId}), so `snapshotId` is
 * `null` and the caller has to read before it can compare.
 */
type PackageFileValidator =
  | { kind: "draft"; snapshotId: null }
  | {
      kind: "version";
      snapshotId: string;
      version: string;
      integrity: string;
    };

/**
 * Resolve the validator for a read. Cheap: at most one DB query, never a
 * storage GET.
 *
 * @param version - Omitted or `"draft"` selects the live draft; anything else
 *   is resolved as a version spec (exact / dist-tag / semver range).
 * @throws 404 when the requested version does not exist.
 */
export async function resolvePackageFileValidator(
  pkg: PackageFileSource,
  version?: string,
): Promise<PackageFileValidator> {
  if (!version || version === VERSION_SELECTOR_DRAFT) {
    return { kind: "draft", snapshotId: null };
  }
  const ver = await getVersionForDownload(pkg.id, version);
  if (!ver) throw notFound("Version not found");

  return publishedFileValidator(ver);
}

export function publishedFileValidator(ver: { version: string; integrity: string }) {
  return {
    kind: "version" as const,
    snapshotId: `pv-${ver.integrity}`,
    version: ver.version,
    integrity: ver.integrity,
  };
}

/**
 * Read a package's files as they should be presented to the explorer.
 *
 * Takes an already-resolved {@link PackageFileValidator} so the version
 * lookup is never paid twice, and so a conditional request that never gets
 * here provably never touched storage. This is the ONLY function that fetches
 * package bytes for the explorer, and the only emitter of the
 * `"Package file snapshot read"` log line.
 *
 * @throws 422 `version_artifact_unavailable` when a version's artifact is
 *   missing from storage, including a system skill's shipped tree. A fresh
 *   organization draft can consist entirely of DB-backed files.
 */
export async function readPackageSnapshot(
  pkg: PackageFileSource,
  validator: PackageFileValidator,
): Promise<PackageFileSnapshot> {
  let files: Record<string, Uint8Array>;
  let snapshotId: string;

  if (validator.kind === "draft") {
    // Derive the namespace from the column that actually decides it:
    // `packageItemOwnerNamespace` keys off `orgId`, NOT `source`. Reading
    // `source` instead would send an (impossible, but silent) orgId-null local
    // package to the org path and hand back an empty file list rather than an
    // error.
    const ownerNamespace = pkg.orgId ?? SYSTEM_STORAGE_NAMESPACE;
    const stored = await downloadPackageFiles(
      CONFIG_BY_TYPE[pkg.type].storageFolder,
      ownerNamespace,
      pkg.id,
      undefined,
      pkg.orgId === null ? "system" : "org",
    );
    // A shipped skill always contains manifest.json and SKILL.md, so system sync
    // always stores its tree. The row alone cannot account for its companion files.
    if (stored === null && pkg.orgId === null && pkg.type === "skill") {
      const { version } = asRecord(pkg.draftManifest);
      throw versionArtifactUnavailable(pkg.id, typeof version === "string" ? version : "latest");
    }
    files = stored ?? {};
    applyDraftOverlay(files, pkg);
    snapshotId = draftSnapshotId(files);
  } else {
    // Integrity is passed on purpose: this is the same SRI gate the download
    // route applies. Reading a version through a path that skips it would make
    // the explorer the one place tampering goes unnoticed.
    const zip = await downloadVersionZip(pkg.id, validator.version, validator.integrity);
    if (!zip) throw versionArtifactUnavailable(pkg.id, validator.version);
    files = unzipPackageArchive(zip);
    snapshotId = validator.snapshotId;
  }

  let snapshotBytes = 0;
  let fileCount = 0;
  for (const key of Object.keys(files)) {
    snapshotBytes += files[key]!.byteLength;
    fileCount++;
  }

  // The evidence a later "should we cache snapshots?" decision will be made on
  // (plan §7 defers the LRU). Without these numbers the answer is a guess.
  logger.info("Package file snapshot read", {
    packageId: pkg.id,
    version: validator.kind === "version" ? validator.version : VERSION_SELECTOR_DRAFT,
    fileCount,
    snapshotBytes,
  });

  return { files, snapshotId };
}

/** A draft's files, with the row they were read with. */
export interface DraftSnapshot extends PackageFileSnapshot {
  draftManifest: unknown;
  lockVersion: number;
}

/**
 * The draft at one instant: read under the lock a save holds across its row write, upload and
 * commit (the one publication reads under), so the row and the files are the same draft.
 */
export function readDraftSnapshot(
  pkg: Pick<PackageFileSource, "id" | "type" | "orgId">,
  /** Judges the version before its files are fetched; what it throws ends the read. */
  assertVersion?: (current: number) => void,
): Promise<DraftSnapshot> {
  return withPackageDraftLock(pkg.id, async (tx) => {
    const [row] = await tx
      .select({
        draftManifest: packages.draftManifest,
        draftContent: packages.draftContent,
        lockVersion: packages.lockVersion,
      })
      .from(packages)
      .where(eq(packages.id, pkg.id))
      .limit(1);
    if (!row) throw notFound(`Package '${pkg.id}' not found`);
    assertVersion?.(row.lockVersion);
    const snapshot = await readPackageSnapshot(
      { id: pkg.id, type: pkg.type, orgId: pkg.orgId, ...row },
      { kind: "draft", snapshotId: null },
    );
    return { ...snapshot, draftManifest: row.draftManifest, lockVersion: row.lockVersion };
  });
}

/**
 * One file of a snapshot, by its exact archive key — `null` when absent.
 *
 * A plain own-key lookup on the already-sanitized map: no filesystem and no
 * `..` resolution, so a traversal attempt is simply a key that does not exist.
 * `Object.hasOwn` keeps a `__proto__`/`toString` probe from resolving to
 * something off the prototype chain.
 */
export function snapshotFile(snapshot: PackageFileSnapshot, path: string): Uint8Array | null {
  return Object.hasOwn(snapshot.files, path) ? snapshot.files[path]! : null;
}

/**
 * Flatten a snapshot into the wire index.
 *
 * Entries are emitted in sorted path order so the same snapshot always yields
 * the same index — which is what makes the inline budget deterministic
 * (otherwise "which files got a preview" would drift with map iteration
 * order). Directories are NOT synthesized: the index is a flat list of real
 * files and the client derives the tree from the paths.
 */
export function buildFileIndex(snapshot: PackageFileSnapshot): PackageFileEntry[] {
  let remaining = INDEX_JSON_BUDGET_BYTES;
  const entries: PackageFileEntry[] = [];

  for (const path of Object.keys(snapshot.files).sort()) {
    const bytes = snapshot.files[path]!;
    const { kind, text } = classifyPackageFile(path, bytes);
    const entry: PackageFileEntry = { path, size: bytes.byteLength, media_kind: kind };
    // `remaining > 0` short-circuits the stringify itself, not just its
    // result: once the budget is spent, every remaining text file would
    // otherwise allocate a full escaped copy only to have it discarded.
    if (text !== null && remaining > 0) {
      const cost = serializedInlineBytes(text, bytes);
      if (cost <= remaining) {
        entry.inline = text;
        remaining -= cost;
      }
      // Over budget: the entry is still listed and still fetchable via
      // `/files/content`. Only the free preview is dropped.
    }
    entries.push(entry);
  }

  return entries;
}

// ─────────────────────────────────────────────
// Draft tree writes
// ─────────────────────────────────────────────

/** One edit to a draft tree. Paths are archive-relative, `/`-separated. */
export type PackageFileOperation =
  | { op: "write"; path: string; bytes: Uint8Array }
  | { op: "delete"; path: string }
  | { op: "move"; from: string; to: string };

/** Byte limits belong to persistence; path algebra is shared with the editor. */
function assertTreeSize(files: Record<string, Uint8Array>): void {
  const values = Object.values(files);
  if (
    values.length > ARCHIVE_MAX_FILES ||
    values.reduce((sum, bytes) => sum + bytes.byteLength, 0) > PACKAGE_ZIP_MAX_DECOMPRESSED_BYTES
  ) {
    throw new PackageFileWriteError(
      "tree_too_large",
      null,
      "Package tree exceeds the file count or byte limit",
    );
  }
}

export function applyFileOperations(
  files: Record<string, Uint8Array>,
  operations: readonly PackageFileOperation[],
  ctx: { type: PackageType },
): Record<string, Uint8Array> {
  const converted = operations.map((operation) => {
    if (operation.op !== "write") return operation;
    if (operation.bytes.byteLength > PACKAGE_FILE_INLINE_MAX_BYTES)
      throw new PackageFileWriteError(
        "file_too_large",
        operation.path,
        "File exceeds the 1 MiB editing limit",
      );
    return { op: "write" as const, path: operation.path, value: operation.bytes };
  });
  const result = applyFileTreeOperations(files, converted, ctx.type);
  assertTreeSize(result);
  return result;
}

/** Validate authored bytes before creating or updating either stored representation. */
export function validateAuthoredPackageFiles(
  files: Record<string, Uint8Array>,
  type: PackageType,
  manifest: Record<string, unknown>,
  validateBundle: boolean,
): string {
  const entry = PACKAGE_CONTENT_ENTRY[type];
  const bytes = files[entry.path];
  const content = bytes ? decodePackageFileText(bytes) : "";
  if (content === null || !isStorableText(content)) {
    throw new PackageFileWriteError(
      "invalid_bundle",
      entry.path,
      "Package content must be valid UTF-8 text without a NUL character",
    );
  }
  assertArchiveContentConforms(type, files, "file");
  assertTreeSize(files);
  if (entry.required && !content.trim()) {
    throw new PackageFileWriteError(
      "content_entry_immovable",
      entry.path,
      "Required content cannot be empty",
    );
  }
  if (validateBundle) {
    const violation = checkCompanionFiles(manifest, companionFilesFromRecord(files));
    if (violation) throw new PackageFileWriteError("invalid_bundle", null, violation.message);
  }
  return content;
}

/** Commit a new draft's row and first archive under the same lock as later edits. */
export function createPackageDraft(
  input: CreateItemInput & {
    orgId: string;
    type: PackageType;
    manifest: Record<string, unknown>;
    files: Record<string, Uint8Array>;
  },
) {
  const cfg = CONFIG_BY_TYPE[input.type];
  return withPackageDraftLock(input.id, async (tx) => {
    const row = await createOrgItem(input.orgId, input, cfg, input.manifest, undefined, tx);
    const files = { ...input.files };
    if (cfg.manifestIsStoredFile)
      files[PACKAGE_MANIFEST_FILE] = new TextEncoder().encode(
        JSON.stringify(row.draftManifest, null, 2),
      );
    else delete files[PACKAGE_MANIFEST_FILE];
    await uploadPackageFiles(cfg.storageFolder, input.orgId, input.id, files);
    return row;
  });
}

export type MutateDraftFilesInput = {
  /**
   * The draft-version assertion (the route's `If-Match`), evaluated under the
   * draft lock so check and write are one step. Imports may omit it.
   */
  precondition:
    { assertVersion: (current: number) => void } | { imported: true; lockVersion?: number };
  /** Manifest to persist with this write. Defaults to the row's current draft. */
  manifest?: Record<string, unknown>;
  /**
   * `packages.draft_content` to persist. Defaults to the resulting tree's
   * content entry, decoded — which is what the column IS for a type whose entry
   * is a real file. An `integration`, whose `content` is a manifest copy, resolves the column on its own terms and passes it here; see
   * {@link resolveDraftContent}.
   */
  draftContent?: string;
  /** File edits must preserve executable references; manifest-only drafts may be incomplete. */
  validateBundle?: boolean;
} & (
  | { mutate: (files: Record<string, Uint8Array>) => Record<string, Uint8Array>; replace?: never }
  | { replace: Record<string, Uint8Array>; mutate?: never }
);

/**
 * Serialize draft edits, restores and imports through one row/ZIP write.
 * Imports have already validated their root and preserve immutable dependency
 * bytes. They may replace the draft deliberately; authoring requires its token.
 * Storage failure rolls the row back. A successful upload followed by a failed
 * DB commit can still leave ancillary bytes ahead of the row: object storage
 * and PostgreSQL do not share a transaction.
 */
export async function mutatePackageDraftFiles(
  target: { id: string; type: PackageType; orgId: string },
  input: MutateDraftFilesInput,
  executor: DbOrTx = db,
): Promise<{ snapshot: PackageFileSnapshot; lockVersion: number }> {
  const label = CONFIG_BY_TYPE[target.type].labelSingular;

  const written = await withPackageDraftLock(
    target.id,
    async (tx) => {
      const [row] = await tx
        .select({
          draftManifest: packages.draftManifest,
          draftContent: packages.draftContent,
          lockVersion: packages.lockVersion,
        })
        .from(packages)
        .where(and(eq(packages.id, target.id), eq(packages.orgId, target.orgId)))
        .limit(1);
      if (!row) throw notFound(`${label} '${target.id}' not found`);

      const source: PackageFileSource = {
        id: target.id,
        type: target.type,
        orgId: target.orgId,
        draftManifest: row.draftManifest,
        draftContent: row.draftContent,
      };

      if ("assertVersion" in input.precondition) {
        input.precondition.assertVersion(row.lockVersion);
      } else if (
        input.precondition.lockVersion !== undefined &&
        input.precondition.lockVersion !== row.lockVersion
      ) {
        throw conflict("conflict", `${label} was modified concurrently. Reload and try again.`);
      }
      // A full import/restore can repair an unreadable old ZIP without opening it.
      const mutated = input.replace
        ? { ...input.replace }
        : input.mutate(
            (await readPackageSnapshot(source, { kind: "draft", snapshotId: null })).files,
          );
      // The bytes ABOUT TO BE STORED, not the ones the caller sent: a write that
      // leaves the content entry unparseable is refused before either store moves.
      if (input.manifest)
        mutated[PACKAGE_MANIFEST_FILE] = new TextEncoder().encode(
          JSON.stringify(input.manifest, null, 2),
        );
      const entry = PACKAGE_CONTENT_ENTRY[target.type];
      const content =
        "imported" in input.precondition
          ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(mutated[entry.path])
          : validateAuthoredPackageFiles(
              mutated,
              target.type,
              input.manifest ?? asRecord(row.draftManifest),
              input.validateBundle === true,
            );

      const draftContent = input.draftContent ?? content;

      const updated = await updateOrgItem(
        target.orgId,
        target.id,
        { manifest: input.manifest ?? asRecord(row.draftManifest), content: draftContent },
        row.lockVersion,
        tx,
      );
      if (!updated) {
        throw conflict("conflict", `${label} was modified concurrently. Reload and try again.`);
      }

      const stored = { ...mutated };
      if (!CONFIG_BY_TYPE[target.type].manifestIsStoredFile) delete stored[PACKAGE_MANIFEST_FILE];
      await uploadPackageFiles(
        CONFIG_BY_TYPE[target.type].storageFolder,
        target.orgId,
        target.id,
        stored,
      );

      // What the next read will produce: the stored tree with the overlay of the
      // row we just wrote. Building it from the UPDATED row is what makes the
      // returned `snapshotId` — and the ETag derived from it — the one a
      // subsequent conditional request presents.
      const files = { ...stored };
      applyDraftOverlay(files, {
        ...source,
        draftManifest: updated.draftManifest,
        draftContent: updated.draftContent,
      });

      logger.info("Package draft tree written", {
        packageId: target.id,
        fileCount: Object.keys(stored).length,
        lockVersion: updated.lockVersion,
      });

      return {
        snapshot: { files, snapshotId: draftSnapshotId(files) },
        lockVersion: updated.lockVersion,
      };
    },
    executor,
  );
  // Until a version is published, the draft says which tools are declared.
  if (target.type === "integration") await settleToolReviews({ packageId: target.id });
  return written;
}
