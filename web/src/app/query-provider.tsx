"use client";

import type { ReactNode } from "react";
import { WorkspaceProvider } from "@best/workspace/session";
import { getBrowserClients } from "../lib/clients";

export { useSession } from "@best/workspace/session";

export default function QueryProvider({ children }: { children: ReactNode }) {
  return (
    <WorkspaceProvider clients={getBrowserClients()}>
      {children}
    </WorkspaceProvider>
  );
}
