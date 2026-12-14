// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's per-user preferences, bound together by the host on sign-in and switch, and the one
 * the host's account page « Apparence » (`/account/appearance`) sets (following the turn's activity).
 */

import { bindActivityAutoOpenUser } from "./activity-auto-open-store.ts";
import { bindContextAllSpacesUser } from "./context-all-spaces-store.ts";
import { bindInlineRunModelUser } from "./inline-run-model-store.ts";

export {
  setActivityAutoOpenEnabled,
  useActivityAutoOpenEnabled,
} from "./activity-auto-open-store.ts";

export function bindChatPreferencesUser(userId: string | null): void {
  bindInlineRunModelUser(userId);
  bindContextAllSpacesUser(userId);
  bindActivityAutoOpenUser(userId);
}
