// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import {
  useQueryClient,
  type FetchQueryOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useSpaceAction } from "./use-space-action";

/** A read made before entering a space; resolves to the call that puts its answer back once there. */
type SpaceRead = (qc: QueryClient) => Promise<() => void>;

/** `options` read now, its answer put back on its key once the space is entered. */
export function spaceRead<T, E, K extends QueryKey>(
  options: FetchQueryOptions<T, E, T, K> & { queryKey: K },
): SpaceRead {
  const key: QueryKey = options.queryKey;
  return async (qc) => {
    const data: T = await qc.fetchQuery(options);
    return () => qc.setQueryData<T>(key, data);
  };
}

/**
 * `useSpaceAction` among `spaceIds` where `permission` holds, in the page's space.
 * Acting in a space other than the working one makes `readsIn(spaceId)` from that space first and
 * puts them on their keys before the act, so what the act opens there holds that space's data
 * without waiting. A failed read reports itself and acts nothing. `entering` while it reads.
 */
export function useSpaceEntry(
  permission: string,
  spaceIds: readonly string[],
  readsIn: (spaceId: string) => readonly SpaceRead[],
) {
  const { t } = useTranslation("common");
  const qc = useQueryClient();
  const [entering, setEntering] = useState(false);
  const action = useSpaceAction({ permission }, spaceIds, {
    prepare: async (spaceId, act) => {
      setEntering(true);
      try {
        const seeds = await Promise.all(readsIn(spaceId).map((read) => read(qc)));
        return (target) => {
          for (const seed of seeds) seed();
          act(target);
        };
      } catch (error) {
        toast.error(t("error.generic"));
        throw error;
      } finally {
        setEntering(false);
      }
    },
  });
  return { ...action, entering };
}
