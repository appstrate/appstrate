// SPDX-License-Identifier: Apache-2.0

import type { FileHost } from "../src/schema-form/index.tsx";

/** What a form asks of its host: words that say their key, uploads that never end, no file known. */
export const formFiles = (given: Partial<FileHost> = {}): FileHost => ({
  t: (key, params) => [key, ...Object.values(params ?? {})].join(" "),
  locale: "en",
  upload: () => new Promise(() => {}),
  fileOf: () => undefined,
  ...given,
});
