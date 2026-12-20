// SPDX-License-Identifier: Apache-2.0

/**
 * Every failure code the runner's artifacts summary can carry
 * (`ARTIFACT_FAILURE_CODES`, `@appstrate/runner-pi`) has a sentence in the web
 * app: it is in the web app's own list (`apps/web/src/components/run-artifacts.ts`)
 * and each locale has its `run.artifacts.code.<code>` message. Read from here
 * by relative path, so `apps/web` never depends on `runner-pi`. The API's
 * ingest route accepts any code on purpose (a run from another CLI version
 * keeps its summary); this guard is what keeps the two lists in step.
 */

import { describe, expect, it } from "bun:test";
import { ARTIFACT_FAILURE_CODES } from "../../packages/runner-pi/src/index.ts";
import { ARTIFACT_FAILURE_CODES as WEB_CODES } from "../../apps/web/src/components/run-artifacts.ts";

const LOCALES_DIR = `${import.meta.dir}/../../apps/web/src/locales`;

/** What the web app lacks for each runner code: a place in its list, a sentence per locale. */
function unsentenced(
  runnerCodes: readonly string[],
  webCodes: readonly string[],
  locales: Record<string, Record<string, unknown>>,
): string[] {
  const missing: string[] = [];
  for (const code of runnerCodes) {
    if (!webCodes.includes(code)) missing.push(`${code}: not in the web app's list`);
    for (const [lang, messages] of Object.entries(locales)) {
      const sentence = messages[`run.artifacts.code.${code}`];
      if (typeof sentence !== "string" || sentence.trim() === "") {
        missing.push(`${code}: no ${lang} sentence`);
      }
    }
  }
  return missing;
}

describe("artifact failure codes", () => {
  it("has a web sentence for every code the runner's summary can carry", async () => {
    const locales: Record<string, Record<string, unknown>> = {};
    for (const lang of ["fr", "en"]) {
      locales[lang] = await Bun.file(`${LOCALES_DIR}/${lang}/agents.json`).json();
    }
    expect(unsentenced(ARTIFACT_FAILURE_CODES, WEB_CODES, locales)).toEqual([]);

    // The guard bites: a web list missing any one runner code is reported.
    for (const code of ARTIFACT_FAILURE_CODES) {
      const copy = WEB_CODES.filter((c) => c !== code);
      expect(unsentenced(ARTIFACT_FAILURE_CODES, copy, locales)).toEqual([
        `${code}: not in the web app's list`,
      ]);
    }
  });
});
