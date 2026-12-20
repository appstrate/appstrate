// SPDX-License-Identifier: Apache-2.0

/** The chat's per-user preferences, bound together by the host on sign-in and switch. */

import { bindContextAllSpacesUser } from "./context-all-spaces-store.ts";
import { bindInlineRunModelUser } from "./inline-run-model-store.ts";

export function bindChatPreferencesUser(userId: string | null): void {
  bindInlineRunModelUser(userId);
  bindContextAllSpacesUser(userId);
}
