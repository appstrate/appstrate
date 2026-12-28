// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FileChip } from "../src/components/file-chip.tsx";

describe("FileChip", () => {
  it("is the button itself when it opens a file and carries nothing after the name", () => {
    const html = renderToStaticMarkup(
      <FileChip name="a.csv" mime="text/csv" action={{ label: "Preview", onActivate: () => {} }} />,
    );
    expect(html.startsWith("<button")).toBe(true);
    expect(html).toContain("lucide-file-spreadsheet");
  });

  it("falls back to the neutral file icon without a mime", () => {
    const html = renderToStaticMarkup(<FileChip name="a" />);
    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("lucide-file");
  });
});
