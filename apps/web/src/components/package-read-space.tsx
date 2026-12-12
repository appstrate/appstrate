// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { ReadSpaceProvider } from "../hooks/read-space";
import { useReadSpaceRunSync } from "../hooks/use-global-run-sync";
import { usePackageReadSpace } from "../hooks/use-package-read-space";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { NotFoundPage } from "./route-gate";
import { ResourceErrorState } from "./page-states";

/**
 * A package's page and everything under it read the package in the space `usePackageReadSpace`
 * derives: the address's, or under « Tous les espaces » and on its sheet the package's own. A package the reader
 * reads in no space is, for them, an address that does not exist.
 */
export function PackageReadSpace({
  pending,
  children,
}: {
  /** The page's own skeleton, while the spaces holding the package load. */
  pending: ReactNode;
  children: ReactNode;
}) {
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const spanning = useSpansSpaces();
  const read = usePackageReadSpace(scope && name ? `${scope}/${name}` : undefined);
  // Called here, above the provider: `useCurrentSpaceId` must still see the address, not the read space.
  useReadSpaceRunSync(spanning ? read.spaceId : null);
  if (!spanning) return <>{children}</>;
  if (read.error) return <ResourceErrorState error={read.error} />;
  if (read.pending) return <>{pending}</>;
  if (!read.spaceId) return <NotFoundPage />;
  return <ReadSpaceProvider spaceId={read.spaceId}>{children}</ReadSpaceProvider>;
}
