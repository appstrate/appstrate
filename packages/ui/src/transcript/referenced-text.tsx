// SPDX-License-Identifier: Apache-2.0

import { Fragment, type ComponentType } from "react";
import { ReferenceChip } from "../components/reference-chip.tsx";

/** A piece of a person's text, as `directiveSegments` (`@appstrate/shared-types`) cuts it. */
type Segment =
  | { kind: "text"; text: string }
  | { kind: "directive"; type: "skill" | "agent"; label: string; id: string };

/** A text a person wrote, the skills and the agents it names as chips. */
export function ReferencedText({
  segments,
  agentIcon: Icon,
}: {
  segments: readonly Segment[];
  /** `id`: the agent's prompt name. */
  agentIcon: ComponentType<{ id: string; label: string }>;
}) {
  return segments.map((segment, index) =>
    segment.kind === "text" ? (
      <Fragment key={index}>{segment.text}</Fragment>
    ) : (
      <ReferenceChip
        key={index}
        label={segment.label}
        icon={segment.type === "agent" ? <Icon id={segment.id} label={segment.label} /> : undefined}
      />
    ),
  );
}
