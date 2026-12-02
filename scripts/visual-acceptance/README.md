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

It captures all six console pages, standalone RSI and settings pages, create/alignment/risk states,
and prototype references at 320, 390, 800, 1000, and 1440 pixels in both themes. Screenshots and
machine-readable measurements go to `/tmp/goal-agent-visual/evidence`. A compact comparison report
is written to `docs/superpowers/visual-acceptance-2026-12-02.md`.
