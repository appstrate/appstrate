// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { EXTERNAL_LINK_PROPS } from "./transcript-links.ts";

/** An image the model wrote, drawn as a link to it: nothing is fetched until the reader clicks. */
export function RemoteImageLink({
  src,
  alt,
  children,
}: {
  src?: string | undefined;
  alt?: string | undefined;
  children?: ReactNode;
}) {
  const label = alt?.trim() || src;
  if (!src) return <span>{label}</span>;
  return (
    <a href={src} {...EXTERNAL_LINK_PROPS}>
      {label}
      {children}
    </a>
  );
}
