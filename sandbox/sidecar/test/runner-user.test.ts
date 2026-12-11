// SPDX-License-Identifier: Apache-2.0

/**
 * The user every runner image creates is {@link RUNNER_USER}: the workspace gateway gives what it
 * writes that uid and gid, and the runner image's `USER` must be able to change it.
 */

import { describe, it, expect } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { RUNNER_USER } from "@appstrate/core/sidecar-types";

const RUNNERS = join(import.meta.dir, "..", "..", "runners");

describe("runner images", () => {
  it("each creates the runner user and group with RUNNER_USER's ids, and runs as it", async () => {
    const files = [...new Glob("*/Dockerfile").scanSync(RUNNERS)].sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await Bun.file(join(RUNNERS, file)).text();
      expect(
        [...text.matchAll(/addgroup -g (\d+) runner/g)].map((m) => Number(m[1])),
        file,
      ).toEqual([RUNNER_USER.gid]);
      expect(
        [...text.matchAll(/adduser [^\n]*-u (\d+) -G runner [^\n]* runner/g)].map((m) =>
          Number(m[1]),
        ),
        file,
      ).toEqual([RUNNER_USER.uid]);
      expect(text, file).toMatch(/^USER runner:runner$/m);
    }
  });
});
