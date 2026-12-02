import { describe, expect, it } from "vitest";

import {
  beginProjectSelection,
  createProjectSelectionStore,
  rejectProjectSelection,
  resolveProjectSelection,
  shouldSelectProject,
} from "./use-project-selection";

const selected = {
  selectedScope: "project:v1:one",
  selection: { project: {} as never, config: {} as never, revision: "r1" },
  pendingScope: null,
  selectError: null,
  requestId: 1,
};

describe("project selection retry decisions", () => {
  it("does not reselect the already bound Project", () => {
    expect(shouldSelectProject(selected, selected.selectedScope)).toBe(false);
  });

  it("retries a same-Project selection after binding failed", () => {
    expect(shouldSelectProject({ ...selected, selection: null, selectError: "offline" }, selected.selectedScope)).toBe(true);
  });

  it("does not queue duplicate requests while the Project is binding", () => {
    expect(shouldSelectProject({ ...selected, selection: null, pendingScope: selected.selectedScope }, selected.selectedScope)).toBe(false);
  });

  it("clears an existing selection and invalidates any earlier request", () => {
    expect(shouldSelectProject(selected, null)).toBe(true);
    expect(shouldSelectProject({ ...selected, selectedScope: null, selection: null, requestId: 2 }, selected.selectedScope)).toBe(true);
  });

  it("isolates selected Projects in separate host query clients", () => {
    const firstHost = createProjectSelectionStore();
    const secondHost = createProjectSelectionStore();
    const firstHostState = beginProjectSelection(firstHost.state, "project:v1:one");
    expect(firstHostState?.selectedScope).toBe("project:v1:one");
    expect(secondHost.state.selectedScope).toBeNull();
  });

  it("ignores an older binding result after a newer Project was selected", () => {
    const selectingFirst = beginProjectSelection(selected, "project:v1:first")!;
    const selectingSecond = beginProjectSelection(selectingFirst, "project:v1:second")!;
    const staleResult = {
      project: { scope: "project:v1:first" } as never,
      config: {} as never,
      revision: "old",
    };
    const currentResult = {
      project: { scope: "project:v1:second" } as never,
      config: {} as never,
      revision: "new",
    };

    expect(resolveProjectSelection(selectingSecond, selectingFirst.requestId, "project:v1:first", staleResult)).toBe(selectingSecond);
    expect(resolveProjectSelection(selectingSecond, selectingSecond.requestId, "project:v1:second", currentResult)).toMatchObject({
      selectedScope: "project:v1:second",
      selection: currentResult,
      pendingScope: null,
    });
  });

  it("ignores stale errors and makes the current failed Project selectable again", () => {
    const selectingFirst = beginProjectSelection(selected, "project:v1:first")!;
    const selectingSecond = beginProjectSelection(selectingFirst, "project:v1:second")!;
    expect(rejectProjectSelection(selectingSecond, selectingFirst.requestId, "project:v1:first", new Error("old error"))).toBeNull();

    const failed = rejectProjectSelection(selectingSecond, selectingSecond.requestId, "project:v1:second", new Error("offline"))!;
    expect(failed.selectError).toBe("Error: offline");
    expect(shouldSelectProject(failed, "project:v1:second")).toBe(true);
  });
});
