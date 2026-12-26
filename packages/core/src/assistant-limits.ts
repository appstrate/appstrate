// SPDX-License-Identifier: Apache-2.0

/** What a person's assistant holds at most: the bounds the server judges and My assistant shows. */

/** Characters of its instructions, or of a memory kept under a key. */
export const MAX_INSTRUCTIONS = 20_000;

/** Skills loaded with every message. */
export const MAX_SKILLS = 50;

/** Characters of a memory without a key, of any agent. */
export const MAX_MEMORY_CONTENT = 2_000;
