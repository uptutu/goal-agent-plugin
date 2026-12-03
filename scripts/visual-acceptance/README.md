# Visual acceptance harness

The runner bundles the real client screens and views from `client/`, then replaces Paseo's RPC,
translation context, and UI primitives with a fixed test host. React Native components render via
`react-native-web`; no production dependency or host configuration changes are needed.

Install the temporary browser renderer outside the repository:

```sh
npm install --prefix /tmp/goal-agent-visual --no-save --no-package-lock \
  esbuild@0.28.2 react@19.1.0 react-dom@19.1.0 react-native-web@0.21.4
```

The runner uses the workspace Playwright installation at
`/home/alex/codes/node_modules/playwright`. Then run:

```sh
node scripts/visual-acceptance/run.mjs
```

Set `GOAL_AGENT_VISUAL_OUTPUT` to choose another screenshot directory when the temporary filesystem
quota is too small. The JSON and Markdown reports are saved beside the screenshots; the runner does
not overwrite dated reports under `docs/superpowers/`.

It captures all six console pages, standalone RSI and settings pages, create/alignment/risk states,
clarification busy, answering, understanding, ready, and blocked states in English and Chinese at
390 and 1440 pixels in both themes, plus prototype references at 320, 390, 800, 1000, and 1440
pixels. Screenshots and machine-readable measurements go to `/tmp/goal-agent-visual/evidence`.
