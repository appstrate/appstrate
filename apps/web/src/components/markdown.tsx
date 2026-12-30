// SPDX-License-Identifier: Apache-2.0

import { Suspense } from "react";
import { chunkComponent } from "../lib/lazy-chunk";
import { markdownChunk } from "./markdown-chunk";

// While the chunk loads we render the raw text (same content, unformatted) to avoid any layout flash.
const MarkdownImpl = chunkComponent(markdownChunk, (module) => module.Markdown);

interface MarkdownProps {
  children: string;
  className?: string;
  /** Package previews must not fetch images or offer author-controlled navigation. */
  inert?: boolean;
  /** Text a model wrote: no image is fetched, it is drawn as a link to it. */
  noRemoteImages?: boolean;
  /** The prose classes, in place of the app's small prose. */
  prose?: string;
}

export function Markdown({
  children,
  className,
  inert,
  noRemoteImages,
  prose = "prose prose-sm max-w-none",
}: MarkdownProps) {
  return (
    <Suspense
      fallback={
        <div className={`${prose} ${className ?? ""}`}>
          <p>{children}</p>
        </div>
      }
    >
      <MarkdownImpl
        className={className}
        inert={inert}
        noRemoteImages={noRemoteImages}
        prose={prose}
      >
        {children}
      </MarkdownImpl>
    </Suspense>
  );
}
