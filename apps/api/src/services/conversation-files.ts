// SPDX-License-Identifier: Apache-2.0

/**
 * The files of a conversation its next run is given again (`docs/architecture/FILES.md`, "Between
 * two turns"): those each earlier turn was given as input, and those its own run published. What
 * the runs it launched published is not among them.
 *
 * Continuing a run must give access to nothing more, so two things are asked of every file. A turn
 * was really given it, or published it: a row or a link says so, never the text of its input. And
 * the caller of the NEW run reads it now, by the rule its own input files go through.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { readGivenFileNames, type LeftOutFile } from "@appstrate/afps-runtime/bundle";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseFileUri } from "@appstrate/core/file-uri";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { db } from "@appstrate/db/client";
import { fileLinks, files, transcriptEntries } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { FileRow, ResolvedFile } from "./files.ts";
import type { ConversationTurn, RunContinuation } from "./run-continuation.ts";
import { assignWorkspaceNames } from "./run-file-naming.ts";
import {
  copyFileToRun,
  RUN_FILE_STREAM_CONCURRENCY,
  strippedDataUriName,
} from "./run-input-files.ts";
import type { FileReference } from "./run-launcher/types.ts";
import type { RunFileMeta } from "./run-workspace-manifest.ts";

/** A file of a turn, where that turn had it or, once published, where it goes. */
interface TurnFile {
  /** Null once the file is deleted, or for one sent inline, whose bytes are not kept. */
  id: string | null;
  name: string;
  place: string;
  /** The turn it was an input of; absent for a file a turn published. */
  inputOf?: string;
}

interface PlacedFile {
  row: FileRow;
  place: string;
  inputOf?: string;
}

interface GivenBackFiles {
  files: FileReference[];
  /** The stored files behind `files`, once each. */
  sources: { id: string; spaceId: string }[];
  leftOut: LeftOutFile[];
  /** Every object this wrote, a copy cut short included: the run's teardown deletes them all. */
  stored: RunFileMeta[];
}

/**
 * Copies into the storage of run `runId` the files of the conversation it continues. `own` are the
 * files its own input names: they keep their places, and count first under the caps of a run. A
 * file that cannot be given is left out and named; none fails the launch.
 */
export async function giveBackFiles(
  caller: {
    orgId: string;
    resolveFiles(ids: readonly string[]): Promise<ResolvedFile[]>;
  },
  runId: string,
  { turns }: RunContinuation,
  own: readonly FileReference[],
): Promise<GivenBackFiles> {
  const latest = await latestByPlace(
    caller.orgId,
    turns,
    own.map((file) => file.workspaceName),
  );
  const ids = latest.flatMap(({ id }) => (id ? [id] : []));
  const readable = new Map(
    (ids.length > 0 ? await caller.resolveFiles(ids) : [])
      .filter(({ capabilities }) => capabilities.download)
      .map(({ row }) => [row.id, row]),
  );

  const { RUN_MAX_FILES, WORKSPACE_MAX_FILES_BYTES } = getEnv();
  let count = own.length;
  let bytes = own.reduce((sum, file) => sum + file.size, 0);
  const judged = latest.map(({ id, name, place, inputOf }): PlacedFile | LeftOutFile => {
    if (id === null) return { name, reason: "gone" };
    const row = readable.get(id);
    if (!row) return { name, reason: "refused" };
    if (count + 1 > RUN_MAX_FILES || bytes + row.size > WORKSPACE_MAX_FILES_BYTES) {
      return { name, reason: "over_limit" };
    }
    count += 1;
    bytes += row.size;
    return { row, place, ...(inputOf ? { inputOf } : {}) };
  });

  const placed = judged.filter((file) => "row" in file);
  const copies = await mapWithConcurrency(placed, RUN_FILE_STREAM_CONCURRENCY, (file) =>
    tryCopy(runId, file),
  );
  const lost = new Set(placed.filter((_, at) => copies[at] === null));
  const given = placed.filter((file) => !lost.has(file)).map(({ row }) => row);
  return {
    files: copies.flatMap((copy) => (copy ? { ...copy, givenBack: true as const } : [])),
    sources: [...new Map(given.map(({ id, spaceId }) => [id, { id, spaceId }])).values()],
    leftOut: judged.flatMap((file) => {
      if (!("row" in file)) return file;
      return lost.has(file) ? { name: file.row.name, reason: "gone" as const } : [];
    }),
    stored: placed.map(({ row, place }) => ({
      name: row.name,
      workspace_name: place,
      size: row.size,
    })),
  };
}

async function tryCopy(
  runId: string,
  { row, place, inputOf }: PlacedFile,
): Promise<FileReference | null> {
  try {
    const copy = await copyFileToRun(runId, row, place);
    if (copy) return { ...copy, ...(inputOf ? { inputOf } : {}) };
    logger.warn("A file of an earlier turn has lost its content", { runId, fileId: row.id });
  } catch (err) {
    logger.warn("A file of an earlier turn could not be copied into the run", {
      runId,
      fileId: row.id,
      error: getErrorMessage(err),
    });
  }
  return null;
}

/**
 * One file per place, the most recent, newest turn first; `taken` places are not to be given.
 * Decided before anything is asked of the file: one that is refused or gone leaves no older version
 * in its place, which the conversation knows to be out of date.
 */
async function latestByPlace(
  orgId: string,
  turns: readonly ConversationTurn[],
  taken: readonly string[],
): Promise<TurnFile[]> {
  const runIds = turns.map((turn) => turn.runId);
  const [contained, linked, steps] = await Promise.all([
    db
      .select({ runId: files.runId, id: files.id, name: files.name, purpose: files.purpose })
      .from(files)
      .where(and(eq(files.orgId, orgId), inArray(files.runId, runIds)))
      .orderBy(asc(files.createdAt), asc(files.id)),
    db
      .select({ runId: fileLinks.consumerRunId, id: files.id, name: files.name })
      .from(fileLinks)
      .innerJoin(files, eq(files.id, fileLinks.fileId))
      .where(and(eq(fileLinks.orgId, orgId), inArray(fileLinks.consumerRunId, runIds))),
    db
      .select({
        runId: transcriptEntries.runId,
        id: sql<string>`${transcriptEntries.entry} -> 'data' ->> 'file_id'`,
        name: sql<string>`${transcriptEntries.entry} -> 'data' ->> 'name'`,
      })
      .from(transcriptEntries)
      .where(
        and(
          eq(transcriptEntries.orgId, orgId),
          inArray(transcriptEntries.runId, runIds),
          eq(transcriptEntries.kind, "step"),
          sql`${transcriptEntries.entry} ->> 'type' = 'file_published'`,
        ),
      )
      .orderBy(asc(transcriptEntries.id)),
  ]);

  const places = new Set(taken);
  const latest: TurnFile[] = [];
  for (const turn of turns.toReversed()) {
    const mine = <T extends { runId: string | null }>(rows: T[]) =>
      rows.filter((row) => row.runId === turn.runId);
    const rows = mine(contained);
    const published = publishedFiles(
      mine(steps),
      rows.filter((row) => row.purpose === "agent_output"),
    );
    const given = await givenFiles(
      orgId,
      turn,
      rows.filter((row) => row.purpose === "user_upload"),
      mine(linked),
    );
    // A turn publishes after it was given its input.
    for (const file of [...published, ...given]) {
      if (places.has(file.place)) continue;
      places.add(file.place);
      latest.push(file);
    }
  }
  return latest;
}

interface NamedFile {
  id: string;
  name: string;
}

/**
 * What a turn published, latest first, one file per name. The steps say in what order, and what was
 * deleted since; a file whose step was not recorded comes from the sweep that ends a run.
 */
function publishedFiles(steps: readonly NamedFile[], rows: readonly NamedFile[]): TurnFile[] {
  const kept = new Set(rows.map((row) => row.id));
  const told = new Set(steps.map((step) => step.id));
  const publications = [...steps, ...rows.filter((row) => !told.has(row.id))];
  const names = [...new Set(publications.map(({ name }) => name))];
  const places = new Map(assignWorkspaceNames(names).map((place, at) => [names[at]!, place]));
  const latest = new Map<string, TurnFile>();
  for (const { id, name } of publications.toReversed()) {
    if (latest.has(name)) continue;
    latest.set(name, { id: kept.has(id) ? id : null, name, place: places.get(name)! });
  }
  return [...latest.values()];
}

/**
 * What a turn was given as input, in the places its launch gave them (`resolveRunInput`): its
 * uploads, the files sent inline, then those it named by id. An `appfile://` value no row or link
 * of the turn answers for is a file deleted since when the turn's message names one more file than
 * is left, and otherwise a text that names a file it was never given.
 */
async function givenFiles(
  orgId: string,
  turn: ConversationTurn,
  uploads: readonly NamedFile[],
  linked: readonly NamedFile[],
): Promise<TurnFile[]> {
  const inline = turn.fileValues.flatMap((value) => strippedDataUriName(value) ?? []);
  const ids = turn.fileValues.flatMap((value) => parseFileUri(value) ?? []);
  const known = new Map([...uploads, ...linked].map(({ id, name }) => [id, name]));
  const byId = new Set(linked.map((file) => file.id));
  const gone = ids.some((id) => !known.has(id))
    ? await goneFileNames(
        orgId,
        turn.runId,
        ids.flatMap((id) => known.get(id) ?? []),
        inline,
      )
    : [];

  const named = [
    ...ids
      .filter((id) => !byId.has(id))
      .flatMap((id) => {
        const name = known.get(id) ?? gone.shift();
        return name === undefined ? [] : [{ id: known.has(id) ? id : null, name }];
      }),
    ...inline.map((name) => ({ id: null, name })),
    ...ids.filter((id) => byId.has(id)).map((id) => ({ id, name: known.get(id)! })),
  ];
  const places = assignWorkspaceNames(named.map(({ name }) => name));
  return named.map((file, at) => ({ ...file, place: places[at]!, inputOf: turn.runId }));
}

/** The names a turn's message gives its files, without those `left` and those sent `inline`. */
async function goneFileNames(
  orgId: string,
  runId: string,
  left: readonly string[],
  inline: readonly string[],
): Promise<string[]> {
  const [task] = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.runId, runId),
        eq(transcriptEntries.kind, "message"),
        sql`${transcriptEntries.entry} ->> 'role' = 'user'`,
      ),
    )
    .orderBy(asc(transcriptEntries.id))
    .limit(1);
  if (task?.entry.kind !== "message") return [];
  const names = readGivenFileNames(
    task.entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
  );
  const places = assignWorkspaceNames(names);
  const gone = names.filter((_, at) => !inline.includes(places[at]!));
  for (const name of left) {
    const at = gone.indexOf(name);
    if (at !== -1) gone.splice(at, 1);
  }
  return gone;
}
