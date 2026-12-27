// SPDX-License-Identifier: Apache-2.0

/** What is read of the entries a run opens on, whatever follows them in its transcript. */

import { describe, expect, it } from "bun:test";
import { readOpening } from "../../../src/services/run-opening.ts";
import { OPENINGS } from "../../helpers/run-openings.ts";

describe("readOpening", () => {
  for (const [title, entries, read] of OPENINGS) {
    it(`reads ${title}`, () => {
      expect(readOpening(entries)).toEqual(read);
    });
  }
});
