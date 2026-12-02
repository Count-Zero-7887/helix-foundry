import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { LOCAL } from "../../../shared/deployment";
import { ButtonLink } from "../../kit";
import { paths } from "../../paths";
import { useWorkspace } from "../../ui";
import { agentQueries } from "../agent/queries";
import type { LoadSelection } from "./load-selection";
import { useOntology } from "./scope";

export function useGraphAskMode() {
  const [params] = useSearchParams();
  return LOCAL && params.get("graph") === "1";
}

export function usePairedAskAvailable() {
  const { id, role, grantee } = useWorkspace();
  const owner = LOCAL && role === "owner" && !grantee;
  const runtime = useQuery({
    ...agentQueries.runtime(id),
    enabled: owner,
    refetchInterval: owner ? 15_000 : false,
  });
  const setting = runtime.data === "off" ? undefined : runtime.data;
  return (
    owner &&
    runtime.isSuccess &&
    !!setting?.codexConfirmedAt &&
    !!setting.codexAskAvailable
  );
}

/** A direct question of the selected graph even where /ask opens Founder. */
export function AskGraphLink({ selection }: { selection: LoadSelection }) {
  const { id } = useOntology();
  const paired = usePairedAskAvailable();
  const { choice } = selection;
  if (
    !paired ||
    choice.kind !== "load" ||
    !["ready", "partial"].includes(choice.load.status || "")
  )
    return null;
  return (
    <ButtonLink
      size="sm"
      to={selection.link(paths.ask(id, { graph: true, new: true }))}
    >
      Ask the graph
    </ButtonLink>
  );
}
