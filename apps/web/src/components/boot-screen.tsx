// SPDX-License-Identifier: Apache-2.0

import { Spinner } from "@appstrate/ui/components/spinner";

/** The one boot placeholder every gate renders, so a visitor sees a single uninterrupted spinner. */
export function BootScreen() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <Spinner />
    </div>
  );
}
