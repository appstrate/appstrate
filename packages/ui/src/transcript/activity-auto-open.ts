// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's choice to follow work as it happens, wherever a transcript is drawn (a chat reply, a
 * run's Journal, a run nested in either): on, what is running is open (the activity group the
 * transcript is on, its steps appearing one by one, and a run in flight) and folds once the work
 * moves on; off (the default), it stays folded on its status line. What the reader opened or
 * closed stays as they left it either way. Per user, on this device: the app binds the user.
 */

import { LOCAL_STORAGE_KEYS, createLocalStore, flagCodec } from "../local-storage.ts";

const flag = createLocalStore(LOCAL_STORAGE_KEYS.activityAutoOpen, flagCodec(false));

export const bindActivityAutoOpenUser = flag.bind;
export const setActivityAutoOpenEnabled = (value: boolean) => flag.write(value);
export const useActivityAutoOpenEnabled = () => flag.useValue()[0];
