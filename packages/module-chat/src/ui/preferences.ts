// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's per-user preferences, bound together by the host on sign-in and switch, and the one
 * the host's Preferences dialog sets (following the turn's activity).
 */

import { bindActivityAutoOpenUser } from "./activity-auto-open-store.ts";
import { bindContextAllSpacesUser } from "./context-all-spaces-store.ts";
import { bindInlineRunModelUser } from "./inline-run-model-store.ts";
import { bindPackageAuthoringUser } from "./package-authoring-store.ts";

export {
  setActivityAutoOpenEnabled,
  useActivityAutoOpenEnabled,
} from "./activity-auto-open-store.ts";

export function bindChatPreferencesUser(userId: string | null): void {
  bindPackageAuthoringUser(userId);
  bindInlineRunModelUser(userId);
  bindContextAllSpacesUser(userId);
  bindActivityAutoOpenUser(userId);
}
