// SPDX-License-Identifier: Apache-2.0

import { chunk } from "../lib/lazy-chunk";

/** The react-markdown/micromark stack, out of the entry chunk; `main.tsx` loads it ahead for the chat. */
export const markdownChunk = chunk(() => import("./markdown-impl"));
