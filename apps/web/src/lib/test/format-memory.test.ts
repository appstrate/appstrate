// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { formatMemoryMb } from "../format-memory";

// French separates the number from its unit with a narrow no-break space (U+202F).
describe("formatMemoryMb", () => {
  it("writes whole gigabytes in the language's unit", () => {
    expect(formatMemoryMb(1024, "fr")).toBe("1 Go");
    expect(formatMemoryMb(4096, "fr-FR")).toBe("4 Go");
    expect(formatMemoryMb(2048, "en")).toBe("2 GB");
  });

  it("falls back to megabytes when the size is not a multiple of 1024", () => {
    expect(formatMemoryMb(512, "fr")).toBe("512 Mo");
    expect(formatMemoryMb(1536, "en")).toBe("1,536 MB");
  });
});
