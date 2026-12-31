// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useStore } from "zustand";
import { changedInputValues, initialInputValues, type MessageInput } from "../../lib/agent-input";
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
    if (!byPerson) {
      const more = changedInputValues(input, { values, locked_fields }, next);
      return setFilled((held) => ({ ...held, ...more }));
    }
    const emptied = Object.fromEntries(Object.keys(values).map((key) => [key, undefined]));
    thread.setState({ settings: changedInputValues(input, start, { ...emptied, ...next }) });
  };
  /** Gives an emptied field its value back: it is what a launch would use. */
  const refill = () =>
    thread.setState((held) => ({
      settings: Object.fromEntries(
        Object.entries(held.settings).filter(([, value]) => value !== undefined),
      ),
    }));
  return { settings, filled, values, set, refill };
}
