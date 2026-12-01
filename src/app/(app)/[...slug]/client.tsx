"use client";

import dynamic from "next/dynamic";
import { GenerationTableLimit } from "@/web/areas/ontology/table-limit";

// The app runs in the browser only: no server rendering, as in helix-foundry.
const FoundryApp = dynamic(() => import("@/web/main"), { ssr: false });

export function ClientOnly({ maxTables }: { maxTables: number }) {
  return (
    <GenerationTableLimit.Provider value={maxTables}>
      <FoundryApp />
    </GenerationTableLimit.Provider>
  );
}
