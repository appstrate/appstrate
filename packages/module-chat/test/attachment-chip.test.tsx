// SPDX-License-Identifier: Apache-2.0

/**
 * What a stored file of the chat puts on the shared chip (`file-chip.test.tsx`): its image's
 * thumbnail or its type's icon.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FileAttachment } from "../src/ui/file-attachment.tsx";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";

describe("FileAttachment", () => {
  const render = (mime: string, src: string | null | undefined) =>
    renderToStaticMarkup(
      <ChatHostProvider value={testHost({ useFileImageSrc: () => src })}>
        <FileAttachment file={{ id: "f1", name: "a", mime }} />
      </ChatHostProvider>,
    );

  it("shows a stored image as the chip, its thumbnail in the media square", () => {
    // React 19 hoists a `<link rel="preload">` for the image ahead of the markup.
    const html = render("image/png", "blob:thumb");
    expect(html).toMatch(/<button[^>]*aria-label="file\.previewOf"[^]*src="blob:thumb"/);
    expect(html).toContain('src="blob:thumb"');
    expect(html).toContain("size-6");
    expect(html).toContain("file.previewOf");
  });

  it("holds the media square while the thumbnail loads", () => {
    const html = render("image/png", undefined);
    expect(html.startsWith("<button")).toBe(true);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg");
  });

  it("falls back to the image type's icon when the thumbnail cannot load", () => {
    const html = render("image/png", null);
    expect(html).not.toContain("<img");
    expect(html).toContain("lucide-file-image");
  });

  it("never reads a thumbnail for a non-image", () => {
    const html = render("application/pdf", "blob:thumb");
    expect(html).not.toContain("<img");
    expect(html).toContain("lucide-file-text");
  });
});
