// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The `## Files` part of a task message: the files a run was given, those of earlier runs of its
 * conversation it is given again, and those it is not. And, read back from it, the names of the
 * files the run was itself given: nothing else keeps the name of one deleted since.
 */

import { inlineCode } from "./inline-code.ts";
import type { PromptViewUpload } from "./prompt-renderer.ts";

/** A file of an earlier run of the conversation this one does without. */
export interface LeftOutFile {
  name: string;
  reason: "gone" | "refused" | "over_limit";
}

const HEADING = "## Files\n";

const GIVEN_BACK = ", given back from an earlier run";

const LEFT_OUT: Record<LeftOutFile["reason"], string> = {
  gone: "no longer available",
  refused: "not accessible to whoever launched this run",
  over_limit: "over the limit of files for one run",
};

/** Names enough to say what is missing; a longer list would only cost. */
const LEFT_OUT_NAMES_MAX = 20;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function givenHow({ givenBack, origin }: PromptViewUpload): string {
  if (givenBack) return GIVEN_BACK;
  if (!origin) return "";
  return origin.kind === "message"
    ? ", sent with the message"
    : `, given for ${inlineCode(origin.name)}`;
}

function fileLine(upload: PromptViewUpload): string {
  const { name, type, size, path, unreadable } = upload;
  const where = unreadable ? "no tool reads it without a sandbox" : `→ \`${path}\``;
  return `- **${name}** (${type || "unknown"}, ${formatFileSize(size)}) ${where}${givenHow(upload)}`;
}

/**
 * Null when there is no file to speak of. `readTool` is named to a run that reads its files by URI,
 * having no workspace to hold them. Neutral on who gives a file: it may be another run's
 * deliverable as well as a person's upload.
 */
export function filesPart(
  uploads: readonly PromptViewUpload[],
  leftOut: readonly LeftOutFile[],
  readTool: string | undefined,
): string | null {
  const paragraphs: string[] = [];
  if (uploads.length > 0) {
    paragraphs.push(
      readTool
        ? `The following files came with the run; read one with the ${readTool} tool, by its URI:`
        : "The following files are in your workspace:",
      uploads.map(fileLine).join("\n"),
    );
    if (!readTool) paragraphs.push("Paths are relative to the workspace root.");
  }
  if (leftOut.length > 0) {
    const more = leftOut.length - LEFT_OUT_NAMES_MAX;
    paragraphs.push(
      "Files of earlier runs you no longer have:",
      [
        ...leftOut
          .slice(0, LEFT_OUT_NAMES_MAX)
          .map(({ name, reason }) => `- **${name}**: ${LEFT_OUT[reason]}`),
        ...(more > 0 ? [`- and ${more} more`] : []),
      ].join("\n"),
    );
  }
  return paragraphs.length > 0 ? [HEADING, paragraphs.join("\n\n")].join("\n") : null;
}

const FILE_LINE = /^- \*\*(.+)\*\* \(/;

/**
 * Taken off before the file's name is read, since a field's name may hold `** (` too. Its code span
 * ends on the fence it opens on, longer than any run of backticks inside.
 */
const GIVEN_FOR = /, given for (`+)(?:(?!\1).)+\1$/;

/** The names of the files a run was itself given, in order, from the texts of its task message. */
export function readGivenFileNames(texts: readonly string[]): string[] {
  const part = texts.find((text) => text.startsWith(HEADING));
  return (part?.split("\n") ?? []).flatMap((line) => {
    if (line.endsWith(GIVEN_BACK)) return [];
    const name = FILE_LINE.exec(line.replace(GIVEN_FOR, ""))?.[1];
    return name === undefined ? [] : [name];
  });
}
