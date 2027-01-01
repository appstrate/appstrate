// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useStore } from "zustand";
import {
  changedInputValues,
  initialInputValues,
  inputChanges,
  withoutEmptied,
  type MessageInput,
} from "../../lib/agent-input";
import { useThreadDrafts } from "./thread-drafts";

const NO_VALUES: Record<string, unknown> = {};

/**
 * What the fields of `input` hold beside a message, and what the person sets there. `filled` is what
 * the forms fill in by themselves (a `const`), which no one set.
 */
export function useSettings(input: MessageInput | undefined) {
  const thread = useThreadDrafts();
  const settings = useStore(thread, (held) => held.settings);
  const [filled, setFilled] = useState(NO_VALUES);
  const locked_fields = input?.locked_fields ?? [];
  const start = { values: { ...filled, ...input?.values }, locked_fields };
  const values = initialInputValues(input, start, settings);
  const set = (next: Record<string, unknown>, byPerson: boolean) => {
    const changed = inputChanges(values, next);
    if (!byPerson) return setFilled((held) => ({ ...held, ...changed }));
    thread.setState({ settings: changedInputValues(input, start, { ...settings, ...changed }) });
  };
  const refill = () => thread.setState((held) => ({ settings: withoutEmptied(held.settings) }));
  return { settings, filled, values, set, refill };
}
