// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, type ReactNode } from "react";
import { EXTERNAL_LINK_PROPS } from "./transcript-links.ts";

/** Set by a markdown link around its content: a link inside it would nest `<a>` in `<a>`. */
const InsideLinkContext = createContext(false);

/** The content of a markdown link: an image in it is drawn as its text, the link around it stays. */
export function LinkContent({ children }: { children?: ReactNode }) {
  return <InsideLinkContext value={true}>{children}</InsideLinkContext>;
}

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
  const insideLink = useContext(InsideLinkContext);
  const label = alt?.trim() || src;
  if (!src || insideLink) {
    return (
      <span>
        {label}
        {children}
      </span>
    );
  }
  return (
    <a href={src} {...EXTERNAL_LINK_PROPS}>
      {label}
      {children}
    </a>
  );
}
