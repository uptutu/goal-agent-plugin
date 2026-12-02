import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";

import { projectListRpc, projectSelectRpc } from "../shared/project-rpc";
import type { ProjectConfig, ProjectSummary } from "../shared/project";

export type ProjectSelection = {
  projects: ProjectSummary[];
  selectedScope: string | null;
  selectProject: (scope: string | null) => void;
  project: ProjectSummary | null;
  config: ProjectConfig | null;
  revision: string | null;
  listPending: boolean;
  listError: string | null;
  selectPending: boolean;
  selectError: string | null;
  reloadProjects: () => void;
};

export type SelectionState = {
  selectedScope: string | null;
  selection: { project: ProjectSummary; config: ProjectConfig; revision: string } | null;
  pendingScope: string | null;
  selectError: string | null;
  requestId: number;
};

export type SelectionStore = {
  state: SelectionState;
  listeners: Set<() => void>;
};

const stores = new WeakMap<QueryClient, SelectionStore>();

export function createProjectSelectionStore(): SelectionStore {
  return {
    state: { selectedScope: null, selection: null, pendingScope: null, selectError: null, requestId: 0 },
    listeners: new Set(),
  };
}

function storeFor(client: QueryClient): SelectionStore {
  let store = stores.get(client);
  if (!store) {
    store = createProjectSelectionStore();
    stores.set(client, store);
  }
  return store;
}

function publish(store: SelectionStore, next: SelectionState): void {
  store.state = next;
  for (const listener of store.listeners) listener();
}

function subscribe(store: SelectionStore, listener: () => void): () => void {
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
}

export function shouldSelectProject(state: SelectionState, scope: string | null): boolean {
  if (scope === null) return state.selectedScope !== null;
  return scope !== state.selectedScope || (!state.pendingScope && (!state.selection || state.selectError !== null));
}

export function beginProjectSelection(state: SelectionState, scope: string | null): SelectionState | null {
  if (!shouldSelectProject(state, scope)) return null;
  return {
    selectedScope: scope,
    selection: null,
    pendingScope: scope,
    selectError: null,
    requestId: state.requestId + 1,
  };
}

export function resolveProjectSelection(
  state: SelectionState,
  requestId: number,
  scope: string,
  result: NonNullable<SelectionState["selection"]>,
): SelectionState {
  if (state.requestId !== requestId || state.selectedScope !== scope || result.project.scope !== scope) return state;
  return { ...state, selection: result, pendingScope: null, selectError: null };
}

export function rejectProjectSelection(state: SelectionState, requestId: number, scope: string, error: unknown): SelectionState | null {
  if (state.requestId !== requestId || state.selectedScope !== scope) return null;
  return { ...state, pendingScope: null, selectError: String(error) };
}

export function useProjectSelection(): ProjectSelection {
  const listRpc = useRpc(projectListRpc);
  const selectRpc = useRpc(projectSelectRpc);
  const client = useQueryClient();
  const toast = useToast();
  const store = storeFor(client);
  const current = useSyncExternalStore(
    (listener) => subscribe(store, listener),
    () => store.state,
    () => store.state,
  );

  const list = useQuery({
    queryKey: ["goal-agent", "projects"],
    queryFn: () => listRpc({}),
    refetchInterval: 30_000,
  });

  const selectProject = useCallback((scope: string | null) => {
    const next = beginProjectSelection(store.state, scope);
    if (!next) return;
    publish(store, next);
    const requestId = next.requestId;
    void client.invalidateQueries({ queryKey: ["goal-agent", "snapshot"] });
    if (!scope) return;

    void selectRpc({ workspaceId: scope }).then((result) => {
      const resolved = resolveProjectSelection(store.state, requestId, scope, result);
      if (resolved !== store.state) publish(store, resolved);
    }).catch((error: unknown) => {
      const rejected = rejectProjectSelection(store.state, requestId, scope, error);
      if (!rejected) return;
      publish(store, rejected);
      toast.error(rejected.selectError ?? String(error));
    });
  }, [client, selectRpc, store, toast]);

  return {
    projects: list.data?.projects ?? [],
    selectedScope: current.selectedScope,
    selectProject,
    project: current.selection?.project ?? null,
    config: current.selection?.config ?? null,
    revision: current.selection?.revision ?? null,
    listPending: list.isPending,
    listError: list.isError ? String(list.error) : null,
    selectPending: current.pendingScope !== null,
    selectError: current.selectError,
    reloadProjects: () => {
      void client.invalidateQueries({ queryKey: ["goal-agent", "projects"] });
    },
  };
}
