// SPDX-License-Identifier: Apache-2.0

import { createElement } from "react";
import type { AgentGlyph } from "@appstrate/ui/transcript/subject-glyph";
import { subjectName } from "@appstrate/ui/transcript/tool-presentation";
import { KnownAgentIcon } from "./known-agent-icon";

/** An agent a call of a run acted on, by its tile. */
export const agentGlyph: AgentGlyph = (subject, className) =>
  createElement(KnownAgentIcon, { packageId: subject.id, label: subjectName(subject), className });
