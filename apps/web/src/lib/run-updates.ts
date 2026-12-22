// SPDX-License-Identifier: Apache-2.0

/** The organization stream's `run_update` frames (`useGlobalRunSync`), for the runs a chat launched. */

import type { FollowRuns, RunFollower } from "@appstrate/module-chat/ui";
import type { RunUpdateEvent } from "@appstrate/shared-types";

const followers = new Set<RunFollower>();

export const followRunUpdates: FollowRuns = (follower) => {
  followers.add(follower);
  return () => void followers.delete(follower);
};

export function publishRunUpdate(update: RunUpdateEvent): void {
  for (const follower of followers) follower.onUpdate(update);
}

export function publishRunStreamOpen(): void {
  for (const follower of followers) follower.onOpen();
}
