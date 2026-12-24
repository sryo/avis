import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readlinkSync } from "node:fs";
import { mount } from "./_mount.mjs";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const REFS = ["references/schema.md", "references/agent-annotates.md", "references/setup.md"];
const PERCH_TOOLS = new Set([
  "list_tabs", "new_tab", "activate_tab", "navigate", "eval_js", "wait", "screenshot", "get_text",
  "accessibility_snapshot", "console_capture", "notify", "file_upload", "click", "fill", "select",
]);

const { window, avis } = mount({ test: false });
after(() => window.happyDOM.close());

test("SKILL.md stays under 5000 bytes", () => {
  const bytes = Buffer.byteLength(read("SKILL.md"));
  assert.ok(bytes <= 5000, `${bytes} bytes`);
});

test("reference files exist and SKILL.md links each one", () => {
  const skill = read("SKILL.md");
  for (const ref of REFS) {
    assert.ok(existsSync(new URL(ref, root)), ref);
    assert.ok(skill.includes(ref), `SKILL.md links ${ref}`);
  }
});

test("frontmatter description carries the when-to-suggest guidance", () => {
  const fm = read("SKILL.md").split("---")[1];
  assert.match(fm, /^description: .*\bOffer\b/m);
  assert.doesNotMatch(read("SKILL.md"), /^## When to suggest/m);
});

test("SKILL.md's window.__avis line lists exactly the mounted API", () => {
  const line = read("SKILL.md").split("\n").find((l) => l.startsWith("`window.__avis`:"));
  const listed = [...line.slice(16).matchAll(/`([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  assert.deepEqual(listed.filter((n) => !(n in avis)), []);
  assert.deepEqual(Object.keys(avis).filter((k) => k !== "_t" && !listed.includes(k)), []);
});

for (const file of ["SKILL.md", ...REFS]) {
  test(`${file}: every __avis.<name> exists on the mounted API`, () => {
    const names = new Set([...read(file).matchAll(/__avis\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
    const missing = [...names].filter((n) => !(n in avis));
    assert.deepEqual(missing, []);
  });

  test(`${file}: only names perch tools that exist, no stale perch contract`, () => {
    const text = read(file);
    // Calls are written bare (`list_tabs { ... }`), prefixed only in examples of client naming.
    const calls = [...text.matchAll(/(?:^|[`\s])(?:mcp__perch__)?([a-z][a-z_]+) \{/gm)].map((m) => m[1]);
    const prefixed = [...text.matchAll(/mcp__perch__(\w+)/g)].map((m) => m[1]);
    assert.deepEqual([...calls, ...prefixed].filter((t) => !PERCH_TOOLS.has(t)), []);
    if (file === "SKILL.md") assert.ok(calls.includes("list_tabs") && calls.includes("eval_js"));
    assert.doesNotMatch(text, /get_html|page_state|JSON\.stringify\(\s*(window\.)?__avis/);
  });

  test(`${file}: no em-dashes`, () => {
    assert.doesNotMatch(read(file), /—/);
  });
}

test("SKILL.md activates an inactive tab before mounting instead of waiting for tab_not_visible", () => {
  const step1 = read("SKILL.md").split("2. **Mount")[0];
  assert.match(step1, /isn't `active`.*activate_tab \{ target \}/s);
});

// Without the file, a call after a reload finds no toolbar: "__avis is not defined".
test("SKILL.md passes script_path on every call, the read back included, and tells the user a reload drops the toolbar", () => {
  const skill = read("SKILL.md"), step = (n) => skill.split(`\n${n}. **`)[1].split(`\n${n + 1}. **`)[0];
  assert.match(step(2), /`script_path` on every later call/);
  assert.match(step(3), /reloads/);
  assert.match(step(4), /eval_js \{ script_path, script: "return __avis\.summary\(\)"/);
});

test("SKILL.md resolves one group and marks the next working in a single call", () => {
  assert.match(read("SKILL.md"), /return \[__avis\.resolve\([^)]*\), __avis\.markWorking\(/);
});

test("SKILL.md reads back with a count and grouping, not one echoed line per annotation", () => {
  const step4 = read("SKILL.md").split("4. **Read back**")[1].split("5. **Act")[0];
  assert.doesNotMatch(step4, /one line per annotation/);
  assert.match(step4, /how many/);
});

test("frontmatter description stays short; it loads in every session", () => {
  const desc = read("SKILL.md").split("---")[1].match(/^description: (.*)$/m)[1];
  assert.ok(desc.length <= 220, `${desc.length} chars`);
});

test("SKILL.md marks schema.md as optional, so a normal pass doesn't read it", () => {
  assert.match(read("SKILL.md"), /only if a field is unclear: `references\/schema\.md`/);
});

test("CLAUDE.md is a symlink to AGENTS.md, so there is one copy to keep current", () => {
  assert.equal(readlinkSync(new URL("CLAUDE.md", root)), "AGENTS.md");
});

test("README has Install then Use", () => {
  const readme = read("README.md");
  assert.match(readme, /^## Install$[\s\S]*^## Use$/m);
});

// One copy in ~/.agents/skills (Codex, Copilot), linked into ~/.claude/skills, so
// every agent runs the same files and one `git pull` updates them all. The docs show
// install.sh's one-liner; install.sh does the clone and the link.
test("install clones once into ~/.agents/skills and links ~/.claude/skills to it", () => {
  const sh = read("install.sh");
  assert.ok(sh.includes('AVIS_DIR="${AVIS_DIR:-$HOME/.agents/skills/avis}"'), "install.sh clones into ~/.agents/skills");
  assert.ok(sh.includes('CLAUDE_LINK="$HOME/.claude/skills/avis"'), "install.sh links ~/.claude/skills");
  // -fn replaces an existing ~/.claude/skills/avis link instead of linking inside it.
  assert.ok(sh.includes('ln -sfn "$src" "$dest"'), "install.sh links with ln -sfn");
  for (const f of ["README.md", "index.html"]) {
    const doc = read(f);
    assert.ok(doc.includes("curl -fsSL https://raw.githubusercontent.com/sryo/avis/main/install.sh | bash"), `${f} shows the one-liner`);
    assert.ok(!doc.includes("git clone") && !doc.includes("Clone wherever"), `${f} has one install path`);
  }
});

test("SKILL.md says when to pin your own comments, defaulting to not", () => {
  const skill = read("SKILL.md");
  assert.match(skill, /Pin when/);
  assert.match(skill, /Don't pin/);
  assert.match(skill, /If in doubt, don't/);
});

// Only perch works as the backend: SKILL.md calls its tools by name.
test("README and site say avis needs perch, not any browser MCP server", () => {
  for (const f of ["README.md", "index.html"]) {
    const doc = read(f);
    assert.match(doc, /Needs\s.*perch.* \(macOS\); your agent offers to install it the first time\./s, f);
    assert.doesNotMatch(doc, /browser MCP server|reference backend/, f);
  }
});

// The toolbar's own done button only stops pointing; the agent hears "done" in chat.
test("README says to type done in the chat with your agent", () => {
  assert.match(read("README.md"), /Type `done` in the chat with your agent/);
});

test("AGENTS.md has a ## Test section with the test command", () => {
  assert.match(read("AGENTS.md"), /^## Test\n\n`node --test test\/`/m);
});

// Pins live in each profile's localStorage, so a loft window in the user's profile hands them over; a room's don't.
test("agent-annotates.md offers the loft for reading a page while the user is away", () => {
  const text = read("references/agent-annotates.md");
  assert.match(text, /while the user is away.*new_tab \{ url, loft: true \}/is);
  assert.match(text, /pins made there reach the user.*unlike in a room/is);
});
