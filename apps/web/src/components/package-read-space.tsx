// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { ReadSpaceProvider } from "../hooks/read-space";
import { usePackageReadSpace } from "../hooks/use-package-read-space";
import { useAllSpaces } from "../hooks/use-scope";
import { NotFoundPage } from "./route-gate";
import { ResourceErrorState } from "./page-states";

/**
 * A package's page and everything under it read the package in the space `usePackageReadSpace`
 * derives: the address's, or under « Tous les espaces » the package's own. A package the reader
 * reads in no space is, for them, an address that does not exist.
 */
export function PackageReadSpace({
  type,
  pending,
  children,
}: {
  type: PackageType;
  /** The page's own skeleton, while the spaces holding the package load. */
  pending: ReactNode;
  children: ReactNode;
}) {
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const all = useAllSpaces();
  const read = usePackageReadSpace(type, scope && name ? `${scope}/${name}` : undefined);
  if (!all) return <>{children}</>;
  if (read.error) return <ResourceErrorState error={read.error} />;
  if (read.pending) return <>{pending}</>;
  if (!read.spaceId) return <NotFoundPage />;
  return <ReadSpaceProvider spaceId={read.spaceId}>{children}</ReadSpaceProvider>;
}
