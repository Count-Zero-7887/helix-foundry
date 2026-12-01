import { connection } from "next/server";
import { LOCAL } from "@/shared/deployment";
import { generationTableLimit } from "@/shared/ontology-limits";
import { ClientOnly } from "./client";

// Every path but / (../page.tsx, a redirect) that is not a route handler (/auth,
// /login/callback, /papi) is the single-page app; react-router owns the URL
// from here. Hosted paths are rendered once, the first time they are asked for.
export function generateStaticParams() {
  return [];
}

export default async function Page() {
  // Local images are built before the install supplies its API configuration.
  if (LOCAL) await connection();
  const maxTables = generationTableLimit(
    LOCAL,
    process.env.HELIX_FOUNDRY__ONTOLOGY__MAX_TABLES,
  );
  return <ClientOnly maxTables={maxTables} />;
}
