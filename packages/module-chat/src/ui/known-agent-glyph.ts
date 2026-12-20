// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import type { AgentGlyph } from "@appstrate/ui/transcript/subject-glyph";
import { subjectName } from "@appstrate/ui/transcript/tool-presentation";
import { KnownAgentGlyph } from "./agent-glyph.tsx";

/** An agent subject drawn by its tile, when the commands query knows it. */
export const knownAgentGlyph: AgentGlyph = (subject, className) =>
  React.createElement(KnownAgentGlyph, {
    agentRef: { packageId: subject.id },
    label: subjectName(subject),
    className,
  });
