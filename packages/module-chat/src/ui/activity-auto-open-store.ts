// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's choice to follow a turn's activity as it happens: on, the running turn's activity
 * group is open, its steps appearing one by one, and folds once the turn moves on; off (the
 * default), it stays folded on its status line. A run's own line is open in flight regardless.
 * Per user, on this device.
 */

import { LOCAL_STORAGE_KEYS, createLocalStore, flagCodec } from "@appstrate/ui/local-storage";

const flag = createLocalStore(LOCAL_STORAGE_KEYS.chatActivityAutoOpen, flagCodec(false));

export const bindActivityAutoOpenUser = flag.bind;
export const setActivityAutoOpenEnabled = (value: boolean) => flag.write(value);
export const useActivityAutoOpenEnabled = () => flag.useValue()[0];
