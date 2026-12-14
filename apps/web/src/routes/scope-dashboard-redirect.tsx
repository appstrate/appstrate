// SPDX-License-Identifier: Apache-2.0

import { Navigate } from "react-router-dom";
import { useStudioPath } from "../hooks/use-scope";

/** The bare scope (`/o/:org/s/:space`) opens its dashboard, an address built absolute (spec §5.1). */
export function ScopeDashboardRedirect() {
  const studio = useStudioPath();
  return <Navigate to={studio("dashboard")} replace />;
}
