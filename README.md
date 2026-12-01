# goal-agent-plugin

Read-only console plugin for the Paseo goal agent: goals awaiting approval, the proposal queue,
per-goal gate and adversarial-round results, and loop health.

See [OVERVIEW.md](OVERVIEW.md) for the surface contract.

## Layout

```text
paseo-plugin.json   manifest (id, Paseo requirement)
index.server.ts     server contribution: settings + snapshot RPC
index.client.tsx    client contribution: screen and sidebar header item
client/             screen and sidebar widget
server/             snapshot reader
shared/             settings schema and RPC contract
```

## Install

```bash
npm install
npm run typecheck
paseo plugin install /absolute/path/to/goal-agent-plugin
```

The plugin is read-only by design. Approve and build actions need the session principal so a click
is attributed to a member; the read-only skeleton does not have one.
