// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { UploadIcon } from "lucide-react";
import { cn } from "../cn.ts";
import type { Composer } from "./use-composer.ts";
import { useFileDrop } from "./use-file-drop.ts";

/** A whole conversation, whose dropped files go to its box: `attach` is that of its composer. */
export function ComposerDropArea({
  attach,
  label,
  className,
  children,
  ...props
}: ComponentProps<"div"> & {
  attach: Composer["attach"];
  /** Said over it while files are. */
  label: string;
}) {
  const { over, area } = useFileDrop(attach);
  return (
    <div data-testid="chat-dropzone" {...props} {...area} className={cn("relative", className)}>
      {children}
      {/* The veil keeps the conversation from showing through. */}
      <div
        aria-hidden
        className={cn(
          "bg-canvas/90 duration-base ease-surface pointer-events-none absolute inset-0 z-20 p-3 opacity-0 transition-opacity",
          over && "opacity-100",
        )}
      >
        <div className="border-primary bg-primary/5 flex h-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed text-center">
          <UploadIcon className="text-primary size-6" />
          <p className="text-sm font-medium">{label}</p>
        </div>
      </div>
    </div>
  );
}
