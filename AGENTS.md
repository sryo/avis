# avis

Architecture and invariants for the avis skill.

## Layout

```
.
├── SKILL.md              # lean core of the slash command (<= 5000 bytes, enforced by test/doc.test.mjs)
├── references/
│   ├── schema.md         # full annotation shape, summary() options, styleTweaks
│   ├── agent-annotates.md# reverse flow: the agent pins comments
│   └── setup.md          # perch tools, mounting fallbacks, install, permissions
├── toolbar.js            # vanilla-JS toolbar - self-mounts via Shadow DOM, exposes window.__avis
├── test/                 # node:test + happy-dom; `npm test`
│   └── _mount.mjs        # loads toolbar.js into a happy-dom window via window.eval
├── package.json          # devDependencies only (happy-dom); nothing ships from it
├── index.html            # site; loads toolbar.js with a plain <script>
├── README.md             # public-facing intro + install
├── install.sh            # one-command install: clone to ~/.agents/skills, link ~/.claude/skills
├── AGENTS.md             # this file
├── CLAUDE.md             # symlink to AGENTS.md
└── LICENSE
```

## Test

`node --test test/` (`npm install` first, for happy-dom). `test/_mount.mjs` evaluates `toolbar.js` in a fresh happy-dom window per test. Setting `window.__AVIS_TEST__` before the script runs adds `window.__avis._t` with internal helpers; without the flag `_t` does not exist. The doc test fails if SKILL.md or `references/*.md` mention an `__avis.<name>` that the API lacks, name a perch tool that doesn't exist, or push SKILL.md past 5000 bytes.

## Bench

A change is done when `fium done` says so: it runs every How we know row of GOALS.md where the change started and now, and shows each number under its goal. What follows is the bench it runs.

`node scripts/bench.mjs --fium ~/.fium/runs/avis/fium.json` runs `bench/suite.js` on the working tree's `toolbar.js` and on the base ref, reps interleaved in one headless Chrome (no focus taken). It writes both sides in fium's run format, and `fium compare ~/.fium/runs/avis/fium.base.json ~/.fium/runs/avis/fium.json --noise bench/noise.json` judges the change (fium RULES.md K). `bench/noise.json` comes from an A/A run (`--base HEAD --noise bench/noise.json` on an unchanged `toolbar.js`), floored at the 10% spread this machine shows.

## Rules for changes

- **Vanilla JS, single file, no build.** No `import`, JSX, or anything needing compilation. `toolbar.js` must stay a classic script ending in `})();` (a contract test checks both). Past ~200 LOC of new code, consider a separate skill.
- **Assume an isolated world.** perch's `eval_js` on Chrome-family browsers runs toolbar.js in an isolated world: the DOM and `location` are shared, page JS globals are not. Patching `history` or reading page globals there sees nothing from the page, so route changes are detected by polling `location.href` (`checkNav`). The page's console and React's `__reactFiber$` expandos live in the main world, so toolbar.js injects a `<script>` (`mainWorldBridge`) that relays console entries as `avis:console` events (detail `"level:msg"`) and answers `avis:react` lookups with `avis:react-result`; DOM events cross worlds synchronously. Its source is built from `serializeConsoleArg`, `getReactInfo` and their helpers via `toString`, so keep those self-contained. When strict CSP blocks the script (no `avis:pong`) or Trusted Types rejects its text, avis patches its own world as before. Trusted Types also rejects `innerHTML` strings, so toolbar markup is built with `h()` (createElement) and the CSS goes in a `<style>` via `textContent`. `window.__avis` and `#__avis_host` are only set once mount succeeds; a world that finds the host but no `__avis` gets a stub whose `info()` reports `mountedElsewhere: true`.
- **No external runtime deps.** Not React, not lit, nothing. Style isolation comes from Shadow DOM.
- **Text + selector fallbacks are the contract.** React `_debugSource` and component-path heuristics are best-effort bonuses; `text`, `elementPath`, `accessibility`, and `parentContext` must always populate so plain HTML / Vue / Svelte / static pages still produce useful annotations.
- **Tweak controls reflect what the page sets, not a curated property list.** The popup's `tweak rules` reveal walks `document.styleSheets` and `document.adoptedStyleSheets` (into `@import`, nested rules, and `@media`/`@supports` blocks whose condition holds; not `@starting-style`), matches the element via `el.matches` per top-level selector, skips interaction states and pseudo-elements by default (a state toggle in the reveal lists the `:hover`, `:focus` or `:active` rules instead, matching each as if the element were in that state, and the preview holds the state; `:visited`, `:focus-within` and `:focus-visible` stay skipped), counts cross-origin sheets as unreadable, and shows one block per matching author rule (plus a synthetic "(inline)" entry if the element has inline styles). Control kind is inferred from the declaration value - `color` for hex/rgb/hsl, `length` for `<number><unit>` (including `deg`, `turn`, `s` and `ms`), `number` for bare numbers (`font-weight` in hundreds steps by 100, `flex-grow`/`flex-shrink` by 0.1); `shadow` for a single-layer px `box-shadow` or `text-shadow` with a hex/rgb/hsl color; a lone `var(--x)` renders as a read-only chip plus a row for the token's declaring rule (`findTokenRule`: last matching declaration in source order, edited as a `--x` entry with that rule's selector); anything else (gradients, layered shadows, enums) renders as a read-only value chip. Live preview applies via a single override stylesheet keyed to the element's unique selector (a token's own rule selector for token edits) with `!important`, wrapped in the rule's `@media`/`@supports` conditions, which also end the `source` string; the page reverts on close. Cmd/Ctrl+Z in the popup (outside the comment box) restores the last edited control. A touched row shows its page value (`was …`, click reverts the row); holding `compare` or Alt mutes the override sheet without dropping its edits; `reset all` undoes every block, and any block's undo also drops its rows from the Cmd+Z history. Clicking a selector folds its block; past the first two, unedited blocks start folded. The diff stored in `styleTweaks` is an array of `{selector, source, property, before, after}` entries - keep the shape stable; agents grep for it.
- **Schema compatibility.** Share field names with [agentation v1.1](https://www.agentation.com/schema) where concepts overlap. Intentional divergences: flat `replyTo` (not nested `thread[]`), per-annotation `source: "user" | "agent"`, no transport / session / sync layer. Treat agentation as a naming reference, not a spec to track - new optional fields they add cost nothing to ignore, and a rename in their schema doesn't force a migration here.
