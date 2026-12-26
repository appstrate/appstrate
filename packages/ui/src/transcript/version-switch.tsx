// SPDX-License-Identifier: Apache-2.0

/**
 * « 1 / 2 » under a message that shares its place in the thread with others: the one before, the
 * one after. The host draws the one asked for and what followed it, the message staying where it was
 * on screen, then puts the focus back (`focusVersionStep`).
 */

import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "../components/button.tsx";
import { VERSION_STEP, type VersionStep } from "./version-step.ts";

export function VersionSwitch({
  ids,
  shown,
  labels,
  disabled = false,
  busy = false,
  onShow,
}: {
  /** The messages of this place, in their order. */
  ids: readonly string[];
  shown: string;
  labels: Record<VersionStep, string> & { position: (at: number, total: number) => string };
  disabled?: boolean;
  /** Another is on its way: the pressed button keeps its focus, and does nothing. */
  busy?: boolean;
  onShow: (id: string, step: VersionStep, button: HTMLElement) => void;
}) {
  const at = ids.indexOf(shown);
  const step = (name: VersionStep, to: string | undefined) => (
    <Button
      {...{ [VERSION_STEP]: name }}
      type="button"
      variant="ghost"
      size="icon-sm"
      className="desktop-pointer:size-7 size-11"
      aria-label={labels[name]}
      disabled={to === undefined || disabled}
      aria-disabled={busy || undefined}
      onClick={(event) => {
        if (to !== undefined && !busy) onShow(to, name, event.currentTarget);
      }}
    >
      {name === "previous" ? <ChevronLeftIcon /> : <ChevronRightIcon />}
    </Button>
  );
  return (
    <div
      role="group"
      aria-label={labels.position(at + 1, ids.length)}
      data-testid="version-switch"
      className="text-muted-foreground flex shrink-0 items-center text-xs"
    >
      {step("previous", ids[at - 1])}
      <span className="tabular-nums" aria-hidden>{`${at + 1} / ${ids.length}`}</span>
      {step("next", ids[at + 1])}
    </div>
  );
}
