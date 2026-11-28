// SPDX-License-Identifier: Apache-2.0

/** The organization's model configurations; a write rereads every model path. */

import type { MutationMeta } from "@tanstack/react-query";
import { $api } from "../api/client";
import type { ModelConfigInfo } from "../lib/model-configs";
import { MODEL_CACHE_PATHS } from "../lib/query-keys";
import { useInvalidatePaths } from "./use-invalidate-paths";
import { useOrgOnlyScope } from "./use-org-scope";

export type { ModelConfigInfo };

/** `models:read`, like the models list. */
export function useModelConfigs() {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/model-configs",
    { params: { header: scope.header } },
    { enabled: scope.enabled, select: (e) => e.data },
  );
}

/** `meta`: the creation dialog shows its refusal (`model_config_exists`) itself. */
export function useCreateModelConfig(meta?: MutationMeta) {
  const invalidate = useInvalidatePaths(...MODEL_CACHE_PATHS);
  return $api.useMutation("post", "/api/model-configs", { meta, onSuccess: invalidate });
}

/** `meta`: the endpoint and side dialogs show their refusal inline; a rename goes through the toast. */
export function useUpdateModelConfig(meta?: MutationMeta) {
  const invalidate = useInvalidatePaths(...MODEL_CACHE_PATHS);
  return $api.useMutation("patch", "/api/model-configs/{id}", { meta, onSuccess: invalidate });
}

export function useDeleteModelConfig() {
  const invalidate = useInvalidatePaths(...MODEL_CACHE_PATHS);
  return $api.useMutation("delete", "/api/model-configs/{id}", { onSuccess: invalidate });
}
