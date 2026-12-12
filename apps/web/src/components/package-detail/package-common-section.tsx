// SPDX-License-Identifier: Apache-2.0

/** The Paramètres sections every package has: files tree and versions. */
import type { ComponentProps } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { PackageFilesView } from "../package-files/package-files-view";
import type { PackageCommonSectionId } from "../../lib/settings-section-href";
import { PackageVersionsSection } from "./package-versions-section";

export type PackageVersionsProps = Omit<
  ComponentProps<typeof PackageVersionsSection>,
  "type" | "packageId"
>;

export function PackageCommonSection({
  section,
  type,
  packageId,
  file,
  version,
  editable,
  versions,
}: {
  section: PackageCommonSectionId;
  type: PackageType;
  packageId: string;
  /** The file the tree opens on. */
  file: string | undefined;
  /** A pinned version being read. */
  version?: string;
  /** The reader may write the package: its files and manifest are edited in the explorer. */
  editable: boolean;
  versions: PackageVersionsProps;
}) {
  if (section === "versions") {
    return <PackageVersionsSection type={type} packageId={packageId} {...versions} />;
  }
  return (
    <PackageFilesView
      key={file}
      type={type}
      packageId={packageId}
      initialVersion={version}
      initialPath={file}
      editable={editable}
    />
  );
}
