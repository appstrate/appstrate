// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * CommonMark inline code span: the fence is one backtick longer than the
 * longest run inside the text, padded with spaces when the text starts or
 * ends with a backtick so the fence cannot merge with it.
 */
export function inlineCode(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
