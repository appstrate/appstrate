// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { Textarea } from "../components/textarea.tsx";
import { isSendKey } from "./send-key.ts";

/** The text of a message, where nothing replaces its field. */
export function MessageField({
  onChange,
  onEnter,
  ...props
}: Omit<ComponentProps<typeof Textarea>, "onChange" | "onKeyDown"> & {
  value: string;
  onChange: (text: string) => void;
  /** Absent, Enter breaks a line. */
  onEnter?: () => void;
}) {
  return (
    <Textarea
      {...props}
      enterKeyHint={onEnter && "send"}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (!onEnter || !isSendKey(event.nativeEvent)) return;
        event.preventDefault();
        onEnter();
      }}
    />
  );
}
