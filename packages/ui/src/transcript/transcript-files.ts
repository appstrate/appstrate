// SPDX-License-Identifier: Apache-2.0

/**
 * The files a text the model wrote opens by naming them: those its host lists for the conversation or
 * the run, handed to the host's markdown (`transcript-markdown.ts`).
 */

import { createContext } from "react";

export interface TranscriptFile {
  id: string;
  name: string;
  spaceId?: string;
}

export interface TranscriptFiles {
  /** The file whose name is the whole of `text`, the most recent of that name; a path names none. */
  named: (text: string) => TranscriptFile | undefined;
  byId: (id: string) => TranscriptFile | undefined;
  open: (file: TranscriptFile) => void;
}

/** `null` where a text opens no file: its reader reads none, or the text already is a link's. */
export const TranscriptFilesContext = createContext<TranscriptFiles | null>(null);

/** Outer spaces aside, and in NFC: a file named on macOS may be stored in NFD. */
const comparable = (name: string) => name.trim().normalize("NFC");

/** `files` newest first. */
export function transcriptFilesOf(
  files: readonly TranscriptFile[],
  open: TranscriptFiles["open"],
): TranscriptFiles {
  const byName = new Map<string, TranscriptFile>();
  const byId = new Map<string, TranscriptFile>();
  for (const file of files) {
    const name = comparable(file.name);
    if (name && !byName.has(name)) byName.set(name, file);
    byId.set(file.id, file);
  }
  return { named: (text) => byName.get(comparable(text)), byId: (id) => byId.get(id), open };
}
