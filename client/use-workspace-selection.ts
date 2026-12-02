import { useCallback, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";

import { workspaceListRpc, workspaceSelectRpc } from "../shared/workspace-rpc";
import type { WorkspaceConfig, WorkspaceSummary } from "../shared/workspace";

/** What `useWorkspaceSelection` exposes to screens (brief: plus the loading/error state the picker needs). */
export type WorkspaceSelection = {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string | null;
  selectWorkspace: (workspaceId: string | null) => void;
  workspace: WorkspaceSummary | null;
  config: WorkspaceConfig | null;
  revision: string | null;
  listPending: boolean;
  listError: string | null;
  selectPending: boolean;
  selectError: string | null;
  reloadWorkspaces: () => void;
};

type SelectionState = {
  selectedWorkspaceId: string | null;
  selection: { workspace: WorkspaceSummary; config: WorkspaceConfig; revision: string } | null;
};

// GoalAgentScreen and RsiScreen each run their own hook instance, but they are separate
// screens over one plugin, so the selection must live outside React to keep both on the
// same Workspace (and therefore the same snapshot query key).
let selectionState: SelectionState = { selectedWorkspaceId: null, selection: null };
const listeners = new Set<() => void>();

function publish(next: SelectionState): void {
  selectionState = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Loads the Workspace list, calls `workspaceSelectRpc` when a Workspace is picked, and exposes
 * `{ workspaces, selectedWorkspaceId, selectWorkspace, workspace, config, revision }`.
 *
 * `selectedWorkspaceId` starts null and `selectWorkspace(null)` clears the selection. Phase 4
 * removed the unscoped snapshot, so null is *no scope* — screens render a "select a workspace"
 * state rather than a global read.
 */
export function useWorkspaceSelection(): WorkspaceSelection {
  const listRpc = useRpc(workspaceListRpc);
  const selectRpc = useRpc(workspaceSelectRpc);
  const client = useQueryClient();
  const toast = useToast();
  const current = useSyncExternalStore(subscribe, () => selectionState, () => selectionState);

  const list = useQuery({
    queryKey: ["goal-agent", "workspaces"],
    queryFn: () => listRpc({}),
    refetchInterval: 30_000,
  });

  const select = useMutation({
    mutationFn: (workspaceId: string) => selectRpc({ workspaceId }),
    onSuccess: (result) => {
      // A slow select must never clobber a newer pick: only apply if still current.
      if (selectionState.selectedWorkspaceId !== result.workspace.workspaceId) return;
      publish({ selectedWorkspaceId: result.workspace.workspaceId, selection: result });
    },
    onError: (error) => toast.error(String(error)),
  });

  const selectWorkspace = useCallback((workspaceId: string | null) => {
    if (workspaceId === selectionState.selectedWorkspaceId) return;
    publish({ selectedWorkspaceId: workspaceId, selection: null });
    // Snapshot queries are keyed by workspaceId; invalidate so the new scope loads now.
    void client.invalidateQueries({ queryKey: ["goal-agent", "snapshot"] });
    if (workspaceId) select.mutate(workspaceId);
  }, [client, select]);

  return {
    workspaces: list.data?.workspaces ?? [],
    selectedWorkspaceId: current.selectedWorkspaceId,
    selectWorkspace,
    workspace: current.selection?.workspace ?? null,
    config: current.selection?.config ?? null,
    revision: current.selection?.revision ?? null,
    listPending: list.isPending,
    listError: list.isError ? String(list.error) : null,
    selectPending: select.isPending,
    selectError: select.isError ? String(select.error) : null,
    reloadWorkspaces: () => {
      void client.invalidateQueries({ queryKey: ["goal-agent", "workspaces"] });
    },
  };
}
