// SPDX-License-Identifier: Apache-2.0

/** What a person's assistant remembers of them, as they read, correct and erase it. */

import { MAX_MEMORY_CONTENT } from "@appstrate/core/assistant-limits";
import { listResponse } from "@appstrate/core/list-query";
import { invalidRequest, notFound } from "../../lib/errors.ts";
import {
  clearNotes,
  deleteNote,
  listNotes,
  MAX_MEMORIES_PER_SCOPE,
  replaceNote,
  type MemoryOf,
} from "../state/package-persistence.ts";
import type { Assistant } from "./assistant.ts";
import { assertAssistantWrite, type AgentWriter } from "./lock.ts";

const memoryOf = ({ packageId, scope, userId }: Assistant): MemoryOf => ({
  packageId,
  spaceId: scope.spaceId,
  scope: { type: "user", id: userId },
});

const memoryWire = (note: Awaited<ReturnType<typeof listNotes>>[number]) => ({
  object: "assistant_memory" as const,
  id: note.id,
  /** Always in view under this key; `null` for a note the assistant looks up. */
  key: note.key,
  content: note.content,
  createdAt: note.createdAt.toISOString(),
  updatedAt: note.updatedAt.toISOString(),
  /** The run that wrote it last; `null` once the person did, or when the run is gone. */
  runId: note.runId,
  scheduleId: note.scheduleId,
  chat_session_id: note.chatSessionId,
});

/** Everything it remembers; `full` once its tool can add no note, a slot in view apart. */
export async function listAssistantMemories(assistant: Assistant) {
  const memories = (await listNotes(memoryOf(assistant))).map(memoryWire);
  const notes = memories.filter(({ key }) => key === null);
  return { ...listResponse(memories), full: notes.length >= MAX_MEMORIES_PER_SCOPE };
}

export async function correctAssistantMemory(
  writer: AgentWriter,
  assistant: Assistant,
  id: number,
  content: string,
) {
  await assertAssistantWrite(writer, assistant.packageId);
  const note = (await listNotes(memoryOf(assistant))).find((row) => row.id === id);
  // The limit its own tool holds a note to; a slot in view takes what `pin` takes.
  if (note?.key === null && content.length > MAX_MEMORY_CONTENT) {
    throw invalidRequest(`A memory holds at most ${MAX_MEMORY_CONTENT} characters`, "content");
  }
  if (!note || !(await replaceNote(memoryOf(assistant), id, content, null))) throw noMemory(id);
  return memoryWire({
    ...note,
    content,
    updatedAt: new Date(),
    runId: null,
    scheduleId: null,
    chatSessionId: null,
  });
}

export async function deleteAssistantMemory(
  writer: AgentWriter,
  assistant: Assistant,
  id: number,
): Promise<void> {
  await assertAssistantWrite(writer, assistant.packageId);
  if (!(await deleteNote(memoryOf(assistant), { id }))) throw noMemory(id);
}

/** Forgets everything; how many memories there were. */
export async function clearAssistantMemories(
  writer: AgentWriter,
  assistant: Assistant,
): Promise<number> {
  await assertAssistantWrite(writer, assistant.packageId);
  return clearNotes(memoryOf(assistant));
}

const noMemory = (id: number) => notFound(`Memory '${id}' not found`);
