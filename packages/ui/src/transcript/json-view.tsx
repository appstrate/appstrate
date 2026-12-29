// SPDX-License-Identifier: Apache-2.0

/**
 * Raw block with a copy button. Tool input/output, and the text a model was given, is technical
 * data — showing it verbatim in monospace is clearer (and more honest) than a parsed field table
 * or a formatted page, and guarantees every field is present.
 */

import { cn } from "../cn.ts";
import { CopyButton } from "../components/copy-button.tsx";

export function JsonView({
  value,
  className,
}: {
  value: unknown;
  /** Of the block, which scrolls inside a height it is given. */
  className?: string;
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <div className="relative">
      <CopyButton value={text} className="bg-muted absolute top-1 right-1" />
      <pre
        className={cn(
          "bg-muted overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap",
          className,
        )}
      >
        {/* The button's room, which the first lines alone go around. */}
        <span aria-hidden className="desktop-pointer:size-5 float-right size-9" />
        {text}
      </pre>
    </div>
  );
}
