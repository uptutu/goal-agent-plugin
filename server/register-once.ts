/**
 * Per-RPC registration guard for plugin boots. A group can fail halfway through registration;
 * retrying the group must skip names that already succeeded while retrying the missing name.
 */
export function registerOnce(registered: Set<string> | undefined, name: string, register: () => void): void {
  if (registered?.has(name)) return;
  register();
  registered?.add(name);
}
