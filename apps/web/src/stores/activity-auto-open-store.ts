// SPDX-License-Identifier: Apache-2.0

import { bindActivityAutoOpenUser } from "@appstrate/ui/transcript/activity-auto-open";
import { authStore } from "./auth-store";

/**
 * Following the work as it happens is a preference of the signed-in user, read wherever a
 * transcript is drawn (the chat, a run's Journal). Bound for as long as the module lives, loaded
 * with the app (`main.tsx`), so no page ever reads the unbound default.
 */
bindActivityAutoOpenUser(authStore.getState().user?.id ?? null);
authStore.subscribe((state) => bindActivityAutoOpenUser(state.user?.id ?? null));
