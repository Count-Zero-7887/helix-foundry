import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";
import { LOCAL } from "../../../shared/deployment";
import { Select } from "../../kit";
import { paths } from "../../paths";
import { useWorkspace } from "../../ui";
import { agentQueries } from "../agent/queries";
import { useAiConfigured } from "../workspace/ai-gate";

import type { GenerateSources } from "./model";

type NamedSource = { id: string; name?: string };

type DraftRuntime = "workspace" | "codex";

// The selection belongs to this submission. It never writes the workspace
// provider, the Founder runtime, or a preference for the next generation.
export function useDraftRuntime(
  sources: GenerateSources | null | undefined,
  connectors?: NamedSource[],
  sets?: NamedSource[],
) {
  const { id, role } = useWorkspace();
  const workspaceReady = useAiConfigured();
  const { pathname } = useLocation();
  const page = JSON.stringify([id, pathname]);
  const [choice, setChoice] = useState({
    page,
    value: "workspace" as DraftRuntime,
  });
  const selection = choice.page === page ? choice.value : "workspace";
  const [accepted, setAccepted] = useState<string | null>(null);
  const named = (kind: string, sourceId: string, list?: NamedSource[]) => ({
    kind,
    id: sourceId,
    name: list?.find((x) => x.id === sourceId)?.name || sourceId,
  });
  const selected = [
    ...(sources?.connectorIds || []).map((sourceId) =>
      named("Connection", sourceId, connectors),
    ),
    ...(sources?.eventSources || []).map((pick) =>
      named(
        pick.mode === "FOUNDRY_EVENT_SOURCE_MODE_EXTRACTION"
          ? "API source (document extraction)"
          : "API source (table mappings)",
        pick.connectorId!,
        connectors,
      ),
    ),
    ...(sources?.documentSetIds || []).map((sourceId) =>
      named("Document set", sourceId, sets),
    ),
  ];
  const scope = JSON.stringify([page, selected]);
  // Reset even if the user changes the sources, then restores a previous set.
  useEffect(() => setAccepted(null), [scope]);
  const select = (value: DraftRuntime) => {
    setAccepted(null);
    setChoice({ page, value });
  };

  const localOwner = LOCAL && role === "owner";
  const runtime = useQuery({
    ...agentQueries.runtime(id),
    enabled: localOwner,
    refetchInterval: localOwner ? 15_000 : false,
  });
  const setting = runtime.data === "off" ? undefined : runtime.data;
  const available =
    localOwner && !!setting?.codexConfirmedAt && !!setting?.codexDraftAvailable;
  const codex = selection === "codex";
  return {
    request: codex ? { draftRuntime: "codex" as const } : {},
    blocked: codex && (!available || !selected.length || accepted !== scope),
    workspaceGate: codex ? true : workspaceReady,
    picker:
      localOwner && runtime.data !== "off" ? (
        <div className="on-stack">
          <label>
            Draft model
            <Select<DraftRuntime>
              label="Draft model"
              value={selection}
              onChange={select}
              options={[
                { value: "workspace", label: "Workspace default" },
                {
                  value: "codex",
                  label: "ChatGPT via paired helper",
                  disabled: !available,
                },
              ]}
            />
          </label>
          {codex && (
            <>
              <p className="on-muted">
                Generating sends the goal and the sources you selected to
                ChatGPT. This can include table names, fields and rows, file
                names and document text. ChatGPT also receives the draft and any
                answers you provide during this run.
              </p>
              <div>
                <strong>Selected sources ({selected.length})</strong>
                <ul>
                  {selected.map((source) => (
                    <li key={source.kind + source.id}>
                      {source.kind} · {source.name}
                      {selected.some(
                        (other) =>
                          other !== source &&
                          other.name === source.name &&
                          other.kind === source.kind,
                      )
                        ? ` (${source.id})`
                        : ""}
                    </li>
                  ))}
                </ul>
                <label>
                  <input
                    type="checkbox"
                    checked={accepted === scope}
                    disabled={!available || !selected.length}
                    onChange={(event) =>
                      setAccepted(event.target.checked ? scope : null)
                    }
                  />{" "}
                  Send these sources to ChatGPT for this draft
                </label>
              </div>
            </>
          )}
          {!available && !runtime.isPending && (
            <p className="on-muted">
              ChatGPT drafting requires Codex consent and an online helper that
              supports ontology generation.{" "}
              <Link to={paths.settings("ai")}>AI settings</Link>
            </p>
          )}
        </div>
      ) : null,
  };
}
