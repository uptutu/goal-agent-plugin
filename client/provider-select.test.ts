import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSelect, readProviderCatalog } from "./provider-select";

const runtime = vi.hoisted(() => ({
  query: vi.fn(),
  invalidate: vi.fn(),
  subscribe: vi.fn(),
  waitForReady: vi.fn(),
  cleanup: undefined as undefined | (() => void),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: unknown) => runtime.query(options),
  useQueryClient: () => ({ invalidateQueries: runtime.invalidate }),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ providers: { subscribe: runtime.subscribe, waitForReady: runtime.waitForReady } }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ SettingsSelect: () => null }));
vi.mock("./messages", () => ({
  useMessages: () => ({ t: (key: string, values?: { value?: string }) => `${key}${values?.value ? `:${values.value}` : ""}` }),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (effect: () => (() => void)) => { runtime.cleanup = effect(); },
}));

type SelectProps = {
  value: string;
  options: { value: string; label: string }[];
  onValueChange: (value: string) => void;
};

function render(value: string, onValueChange = vi.fn(), cwd = "/repo") {
  const element = ProviderSelect({ label: "Agent", value, onValueChange, cwd, inherit: true });
  if (!isValidElement<SelectProps>(element)) throw new Error("Expected a SettingsSelect");
  return element.props;
}

beforeEach(() => {
  vi.clearAllMocks();
  runtime.query.mockReturnValue({
    data: { entries: [
      { provider: "my-agent", label: "My agent", status: "ready", enabled: true, models: [{ id: "family/model", label: "Model" }] },
      { provider: "disabled", status: "ready", enabled: false, models: [{ id: "one", label: "One" }] },
      { provider: "loading", status: "loading", enabled: true, models: [{ id: "one", label: "One" }] },
    ] },
    isError: false,
    isPending: false,
  });
});

describe("provider selection control", () => {
  it("offers available Agent/model pairs and sends the complete model ID on selection", () => {
    const onValueChange = vi.fn();
    const props = render("automatic", onValueChange);
    expect(props.options).toEqual([
      { value: "automatic", label: "project.settings.providerAutomatic" },
      { value: "my-agent/family/model", label: "My agent · Model" },
    ]);
    props.onValueChange("my-agent/family/model");
    expect(onValueChange).toHaveBeenCalledWith("my-agent/family/model");
    expect(runtime.query.mock.calls[0]?.[0]).toMatchObject({ queryKey: ["goal-agent", "provider-catalog", "/repo"] });
  });

  it("preserves an unavailable saved choice until the user explicitly changes it", () => {
    const onValueChange = vi.fn();
    const props = render("codex/old", onValueChange);
    expect(props.value).toBe("codex/old");
    expect(props.options).toContainEqual({ value: "codex/old", label: "project.settings.providerUnavailable:codex/old" });
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("shows catalog failures without allowing an error placeholder to become a provider", () => {
    runtime.query.mockReturnValue({ isError: true, error: new Error("Offline"), isPending: false });
    const onValueChange = vi.fn();
    const props = render("automatic", onValueChange);
    expect(props.options).toContainEqual({ value: "catalog-error", label: "project.settings.providerCatalogError" });
    props.onValueChange("catalog-error");
    props.onValueChange("catalog-empty");
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("refreshes host-scoped choices on provider updates and releases the subscription", () => {
    const unsubscribe = vi.fn();
    runtime.subscribe.mockReturnValue(unsubscribe);
    render("automatic");
    runtime.subscribe.mock.calls[0]?.[0]();
    expect(runtime.invalidate).toHaveBeenCalledWith({ queryKey: ["goal-agent", "provider-catalog"] });
    runtime.cleanup?.();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("provider catalog reads", () => {
  it("offers a ready provider while another one is still loading", async () => {
    const waitForReady = vi.fn(() => new Promise<never>(() => {}));
    const entries = [
      { provider: "fast", label: "Fast", status: "ready", enabled: true, models: [{ id: "m1", label: "M1" }] },
      { provider: "slow", label: "Slow", status: "loading", enabled: true, models: [{ id: "m2", label: "M2" }] },
    ];
    await expect(readProviderCatalog({ providers: { snapshot: async () => ({ entries }), waitForReady } })).resolves.toEqual(entries);
    expect(waitForReady).not.toHaveBeenCalled();
  });

  it("waits for the catalog when the snapshot has nothing usable", async () => {
    const waited = [{ provider: "late", label: "Late", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] }];
    const waitForReady = vi.fn(async () => ({ entries: waited }));
    await expect(readProviderCatalog({ providers: { snapshot: async () => ({ entries: [] }), waitForReady } })).resolves.toEqual(waited);
    expect(waitForReady).toHaveBeenCalledOnce();
  });
});
