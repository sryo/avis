// avis - feedback toolbar. Injected onto any page; exposes annotations on
// window.__avis for an AI agent to read back, edit, and reply to.

(function () {
  const VERSION = "2.1.0";
  const hosted = document.getElementById("__avis_host");
  // A stub stands down once the owning world's host is gone.
  if (window.__avis && (hosted || !window.__avis.info().mountedElsewhere)) return;
  // Host but no __avis: another JS world (page <script>, isolated world) owns the toolbar.
  if (hosted) {
    window.__avis = { VERSION, info: () => ({ v: VERSION, mountedElsewhere: true }) };
    return;
  }
  const STORAGE_KEY = "avis:annotations";
  const REV_KEY = "avis:rev";
  const CONSOLE_BUFFER_MAX = 200;
  const CONSOLE_WINDOW_MS = 60_000;
  const CONSOLE_LOG_PER_ANNOTATION = 20;

  const SUMMARY_FIELDS = [
    "id", "comment", "source", "replyTo",
    "sourceFile", "reactComponents",
    "element", "elementPath", "text",
    "parentContext", "consoleLog", "priorClicks", "url",
    "styleTweaks",
  ];

  const TWEAKS_OPEN_KEY = "avis:controlsOpen";

  // Interaction states can't hold while the overlay has the pointer.
  const PSEUDO_SELECTOR_RE = /:(hover|focus|active|visited)|::/i;

  function rgbToHex(str) {
    if (!str) return "#000000";
    let s = String(str).trim();
    // hsl(), named colors and the like come back from canvas as "#rrggbb" or "rgba(...)".
    if (!/^(#|rgba?\()/i.test(s)) s = canvasColor(s) || s;
    const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (m) return "#" + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, "0")).join("");
    const x = s.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (!x) return "#000000";
    const d = x[1].length < 6 ? x[1].replace(/./g, "$&$&") : x[1];
    return "#" + d.slice(0, 6).toLowerCase();
  }
  // Canvas normalizes any color the browser parses; null if it doesn't.
  let colorCtx;
  function canvasColor(v) {
    try {
      colorCtx = colorCtx || document.createElement("canvas").getContext("2d");
      colorCtx.fillStyle = "#010203";
      colorCtx.fillStyle = v;
      const c = colorCtx.fillStyle;
      return c !== "#010203" ? c : null;
    } catch { return null; }
  }
  // Resolves named colors via canvas; null unless opaque.
  function namedHex(v) {
    const c = canvasColor(v);
    return c && c[0] === "#" && !/^current/i.test(v) ? c : null;
  }
  // Ring buffer of recent console.* output, sliced into each annotation at capture.
  const consoleBuffer = [];

  // Last N real user clicks (outside the toolbar), captured into each annotation so
  // an agent reading it back can reproduce overlay/menu state by replaying the chain.
  const PRIOR_CLICKS_MAX = 3;
  const clickChain = [];
  const CONSOLE_ARG_MAX = 200;
  const CONSOLE_ARG_READS = 64;
  // JSON-ish rendering that stops after CONSOLE_ARG_READS property reads or CONSOLE_ARG_MAX
  // chars, so logging a store or a DOM-heavy object can't stall the page.
  function serializeConsoleArg(a) {
    if (a == null) return String(a);
    const t = typeof a;
    if (t === "string") return clip(a);
    if (t !== "object") return t === "function" ? "[function]" : String(a);
    if (Object.prototype.toString.call(a) === "[object Error]") return clip(String(a.message));
    let out = "";
    let reads = 0;
    const seen = new Set();
    const full = () => out.length > CONSOLE_ARG_MAX || reads >= CONSOLE_ARG_READS;
    function walk(v, depth) {
      if (v === null || typeof v !== "object") {
        out += typeof v === "string" ? JSON.stringify(v.slice(0, CONSOLE_ARG_MAX))
          : typeof v === "function" ? '"[function]"'
          : v === undefined ? "null" : String(v);
        return;
      }
      if (Object.prototype.toString.call(v) === "[object Date]") { out += JSON.stringify(isNaN(v) ? "Invalid Date" : v.toISOString()); return; }
      const isArr = Array.isArray(v);
      if (seen.has(v) || depth > 4) { out += isArr ? '"[…]"' : '"{…}"'; return; }
      seen.add(v);
      let keys;
      try { keys = isArr ? null : Object.keys(v); } catch { out += '"[unserializable]"'; return; }
      reads++;
      const n = isArr ? v.length : keys.length;
      out += isArr ? "[" : "{";
      for (let i = 0; i < n; i++) {
        if (full()) return;
        if (i) out += ",";
        if (!isArr) out += JSON.stringify(keys[i]) + ":";
        reads++;
        let x;
        try { x = isArr ? v[i] : v[keys[i]]; } catch { x = "[threw]"; }
        walk(x, depth + 1);
      }
      out += isArr ? "]" : "}";
    }
    walk(a, 0);
    return full() || out.length > CONSOLE_ARG_MAX ? out.slice(0, CONSOLE_ARG_MAX) + "…" : out;
  }
  function clip(s) {
    return s.length > CONSOLE_ARG_MAX ? s.slice(0, CONSOLE_ARG_MAX) + "…" : s;
  }
  // avis's own logs go through the unpatched methods so they never land in consoleBuffer.
  // A main-world re-run (host removed, or a mount threw) sees the bridge's patch; __avisOrig is the real one.
  const pageConsole = { log: console.log.__avisOrig || console.log, warn: console.warn.__avisOrig || console.warn };
  const avisLog = (...args) => pageConsole.log.apply(console, args);
  const avisWarn = (...args) => pageConsole.warn.apply(console, args);
  function pushConsole(level, msg) {
    consoleBuffer.push({ level, ts: Date.now(), msg });
    if (consoleBuffer.length > CONSOLE_BUFFER_MAX) consoleBuffer.shift();
  }
  // The store as this tab last read or wrote it, and the token every write puts under
  // REV_KEY: persist() re-reads the store only when another tab changed the token.
  let storedRaw = null, rev = null;
  try { storedRaw = localStorage.getItem(STORAGE_KEY); rev = localStorage.getItem(REV_KEY); } catch {}
  const state = {
    annotations: load(storedRaw),
    pointing: false,
  };

  const findAnnotation = (id) => state.annotations.find((a) => a.id === id);
  const findAnnotationIndex = (id) => state.annotations.findIndex((a) => a.id === id);

  // Scalar id → scalar result; array of ids → array of results. `apply` mutates
  // state and returns the per-id result; `commit` runs once if anything changed.
  function batch(ids, apply, commit) {
    const list = Array.isArray(ids) ? ids : [ids];
    const results = list.map(apply);
    if (results.some(Boolean)) commit();
    return Array.isArray(ids) ? results : results[0];
  }

  const markerFor = (id) => markerLayer.querySelector(`.marker[data-annotation-id="${id}"]`);

  // Inline marker update instead of render() - status changes run in tight loops; render() is O(N).
  function setStatus(ids, status) {
    const next = status || undefined;
    const changed = [];
    return batch(ids, (id) => {
      const a = findAnnotation(id);
      if (!a || (a.status || undefined) === next) return false;
      if (next) a.status = next; else delete a.status;
      changed.push(a);
      return true;
    }, () => {
      persist();
      for (const a of changed) {
        const m = markerFor(a.id);
        if (m) {
          m.classList.toggle("working", a.status === "working");
          m.classList.toggle("acknowledged", a.status === "acknowledged");
        }
      }
    });
  }

  function removeAnnotations(ids, toResult) {
    return batch(ids, (id) => {
      const i = findAnnotationIndex(id);
      if (i === -1) return false;
      const [a] = state.annotations.splice(i, 1);
      return toResult(a);
    }, () => { persist(); render(); });
  }
  // An elementPath crosses into an open shadow root or a same-origin frame with ` >>> `:
  // the part before it names the host (or <iframe>), the part after is scoped to its inner tree.
  const PIERCE = " >>> ";
  function splitPath(path) {
    const parts = [];
    let quote = null, start = 0;
    for (let i = 0; i < path.length; i++) {
      const c = path[i];
      if (c === "\\") i++;
      else if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (path.startsWith(PIERCE, i)) { parts.push(path.slice(start, i)); start = i + PIERCE.length; i = start - 1; }
    }
    parts.push(path.slice(start));
    return parts;
  }
  const frameDoc = (el) => {
    if (el.localName !== "iframe" && el.localName !== "frame") return null;
    try { return el.contentDocument; } catch { return null; }
  };
  const innerRoot = (el) => el.shadowRoot || frameDoc(el);
  const frameOf = (doc) => {
    if (doc === document) return null;
    try { return doc.defaultView && doc.defaultView.frameElement; } catch { return null; }
  };
  // The element whose inner tree is root (shadow host or <iframe>); null at the top document.
  const outerHost = (root) => root.host || frameOf(root);
  const parentOf = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const viewOf = (el) => el.ownerDocument.defaultView || window;
  const resolveTarget = (path) => {
    if (!path) return null;
    const parts = splitPath(path);
    let root = document, el = null;
    for (let i = 0; i < parts.length; i++) {
      if (i && !(root = innerRoot(el))) return null;
      try { el = root.querySelector(parts[i]); } catch { return null; }
      if (!el) return null;
    }
    return el;
  };
  // Cheap staleness check for a cached target: its innermost part still matches.
  const matchesPath = (el, path) => {
    const parts = splitPath(path);
    try { return el.matches(parts[parts.length - 1]); } catch { return false; }
  };
  // A frame's content-box origin and scale in its own document's viewport.
  function frameBox(frame) {
    const r = frame.getBoundingClientRect();
    const s = frame.offsetWidth ? r.width / frame.offsetWidth : 1;
    const cs = viewOf(frame).getComputedStyle(frame);
    return {
      x: r.left + (frame.clientLeft + (parseFloat(cs.paddingLeft) || 0)) * s,
      y: r.top + (frame.clientTop + (parseFloat(cs.paddingTop) || 0)) * s,
      s,
    };
  }
  // getBoundingClientRect in the top viewport, through any frames el sits in.
  function viewRect(el) {
    let { left, top, width, height } = el.getBoundingClientRect();
    for (let f = frameOf(el.ownerDocument); f; f = frameOf(f.ownerDocument)) {
      const b = frameBox(f);
      left = b.x + left * b.s; top = b.y + top * b.s; width *= b.s; height *= b.s;
    }
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  // Scroll inside a frame doesn't reach the top document's capture listener.
  const watchedDocs = new WeakSet();
  function watchDoc(doc) {
    if (doc === document || watchedDocs.has(doc)) return;
    watchedDocs.add(doc);
    doc.addEventListener("scroll", positionMarkers, { passive: true, capture: true });
  }

  // Consecutive identical entries become the first one plus a count `n`.
  function collapseRepeats(log) {
    const out = [];
    for (const e of log) {
      const last = out[out.length - 1];
      if (last && last.level === e.level && last.msg === e.msg) last.n = (last.n || 1) + 1;
      else out.push({ ...e });
    }
    return out;
  }

  const isEmpty = (v) => v == null || v === "" || (Array.isArray(v) && v.length === 0);

  const api = {
    VERSION,
    get annotations() { return state.annotations.slice(); },
    get pageUrl() { return location.href; },
    summary(opts = {}) {
      const statuses = opts.status == null ? null : [].concat(opts.status);
      const list = opts.page ? currentPageAnnotations() : state.annotations;
      const origin = location.origin + "/";
      return list
        .filter((a) => !statuses || statuses.includes(a.status || "pending"))
        .map((a) => {
          const out = {};
          for (const k of SUMMARY_FIELDS) {
            if (k === "consoleLog" && !opts.console) continue;
            const v = a[k];
            if (isEmpty(v)) continue;
            out[k] = v && typeof v === "object" && !Array.isArray(v)
              ? Object.fromEntries(Object.entries(v).filter(([, x]) => !isEmpty(x)))
              : v;
          }
          // localStorage is per origin, so every annotation shares the page's.
          if (out.url && out.url.startsWith(origin)) out.url = out.url.slice(origin.length - 1);
          // A wrapper whose only text is the pin's (<button><span>Save</span>) repeats it.
          if (out.parentContext && out.parentContext.text === a.text) delete out.parentContext.text;
          if (!opts.console && a.consoleLog && a.consoleLog.length) out.consoleCount = a.consoleLog.length;
          if (out.consoleLog) out.consoleLog = collapseRepeats(out.consoleLog);
          if (a.status) out.status = a.status;
          return out;
        });
    },
    info() {
      const count = (status) => state.annotations.filter((a) => (a.status || "pending") === status).length;
      return {
        v: VERSION,
        page: location.href,
        total: state.annotations.length,
        onPage: currentPageAnnotations().length,
        pending: count("pending"),
        working: count("working"),
        persistOK: persistOK(),
      };
    },
    reveal(id) {
      const a = findAnnotation(id);
      if (!a || !isCurrentPage(a)) return false;
      const el = resolveTarget(a.elementPath);
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
      } else {
        const absY = a.boundingBox.y + a.viewport.scrollY;
        window.scrollTo({ top: Math.max(0, absY - 100), behavior: "smooth" });
      }
      const m = markerFor(id);
      if (m) {
        m.classList.add("revealing");
        setTimeout(() => m.classList.remove("revealing"), 800);
      }
      return true;
    },
    acknowledge(ids) { return setStatus(ids, "acknowledged"); },
    markWorking(ids) { return setStatus(ids, "working"); },
    unmarkWorking(ids) { return setStatus(ids, null); },
    resolve(ids) { return removeAnnotations(ids, () => true); },
    dismiss(ids, reason) {
      return removeAnnotations(ids, (a) => {
        avisLog("[avis] dismissed " + a.id + (reason ? ": " + reason : ""));
        return { id: a.id, comment: a.comment, reason: reason || null };
      });
    },
    add(selectorOrEl, comment, opts = {}) {
      if (!comment) return null;
      const el = typeof selectorOrEl === "string" ? resolveTarget(selectorOrEl) : selectorOrEl;
      if (!el || el.nodeType !== 1) return null;
      const a = capture(el, comment, { source: "agent", replyTo: opts.replyTo || null });
      state.annotations.push(a);
      persist();
      render();
      return a.id;
    },
    clear() {
      state.annotations = [];
      persist();
      render();
    },
    persistOK,
  };

  // Every render filters by page, so each url string is parsed once.
  const pathOf = new Map();
  function isCurrentPage(a) {
    if (!a || !a.url) return false;
    if (!pathOf.has(a.url)) {
      try { pathOf.set(a.url, new URL(a.url).pathname); }
      catch { pathOf.set(a.url, null); }
    }
    return pathOf.get(a.url) === location.pathname;
  }

  function currentPageAnnotations() {
    return state.annotations.filter(isCurrentPage);
  }

  function load(raw) {
    try {
      const v = JSON.parse(raw || "[]");
      return Array.isArray(v) ? v.filter((a) => a && a.id) : [];
    } catch { return []; }
  }
  // Another tab wrote since storedRaw: keep ids it added, drop ids either side removed,
  // and keep our copy of ids both still have.
  function merge(raw) {
    const ids = (list) => new Set(list.map((a) => a.id));
    const theirs = load(raw), base = ids(load(storedRaw)), ours = ids(state.annotations), kept = ids(theirs);
    state.annotations = state.annotations.filter((a) => kept.has(a.id) || !base.has(a.id))
      .concat(theirs.filter((a) => !base.has(a.id) && !ours.has(a.id)));
  }
  let persistBroken = null; // unknown until the first write or persistOK()'s probe
  function persist() {
    const was = persistBroken;
    persistBroken = true;
    try {
      if (localStorage.getItem(REV_KEY) !== rev) {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw !== storedRaw) { merge(raw); scheduleRender(); }
      }
      const next = JSON.stringify(state.annotations);
      // Unchanged: skip the write, which would wake every other tab.
      if (next === storedRaw) persistBroken = was;
      else {
        localStorage.setItem(STORAGE_KEY, next);
        localStorage.setItem(REV_KEY, rev = "" + Math.random());
        storedRaw = next;
        persistBroken = false;
      }
    } catch (e) {
      if (!was) avisWarn("[avis] persist failed - annotations won't survive a reload.", e);
    }
    const tb = shadow.querySelector(".toolbar");
    if (tb) tb.classList.toggle("persist-broken", persistBroken);
  }
  // Probes with a scratch key so asking never rewrites the store or wakes other tabs' reloads.
  function persistOK() {
    if (persistBroken == null) {
      try { localStorage.setItem("avis:probe", "1"); localStorage.removeItem("avis:probe"); persistBroken = false; }
      catch { persistBroken = true; }
      shadow.querySelector(".toolbar").classList.toggle("persist-broken", persistBroken);
    }
    return !persistBroken;
  }
  // Chrome spends a few ms registering a storage listener, so it waits out the inject.
  setTimeout(() => addEventListener("storage", () => {
    // A tab that can't write keeps what it has rather than trading it for the other tab's copy.
    if (persistBroken) return;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw !== storedRaw) { state.annotations = load(storedRaw = raw); render(); }
  }));

  // React's expando is an own property; for...in would walk ~300 inherited DOM keys.
  function getFiberKey(el) {
    return Object.keys(el).find((k) => k.startsWith("__reactFiber$")) || null;
  }

  // Fiber tags that aren't user components: host nodes (5, 6, 26, 27) and internal wrappers.
  const SKIP_TAGS = new Set([3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 18, 19, 21, 22, 23, 24, 25, 26, 27]);
  const SKIP_NAMES = /^(Provider|Consumer|.+Boundary|.+Router|Outlet|Fragment|Suspense|Hot|Hot.*Reload|.*Overlay|.*Handler|Root|.*Wrapper|StrictMode|Profiler)$/;

  function isMinified(name) {
    return !name || name.length <= 2 || (name.length <= 3 && name === name.toLowerCase());
  }

  function getReactInfo(el) {
    // SSR nodes (RSC, Astro islands) have no fiber; their nearest hydrated ancestor does.
    let node = el;
    let key = getFiberKey(node);
    while (!key && node && node.parentElement) {
      node = node.parentElement;
      key = getFiberKey(node);
    }
    if (!key) return null;
    let fiber = node[key];
    let source = null;
    const components = [];
    let depth = 0;
    while (fiber && depth < 30 && components.length < 6) {
      if (!source) {
        const s = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
        if (s && s.fileName && s.lineNumber) {
          source = { fileName: s.fileName, lineNumber: s.lineNumber };
        }
      }
      if (!SKIP_TAGS.has(fiber.tag)) {
        const t = fiber.type || fiber.elementType;
        const name = t && (t.displayName || t.name);
        if (!isMinified(name) && !SKIP_NAMES.test(name)) {
          if (components[components.length - 1] !== name) components.push(name);
        }
      }
      fiber = fiber.return;
      depth++;
    }
    return {
      source,
      componentPath: components.length
        ? components.slice().reverse().map((c) => `<${c}>`).join(" ")
        : null,
    };
  }

  // Runs in the main world via a <script> (see AGENTS.md, isolated world) and talks back
  // over DOM events. Built from the helpers above via toString: keep them self-contained.
  // Under strict CSP avis patches its own world instead.
  function mainWorldBridge() {
    if (window.__avisBridge) return;
    window.__avisBridge = true;
    // log/warn/error only - debug/info on chatty pages would dominate the buffer.
    for (const lvl of ["log", "warn", "error"]) {
      const orig = console[lvl];
      if (typeof orig !== "function") continue;
      console[lvl] = function (...args) {
        try {
          document.dispatchEvent(new CustomEvent("avis:console", { detail: lvl + ":" + args.map(serializeConsoleArg).join(" ") }));
        } catch {}
        return orig.apply(this, args);
      };
      console[lvl].__avisOrig = orig;
    }
    document.addEventListener("avis:react", (e) => {
      let info = null;
      try { info = getReactInfo(e.composedPath()[0] || e.target); } catch {}
      document.dispatchEvent(new CustomEvent("avis:react-result", { detail: JSON.stringify(info) }));
    });
    document.addEventListener("avis:ping", () => document.dispatchEvent(new CustomEvent("avis:pong")));
  }

  document.addEventListener("avis:console", (e) => {
    const m = /^(log|warn|error):([^]*)/.exec(e.detail);
    if (m) pushConsole(m[1], m[2]);
  });
  let reactReply = null;
  document.addEventListener("avis:react-result", (e) => { reactReply = e.detail; });

  function installBridge() {
    const src = [
      `const CONSOLE_ARG_MAX = ${CONSOLE_ARG_MAX}, CONSOLE_ARG_READS = ${CONSOLE_ARG_READS};`,
      `const SKIP_TAGS = new Set(${JSON.stringify([...SKIP_TAGS])}), SKIP_NAMES = ${SKIP_NAMES};`,
      clip, serializeConsoleArg, getFiberKey, isMinified, getReactInfo, mainWorldBridge,
      "mainWorldBridge();",
    ].join("\n");
    try {
      const script = document.createElement("script");
      script.textContent = `(function () {\n${src}\n})();`;
      (document.head || document.documentElement).appendChild(script);
      script.remove();
    } catch { return false; }
    // The script ran synchronously if the main world answers a ping.
    let up = false;
    const pong = () => { up = true; };
    document.addEventListener("avis:pong", pong);
    document.dispatchEvent(new CustomEvent("avis:ping"));
    document.removeEventListener("avis:pong", pong);
    return up;
  }

  const bridged = installBridge();
  if (!bridged) {
    for (const lvl of ["log", "warn", "error"]) {
      const orig = console[lvl];
      if (typeof orig !== "function") continue;
      console[lvl] = function (...args) {
        try { pushConsole(lvl, args.map(serializeConsoleArg).join(" ")); } catch {}
        return orig.apply(console, args);
      };
    }
  }

  function reactInfo(el) {
    if (!bridged) return getReactInfo(el);
    reactReply = null;
    el.dispatchEvent(new CustomEvent("avis:react", { bubbles: true, composed: true }));
    try { return reactReply ? JSON.parse(reactReply) : null; } catch { return null; }
  }

  const isUnique = (sel, el, root = el.getRootNode()) => {
    try { return root.querySelector(sel) === el && root.querySelectorAll(sel).length === 1; }
    catch { return false; }
  };

  // Stable test/aria/id attrs; null unless one uniquely identifies el.
  function labelSelector(el) {
    // JSON.stringify on attr values handles the `\` and `"` escapes correctly for [attr="..."].
    const attr = (a, pre = "", v = el.getAttribute(a)) => v && `${pre}[${a}=${JSON.stringify(v)}]`;
    const aria = el.getAttribute("aria-label");
    for (const sel of [
      attr("data-testid"), attr("data-test"),
      /^[a-z][\w-]*$/i.test(el.id) && "#" + el.id,
      aria && aria.length < 80 && attr("aria-label", el.tagName.toLowerCase()),
    ]) if (sel && isUnique(sel, el)) return sel;
    return null;
  }

  function getSelector(el) {
    const outer = outerHost(el.getRootNode());
    return outer ? getSelector(outer) + PIERCE + localSelector(el) : localSelector(el);
  }

  // Unique within el's own tree (document, shadow root or frame document).
  function localSelector(el) {
    const own = labelSelector(el);
    if (own) return own;
    // Path cascade - short-circuit at the first depth that's already unique,
    // or at the nearest ancestor a label identifies.
    const parts = [];
    const body = el.getRootNode().body;
    let cur = el;
    while (cur && cur !== body && cur.nodeType === 1) {
      if (cur !== el) {
        const anchor = labelSelector(cur);
        if (anchor && isUnique(anchor + " > " + parts.join(" > "), el)) return anchor + " > " + parts.join(" > ");
      }
      let part = cur.tagName.toLowerCase();
      if (cur.classList && cur.classList.length) {
        const cls = Array.from(cur.classList)
          .filter((c) => c.length < 30 && !/^(css-|_|sc-)/.test(c))
          .slice(0, 2)
          .map((c) => CSS.escape(c))
          .join(".");
        if (cls) part += "." + cls;
      }
      // parentNode: a shadow root's top-level children have no parentElement.
      if (cur.parentNode) {
        const sibs = Array.from(cur.parentNode.children).filter((s) => s.tagName === cur.tagName);
        if (sibs.some((s) => s !== cur && s.matches(part))) part += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      const candidate = parts.join(" > ");
      if (isUnique(candidate, el)) return candidate;
      cur = cur.parentElement;
    }
    if (cur) parts.unshift("body");
    return parts.join(" > ");
  }

  function visibleText(el, max = 120) {
    const t = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    return t.length > max ? t.slice(0, max) + "…" : t;
  }

  function nearbyText(el) {
    const parent = parentOf(el);
    const pt = parent ? visibleText(parent, 200) : "";
    return pt && pt !== visibleText(el, 200) ? pt.slice(0, 80) : "";
  }

  function a11y(el) {
    const out = [];
    const add = (a, q = "") => { const v = el.getAttribute(a); if (v) out.push(`${a}=${q}${v}${q}`); };
    add("role"); add("aria-label", '"'); add("name"); add("placeholder", '"');
    if (el.tagName === "INPUT") add("type");
    return out.join(" ");
  }

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const t = visibleText(el, 40);
    return t ? `<${tag}> "${t}"` : `<${tag}>`;
  }

  const RICH_STYLE_PROPS = [
    "display", "position", "flex-direction", "justify-content", "align-items", "gap",
    "padding", "margin", "color", "background-color", "background-image",
    "font-size", "font-weight", "font-family", "line-height",
    "border", "border-radius", "box-shadow", "opacity",
    "transform", "z-index", "overflow", "width", "height",
  ];

  function serializeComputedStyles(el) {
    const cs = viewOf(el).getComputedStyle(el);
    return RICH_STYLE_PROPS
      .map((p) => [p, cs.getPropertyValue(p)])
      .filter(([, v]) => v && v !== "none" && v !== "normal")
      .map(([p, v]) => `${p}: ${v.trim()}`)
      .join("; ");
  }

  const newId = () => "a" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function capture(el, comment, opts = {}) {
    const r = viewRect(el);
    const react = reactInfo(el);
    const viewport = { width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY), scrollX: Math.round(scrollX) };
    const client = {
      userAgent: navigator.userAgent,
      platform: navigator.userAgentData?.platform || navigator.platform,
      devicePixelRatio: window.devicePixelRatio,
      colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      pointer: matchMedia("(pointer: coarse)").matches ? "coarse" : "fine",
    };
    const boundingBox = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const parent = parentOf(el);
    const parentContext = parent ? {
      element: parent.tagName.toLowerCase(),
      text: visibleText(parent, 80),
      accessibility: a11y(parent),
    } : null;
    return {
      id: newId(),
      comment,
      source: opts.source || "user",
      replyTo: opts.replyTo || null,
      element: el.tagName.toLowerCase(),
      elementPath: opts.selector || getSelector(el),
      cssClasses: el.classList ? Array.from(el.classList).join(" ") : "",
      x: viewport.width ? Math.round((r.left / viewport.width) * 100) : 0,
      y: Math.round(r.top + viewport.scrollY),
      boundingBox,
      text: visibleText(el),
      nearbyText: nearbyText(el),
      parentContext,
      accessibility: a11y(el),
      computedStyles: serializeComputedStyles(el),
      outerHTML: (el.outerHTML || "").slice(0, 1000),
      reactComponents: react ? react.componentPath : null,
      sourceFile: react && react.source ? `${react.source.fileName}:${react.source.lineNumber}` : null,
      consoleLog: consoleBuffer
        .filter((e) => e.ts >= Date.now() - CONSOLE_WINDOW_MS)
        .slice(-CONSOLE_LOG_PER_ANNOTATION),
      priorClicks: clickChain.slice(),
      url: location.href,
      pageTitle: document.title,
      viewport,
      client,
      timestamp: Date.now(),
    };
  }

  // Just enough for renderMarkers to place the in-progress marker; capture() runs on commit.
  function placeholderAnnotation(el, selector) {
    const r = viewRect(el);
    return {
      id: "tentative",
      comment: "",
      source: "user",
      elementPath: selector,
      boundingBox: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      viewport: { scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) },
    };
  }

  const host = document.createElement("div");
  host.id = "__avis_host";
  host.style.cssText = "all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;";
  // Shadow DOM for style isolation. The host joins the page once mount succeeds.
  const shadow = host.attachShadow({ mode: "open" });
  // Nodes, not innerHTML: Trusted Types pages reject HTML strings.
  function h(tag, cls, attrs, ...kids) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    e.append(...kids);
    return e;
  }

  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, system-ui, "Segoe UI", sans-serif; }
    .toolbar {
      position: fixed; bottom: 16px; right: 16px;
      background: #111; color: #fff;
      border-radius: 10px; padding: 6px;
      font-size: 13px; line-height: 1;
      display: flex; gap: 4px; align-items: center;
      box-shadow: 0 6px 20px rgba(0,0,0,.25);
      z-index: 100; pointer-events: auto;
    }
    .toolbar.persist-broken::before {
      content: "!";
      position: absolute; top: -6px; left: -6px;
      width: 16px; height: 16px;
      background: #b91c1c; color: #fff;
      border-radius: 50%;
      font: 700 11px/16px -apple-system, system-ui, sans-serif;
      text-align: center;
      box-shadow: 0 2px 4px rgba(0,0,0,.3);
    }
    .btn {
      background: #2a2a2a; color: #fff; border: 0;
      padding: 8px 12px; border-radius: 6px;
      cursor: pointer; font: inherit; transition: background .1s;
    }
    .btn:hover { background: #3a3a3a; }
    .btn.primary { background: #3b82f6; }
    .btn.primary:hover { background: #4d8ff9; }
    .btn.primary:disabled { background: #1e3a66; cursor: default; }

    .annotate-stack {
      position: relative;
      display: inline-flex;
      align-items: center;
      margin: -4px 0;
    }
    .annotate-stack::before {
      content: "";
      position: absolute;
      inset: 0;
      background: linear-gradient(180deg, #fde675 0%, #e8d05c 100%);
      transform: rotate(-7deg) translate(-3px, 2px);
      box-shadow: 0 2px 5px rgba(0,0,0,.15);
      z-index: 0;
      transition: transform .12s ease;
    }
    .annotate-stack:has(.btn.active)::before { display: none; }

    .btn[data-act=point] {
      --fold-x: 10px;
      --fold-y: 8px;
      position: relative;
      z-index: 1;
      background: linear-gradient(180deg, #fff59d 0%, #f7e373 100%);
      color: #1a1a0e;
      border-radius: 0;
      border-bottom-right-radius: var(--fold-x) var(--fold-y);
      corner-bottom-right-shape: bevel;
      overflow: clip;
      padding: 12px 14px;
      font-weight: 500;
      transform: rotate(-3deg);
      box-shadow: 0 3px 7px rgba(0,0,0,.18);
      transition: transform .12s ease, box-shadow .12s ease, background .12s ease;
    }
    .btn[data-act=point]:hover {
      transform: rotate(-3deg) translateY(-3px);
      background: linear-gradient(180deg, #fff7a8 0%, #faea84 100%);
      box-shadow: 0 5px 10px rgba(0,0,0,.22);
    }
    .btn[data-act=point]::after {
      content: "";
      background: inherit;
      width: var(--fold-x); height: var(--fold-y);
      position: absolute;
      inset: auto 0 0 auto;
      corner-top-left-shape: bevel;
      border-top-left-radius: calc(100% - var(--fold-y)) 100%;
      box-shadow: 0 0 calc((var(--fold-x) + var(--fold-y)) / 3) rgba(0,0,0,.2);
      pointer-events: none;
    }
    .btn[data-act=point].active {
      background: #2a2a2a;
      color: #fff;
      border-radius: 6px;
      corner-bottom-right-shape: round;
      padding: 8px 12px;
      margin: 0;
      transform: none;
      box-shadow: none;
    }
    .btn[data-act=point].active:hover {
      background: #3a3a3a;
    }
    .btn[data-act=point].active::after { display: none; }

    .brand {
      font-weight: 600; letter-spacing: .02em;
      padding: 0 6px 0 8px; opacity: .85;
      color: inherit; text-decoration: none; cursor: pointer;
    }
    .brand:hover { opacity: 1; }
    .btn.copied { background: #16a34a; }
    .btn.copy-failed { background: #b91c1c; }

    .copy-stack { display: inline-grid; }
    .copy-stack > .copy-state {
      grid-area: 1 / 1;
      display: inline-flex; align-items: center; gap: 6px;
      justify-self: center;
    }
    .copy-state.copied, .copy-state.failed,
    .btn.copied .normal, .btn.copy-failed .normal { visibility: hidden; }
    .btn.copied .copied, .btn.copy-failed .failed { visibility: visible; }
    .copy-count { font-variant-numeric: tabular-nums; opacity: .75; }
    .copy-count:empty { display: none; }

    .overlay {
      position: fixed; inset: 0;
      cursor: crosshair; pointer-events: auto;
      z-index: 50; background: rgba(0,0,0,.001);
    }
    .outline {
      position: fixed; pointer-events: none;
      border: 2px solid #3b82f6; background: rgba(59,130,246,.10);
      z-index: 55; transition: all .04s linear;
    }
    .outline.drop {
      border-color: #16a34a; background: rgba(22,163,74,.12);
      z-index: 90;
    }

    .popup {
      --fold-x: 18px;
      --fold-y: 14px;
      position: fixed;
      background: linear-gradient(180deg, #fff59d 0%, #f7e373 100%);
      color: #1a1a0e;
      border-radius: 0; padding: 14px; width: 260px;
      font-size: 13px; line-height: 1.4;
      box-shadow: 0 6px 14px rgba(0,0,0,.18), 0 2px 4px rgba(0,0,0,.08);
      transform: rotate(-2deg); transform-origin: top left;
      z-index: 110; pointer-events: auto;
      border-bottom-right-radius: var(--fold-x) var(--fold-y);
      corner-bottom-right-shape: bevel;
      overflow: clip;
    }
    .popup::before {
      content: "";
      background: inherit;
      width: var(--fold-x); height: var(--fold-y);
      position: absolute;
      inset: auto 0 0 auto;
      corner-top-left-shape: bevel;
      border-top-left-radius: calc(100% - var(--fold-y)) 100%;
      box-shadow: 0 0 calc((var(--fold-x) + var(--fold-y)) / 3) rgba(0,0,0,.25);
      pointer-events: none;
    }
    .popup .label {
      font-size: 11px; opacity: .55; margin-bottom: 10px;
      word-break: break-all; font-family: ui-monospace, monospace;
      cursor: grab; user-select: none; touch-action: none;
    }
    /* Reply: the agent's parent comment quoted in lavender on the yellow paper. */
    .popup.reply .label {
      background: linear-gradient(180deg, #f0e7ff 0%, #e2d4ff 100%);
      color: #2a1f4d;
      padding: 8px 10px;
      font-family: -apple-system, system-ui, sans-serif;
      font-size: 12px;
      opacity: 1;
      word-break: normal;
    }
    .popup.dragging .label { cursor: grabbing; }
    .popup textarea {
      width: 100%; background: transparent;
      border: 0;
      padding: 4px 0; font: inherit; resize: none;
      field-sizing: content;
      min-height: 36px; max-height: 240px;
      outline: none; color: inherit;
      caret-color: #1a1a0e;
      overflow-y: auto;
    }
    .popup .hint { display: flex; justify-content: flex-end; gap: 12px; margin-top: 10px; font-size: 10px; }
    .popup .hint span { opacity: .45; flex: 1; }
    .popup .act { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; opacity: .6; text-decoration: underline; }
    .popup .hint .act { display: none; }
    @media (pointer: coarse) {
      .popup .hint span { display: none; }
      .popup .hint .act { display: inline; font-size: 13px; padding: 6px 2px; }
      .marker::after { content: ""; position: absolute; inset: -11px; border-radius: 50%; }
    }
    .popup .trail {
      font-size: 10px;
      opacity: .6;
      margin-bottom: 6px;
      font-family: ui-monospace, monospace;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .popup .trail:empty { display: none; }

    .marker {
      position: fixed;
      width: 22px; height: 22px;
      border-radius: 50%;
      background: #3b82f6; color: #fff;
      font: 600 11px/22px -apple-system, system-ui, sans-serif;
      text-align: center;
      box-shadow: 0 2px 6px rgba(0,0,0,.25);
      pointer-events: auto; cursor: grab;
      z-index: 95;
      user-select: none; touch-action: none;
    }
    .marker:hover { background: #4d8ff9; }
    .marker.agent { background: #8b5cf6; }
    .marker.agent:hover { background: #a07bf8; }
    .marker.dragging { cursor: grabbing; opacity: .85; }
    .marker.tentative {
      background: #f7e373; color: #1a1a0e;
      cursor: default;
    }
    .marker.tentative:hover { background: #fde675; }
    .marker.working::before {
      content: "";
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      border: 2px solid transparent;
      border-top-color: #3b82f6;
      border-right-color: #3b82f6;
      animation: avis-spin .8s linear infinite;
      pointer-events: none;
    }
    .marker.acknowledged { opacity: .6; }
    .marker.revealing {
      animation: avis-reveal .8s ease;
    }
    @keyframes avis-spin {
      to { transform: rotate(360deg); }
    }
    @keyframes avis-reveal {
      0%, 100% { transform: scale(1); box-shadow: 0 2px 6px rgba(0,0,0,.25); }
      50% { transform: scale(1.35); box-shadow: 0 0 0 8px rgba(59,130,246,.3), 0 4px 10px rgba(0,0,0,.3); }
    }

    .popup-tweaks-toggle {
      margin-top: 10px; background: transparent; border: 0; padding: 0;
      font: 11px/1.2 ui-monospace, monospace;
      color: #1a1a0e; opacity: .55;
      cursor: pointer; user-select: none;
      display: flex; align-items: center; gap: 6px; width: 100%;
    }
    .popup-tweaks-toggle:hover { opacity: 1; }
    .popup-tweaks-toggle .popup-tweaks-leader { flex: 1; opacity: .35; overflow: hidden; }
    .popup-tweaks-toggle .popup-tweaks-chevron { font-size: 9px; }
    .popup-tweaks {
      margin-top: 8px;
      max-height: 240px; overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: rgba(26,26,14,.35) transparent;
    }
    .popup-rule {
      margin-bottom: 8px;
      border-top: 1px dashed rgba(26,26,14,.22);
      padding-top: 6px;
    }
    .popup-rule:first-child { border-top: 0; padding-top: 0; }
    .popup-rule-selector {
      display: block; width: 100%; padding: 0; border: 0; background: transparent;
      color: inherit; text-align: left; cursor: pointer;
      font: 600 11px/1.2 ui-monospace, monospace;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .popup-rule-selector::before { content: "▾ "; opacity: .45; }
    .popup-rule.folded .popup-rule-selector::before { content: "▸ "; }
    .popup-rule.folded > :not(.popup-rule-selector, .popup-rule-source) { display: none; }
    .popup-rule-source {
      font: italic 9px/1.2 -apple-system, system-ui, sans-serif;
      opacity: .45;
      margin-bottom: 4px;
    }
    .popup-decl {
      display: grid; grid-template-columns: 76px 1fr 32px;
      gap: 6px; align-items: center;
      padding: 2px 0;
    }
    .popup-decl-edges {
      grid-template-columns: 76px 1fr 18px;
      align-items: stretch;
    }
    /* Long names wrap at their hyphens instead of hiding behind an ellipsis. */
    .popup-decl-label {
      font: 10px/1.15 ui-monospace, monospace;
      opacity: .65;
      overflow-wrap: anywhere;
      align-self: center;
    }
    .popup-decl-label.scrub { cursor: ew-resize; user-select: none; touch-action: none; }
    .scrub-input:not(:focus) { cursor: ew-resize; touch-action: pan-y; }
    .popup-color { grid-column: 2 / 4; display: flex; gap: 4px; align-items: center; }
    .popup-decl .popup-color input[type=color] { width: 28px; flex: none; }
    .popup-color-hex {
      flex: 1; min-width: 0;
      font: 10px/1.2 ui-monospace, monospace; color: #1a1a0e;
      background: transparent; border: 1px solid rgba(26,26,14,.22); border-radius: 2px;
      padding: 2px 4px;
    }
    .popup-color-hex:focus { outline: none; border-color: #7a6a2e; }
    .popup-decl input[type=color] {
      width: 100%; height: 18px; padding: 0;
      border: 1px solid rgba(26,26,14,.25); border-radius: 2px;
      background: transparent; cursor: pointer;
    }
    .popup-length-input,
    .popup-edge-all,
    .popup-edge-input {
      width: 100%; min-width: 0;
      font: 10px/1.2 ui-monospace, monospace;
      color: #1a1a0e;
      background: transparent;
      border: 1px solid rgba(26,26,14,.22);
      border-radius: 2px;
      padding: 2px 4px;
    }
    .popup-length-input:focus,
    .popup-edge-all:focus,
    .popup-edge-input:focus {
      outline: none; border-color: #7a6a2e;
    }
    .popup-edge-input { text-align: center; padding: 1px 2px; }
    .popup-length-unit {
      font: 10px/1 ui-monospace, monospace;
      opacity: .45;
      text-align: left;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .popup-decl .popup-decl-readonly {
      grid-column: 2 / 4;
      font: 10px/1.2 ui-monospace, monospace;
      opacity: .45;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .popup-decl.touched .popup-decl-label,
    .popup-decl.touched .popup-length-unit {
      opacity: 1; font-weight: 600;
    }
    .popup-states { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
    .popup-states-gap { flex: 1; }
    .popup-compare[aria-pressed="true"] { opacity: 1; border-color: #7a6a2e; font-weight: 600; }
    .popup-decl-was {
      grid-column: 2 / -1; justify-self: start;
      background: transparent; border: 0; padding: 0;
      font: 9px/1.2 ui-monospace, monospace; color: #1a1a0e;
      opacity: .45; cursor: pointer;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
    }
    .popup-decl-was:hover { opacity: 1; text-decoration: underline; }
    .popup-state {
      font: 10px/1.2 ui-monospace, monospace; color: #1a1a0e;
      background: transparent; border: 1px solid rgba(26,26,14,.22); border-radius: 2px;
      padding: 1px 6px; cursor: pointer; opacity: .6;
    }
    .popup-state[aria-pressed="true"] { opacity: 1; border-color: #7a6a2e; font-weight: 600; }
    .popup-reset-all, .popup-compare {
      font: 10px/1.2 ui-monospace, monospace; color: #1a1a0e;
      background: transparent; border: 1px solid rgba(26,26,14,.22); border-radius: 2px;
      padding: 1px 6px; cursor: pointer; opacity: .6; touch-action: none; user-select: none;
    }
    .popup-reset-all { border-color: transparent; }
    .popup-reset-all:hover { opacity: 1; text-decoration: underline; }
    .popup-decl-token { padding-left: 8px; border-left: 2px solid rgba(26,26,14,.22); }
    .popup-decl-shadow { grid-template-columns: 76px 1fr 32px; }
    .popup-shadow { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px; }
    .popup-decl-shadow .popup-length-unit { display: none; }
    .popup-edge-link {
      background: transparent; border: 0; padding: 0;
      font: 13px/1 ui-monospace, monospace;
      color: #1a1a0e; opacity: .35; cursor: pointer;
      align-self: center;
    }
    .popup-edge-link:hover { opacity: 1; }
    .popup-edge-link[aria-pressed="true"] { opacity: .7; }
    .popup-edge-grid {
      display: grid;
      grid-template-areas:
        ".    top    ."
        "left box right"
        ".   bottom  .";
      grid-template-columns: 1fr 1fr 1fr;
      gap: 2px;
      align-items: center;
      justify-items: stretch;
    }
    .popup-edge-grid[data-shape="corners"] {
      grid-template-areas:
        "tl  .  tr"
        " . box  ."
        "bl  .  br";
    }
    .popup-edge-diagram {
      grid-area: box;
      position: relative;
      align-self: center; justify-self: center;
      width: 28px; height: 22px;
    }
    .popup-edge-diagram .d-outer,
    .popup-edge-diagram .d-ring,
    .popup-edge-diagram .d-inner {
      position: absolute; inset: 0;
      border: 1px solid rgba(26,26,14,.22);
    }
    .popup-edge-diagram .d-ring  { inset: 3px; background: rgba(26,26,14,.04); }
    .popup-edge-diagram .d-inner { inset: 6px; background: rgba(26,26,14,.10); border: 0; border-radius: 1px; }
    /* The focused input highlights its edge: a border side on the outer box (margin,
       inset) or ring (border-width), an inset shadow on the inner box otherwise.
       Unset --s makes box-shadow invalid at computed time, i.e. none. */
    .popup-edge-grid[data-active=top] { --t: #7a6a2e; --s: 0 1px; }
    .popup-edge-grid[data-active=right] { --r: #7a6a2e; --s: -1px 0; }
    .popup-edge-grid[data-active=bottom] { --b: #7a6a2e; --s: 0 -1px; }
    .popup-edge-grid[data-active=left] { --l: #7a6a2e; --s: 1px 0; }
    .popup-edge-grid[data-active=tl] { --s: 1px 1px; }
    .popup-edge-grid[data-active=tr] { --s: -1px 1px; }
    .popup-edge-grid[data-active=bl] { --s: 1px -1px; }
    .popup-edge-grid[data-active=br] { --s: -1px -1px; }
    .popup-edge-grid:is([data-prop=margin], [data-prop=inset]) .d-outer,
    .popup-edge-grid[data-prop=border-width] .d-ring {
      border-color: var(--t, rgba(26,26,14,.22)) var(--r, rgba(26,26,14,.22)) var(--b, rgba(26,26,14,.22)) var(--l, rgba(26,26,14,.22));
    }
    .popup-edge-grid:is([data-prop=padding], [data-prop=border-radius]) .d-inner { box-shadow: inset var(--s) 0 0 #7a6a2e; }
    /* Each corner input rounds its own corner of the inner rect, live. */
    .popup-edge-grid[data-prop=border-radius] .d-inner {
      border-radius: var(--r-tl, 1px) var(--r-tr, 1px) var(--r-br, 1px) var(--r-bl, 1px);
    }
    .popup-rule-undo {
      background: transparent; border: 0; padding: 2px 0;
      font: 10px/1 ui-monospace, monospace;
      color: #1a1a0e; opacity: .5; cursor: pointer;
      margin-top: 2px;
    }
    .popup-rule-undo:hover { opacity: 1; text-decoration: underline; }
    .popup-tweaks-unreadable {
      font: 9px/1.2 ui-monospace, monospace;
      opacity: .4;
      margin-top: 6px;
    }
  `;
  shadow.append(
    style,
    h("div", "toolbar", { role: "toolbar", "aria-label": "avis" },
      h("a", "brand", { href: "https://github.com/sryo/avis", target: "_blank", rel: "noopener noreferrer" }, "avis"),
      h("span", "annotate-stack", 0, h("button", "btn", { "data-act": "point" }, "+ annotate")),
      h("button", "btn primary", { "data-act": "copy" },
        h("span", "copy-stack", 0,
          h("span", "copy-state normal", 0, "copy", h("span", "copy-count")),
          h("span", "copy-state copied", 0, "✓ copied"),
          h("span", "copy-state failed", 0, "✗ copy failed")))),
    h("div", "marker-layer"));

  const pointBtn = shadow.querySelector("[data-act=point]");
  const copyBtn = shadow.querySelector("[data-act=copy]");
  const copyCount = shadow.querySelector(".copy-count");
  const markerLayer = shadow.querySelector(".marker-layer");
  let tentativeAnnotation = null;
  let editingId = null;
  let overlay = null;
  let outline = null;
  let popup = null;
  let lastHoverEl = null;

  function render() {
    const total = state.annotations.length, n = total + (tentativeAnnotation ? 1 : 0);
    const count = n ? String(n) : "", label = state.pointing ? "done" : "+ annotate";
    if (copyCount.textContent !== count) copyCount.textContent = count;
    pointBtn.classList.toggle("active", state.pointing);
    if (pointBtn.textContent !== label) pointBtn.textContent = label;
    copyBtn.disabled = !total;
    renderMarkers(currentPageAnnotations());
  }

  function renderMarkers(currentPage) {
    const list = tentativeAnnotation
      ? [...currentPage, tentativeAnnotation]
      : currentPage;
    const old = new Map();
    for (const m of markerLayer.children) old.set(m.dataset.annotationId, m);
    const stackByEl = new Map();
    // Writes only what changed, so an add or resolve doesn't restyle every marker.
    const set = (m, k, v) => { if (m[k] !== v) m[k] = v; };
    const nodes = list.map((a, i) => {
      let m = old.get(a.id);
      if (!m) {
        m = document.createElement("div");
        m.tabIndex = 0;
        m.setAttribute("role", "button");
        m.dataset.annotationId = a.id;
      }
      set(m, "className", "marker" + (a.source === "agent" ? " agent" : "") +
        (a === tentativeAnnotation || a.id === editingId ? " tentative" : "") +
        (a.status === "working" || a.status === "acknowledged" ? " " + a.status : "") +
        (dragState && dragState.id === a.id && dragState.moved ? " dragging" : ""));
      set(m, "textContent", String(i + 1));
      set(m, "title", a.comment);
      const label = `annotation ${i + 1}: ${a.comment}`;
      if (m.getAttribute("aria-label") !== label) m.setAttribute("aria-label", label);
      let target = m._targetEl;
      if (!target || !target.isConnected || m._elementPath !== a.elementPath || !matchesPath(target, a.elementPath)) target = resolveTarget(a.elementPath);
      if (target) watchDoc(target.ownerDocument);
      m._targetEl = target;
      m._elementPath = a.elementPath || null;
      const bb = a.boundingBox;
      const vp = a.viewport;
      if (bb && vp) {
        m._orphanAbsX = bb.x + (vp.scrollX || 0) + bb.width - 11;
        m._orphanAbsY = bb.y + (vp.scrollY || 0) - 11;
      }
      const stackIdx = target ? (stackByEl.get(target) || 0) : 0;
      m._stackIndex = stackIdx;
      if (target) stackByEl.set(target, stackIdx + 1);
      if (dragState && dragState.id === a.id) dragState.marker = m;
      return m;
    });
    const keep = new Set(nodes);
    for (const m of old.values()) if (!keep.has(m)) m.remove();
    const kids = markerLayer.children;
    if (nodes.slice(0, kids.length).every((m, i) => kids[i] === m)) markerLayer.append(...nodes.slice(kids.length));
    else markerLayer.replaceChildren(...nodes);
    positionMarkers();
  }

  // rAF-batched: scroll events firing 60×/sec collapse into one read/write pass.
  let positionPending = false;
  function positionMarkers() {
    if (positionPending) return;
    positionPending = true;
    requestAnimationFrame(() => {
      positionPending = false;
      const markers = markerLayer.querySelectorAll(".marker");
      const reads = [];
      markers.forEach((m) => {
        // Detached cached nodes return zero rects; re-resolve so markers don't silently freeze.
        // A target that never resolved is checkNav's to pick up, not every frame's.
        if (m._targetEl && !m._targetEl.isConnected) {
          m._targetEl = resolveTarget(m._elementPath);
        }
        const el = m._targetEl;
        const r = el && viewRect(el);
        // Gone or hidden: the capture-time spot, read before any write.
        reads.push(r && (r.width > 0 || r.height > 0) ? { x: r.right - 11, y: r.top - 11 }
          : m._orphanAbsX === undefined ? null : { x: m._orphanAbsX - scrollX, y: m._orphanAbsY - scrollY });
      });
      markers.forEach((m, i) => {
        const p = reads[i];
        if (!p) return;
        const left = Math.round(p.x) + "px";
        const top = Math.round(p.y + (m._stackIndex || 0) * 26) + "px";
        if (m.style.left !== left) m.style.left = left;
        if (m.style.top !== top) m.style.top = top;
      });
    });
  }

  // Over our chrome (not the overlay) this is host: no target.
  function elementBeneathPoint(x, y) {
    const els = document.elementsFromPoint(x, y);
    if (els[0] === host && shadow.elementsFromPoint(x, y)[0] !== overlay) return host;
    let el = els.find((e) => e !== host) || null;
    // Descend through open shadow roots and same-origin frames, mapping the point into each frame.
    for (let depth = 0; el && depth < 32; depth++) {
      const doc = frameDoc(el);
      let next = null;
      if (doc) {
        const b = frameBox(el);
        x = (x - b.x) / b.s; y = (y - b.y) / b.s;
        next = doc.elementFromPoint && doc.elementFromPoint(x, y);
      } else if (el.shadowRoot && el.shadowRoot.elementsFromPoint) {
        // The root's own hits only: the list also retargets in avis's host and the page around el.
        const root = el.shadowRoot;
        next = root.elementsFromPoint(x, y).find((e) => e.getRootNode() === root);
      }
      if (!next || next === el) break;
      el = next;
    }
    return el;
  }

  function enterPointMode() {
    if (state.pointing) return;
    state.pointing = true;
    overlay = h("div", "overlay");
    outline = h("div", "outline");
    outline.style.display = "none";
    shadow.append(overlay, outline);
    overlay.addEventListener("mousemove", onHover);
    overlay.addEventListener("click", onPick);
    overlay.addEventListener("contextmenu", (e) => { e.preventDefault(); exitPointMode(); });
    window.addEventListener("keydown", onKeydown, true);
    render();
  }

  function exitPointMode() {
    state.pointing = false;
    if (overlay) { overlay.remove(); overlay = null; }
    if (outline) { outline.remove(); outline = null; }
    lastHoverEl = null;
    window.removeEventListener("keydown", onKeydown, true);
    render();
  }

  function onKeydown(e) {
    // Staged: a marker drag owns Escape (onMarkerDragKey), then the popup, then point mode.
    if (e.key !== "Escape" || dragState) return;
    // An edited tweak field reverts first; the next Escape closes the popup.
    const field = e.composedPath()[0];
    if (popup && field._focusValue != null && field.value !== field._focusValue) {
      field.value = field._focusValue;
      field.dispatchEvent(new Event("change"));
      field.blur();
    } else if (popup) {
      discardPopup();
    } else if (state.pointing) {
      exitPointMode();
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  let lastHoverX = 0, lastHoverY = 0;
  function onHover(e) {
    lastHoverX = e.clientX; lastHoverY = e.clientY;
    const el = elementBeneathPoint(e.clientX, e.clientY);
    if (!el || el === host) {
      if (lastHoverEl !== null) { outline.style.display = "none"; lastHoverEl = null; }
      return;
    }
    if (el === lastHoverEl) return;
    lastHoverEl = el;
    showBox(outline, el);
  }

  const showBox = (o, el) => {
    const r = viewRect(el);
    Object.assign(o.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  };

  function onPick(e) {
    e.preventDefault();
    e.stopPropagation();
    const el = elementBeneathPoint(e.clientX, e.clientY);
    if (!el) return;
    openPopup(el, e.clientX, e.clientY);
  }

  function openPopup(el, x, y, existing) {
    if (popup) closePopup();
    if (outline) outline.style.display = "none";
    if (overlay) overlay.style.pointerEvents = "none";
    // Click on agent marker → reply (creates a new user annotation linked via replyTo).
    // Click on user marker → edit. New element click → create.
    const isReply = !!existing && existing.source === "agent";
    const isEdit = !!existing && !isReply;
    const isCreate = !existing;
    // Reply needs a fresh element to anchor to; resolve from the parent's selector.
    if (isReply && !el) el = resolveTarget(existing.elementPath);
    const selector = el ? getSelector(el) : null;
    // Outside point mode the popup owns the Escape listener.
    const ownsKeydown = !state.pointing;
    if (ownsKeydown) window.addEventListener("keydown", onKeydown, true);
    popup = h("div", "popup" + (isReply ? " reply" : ""), { role: "dialog", "aria-label": isReply ? "reply" : "annotation" },
      h("div", "trail"),
      h("div", "label"),
      h("textarea", 0, { placeholder: isReply ? "reply…" : "What should change?", "aria-label": "comment" }),
      h("div", "hint", 0, h("span", 0, 0, "click outside to save · esc to discard"),
        h("button", "act discard", { type: "button" }, "discard"), h("button", "act save", { type: "button" }, "save")));
    popup._ownsKeydown = ownsKeydown;
    popup.querySelector(".label").textContent = isReply
      ? `↪ ${(existing.comment || "").slice(0, 60)}`
      : isEdit
      ? `<${existing.element}> "${(existing.text || "").slice(0, 40)}"`
      : describe(el);
    // Widens a fingertip pick one level, keeping the draft.
    const parent = isCreate && parentOf(el);
    if (parent && !/^(BODY|HTML)$/.test(parent.tagName)) {
      const up = h("button", "act up", { type: "button" }, "↑ parent");
      up.onclick = () => { const draft = ta.value; openPopup(parent, x, y); popup.querySelector("textarea").value = draft; };
      popup.querySelector(".label").append(" ", up);
    }
    // Breadcrumb of the clicks that led here; a create reads clickChain, capture() waits for commit.
    const trail = isCreate ? clickChain.slice() : ((existing && existing.priorClicks) || []);
    if (trail.length) {
      popup.querySelector(".trail").textContent = trail.map((c) => c.target).join(" › ");
    }
    const W = 260, H_EST = 140, b = viewBounds();
    let px = x + 12, py = y + 12;
    if (px + W > b.r - 8) px = b.r - W - 8;
    if (py + H_EST > b.b - 8) py = y - H_EST - 12;
    popup.style.left = Math.max(b.l + 8, px) + "px";
    popup.style.top = Math.max(b.t + 8, py) + "px";
    shadow.appendChild(popup);

    if (isEdit) {
      editingId = existing.id;
    } else if (el) {
      tentativeAnnotation = placeholderAnnotation(el, selector);
    }
    render();

    // Tweak rules, not for replies. An edit (el = null) resolves the saved selector;
    // with no matching rules the toggle never mounts.
    let previewSheet = null;
    const ruleBlocks = [];
    // "rule|property" → styleTweak; newest per property wins. Unplaceable saved tweaks stay as-is.
    const edits = new Map();
    let kept = isEdit && Array.isArray(existing.styleTweaks) ? existing.styleTweaks : [];
    const hist = { stack: [], skip: false };
    if (!isReply) {
      const targetEl = el || resolveTarget(existing && existing.elementPath);
      if (targetEl) {
        const first = discoverMatchedRules(targetEl);
        if (first.rules.length) {
          previewSheet = createPreviewSheet();
          const parts = splitPath(selector || getSelector(targetEl));
          previewSheet.attach(parts[parts.length - 1], targetEl.getRootNode());

          const chev = h("span", "popup-tweaks-chevron");
          const toggle = h("button", "popup-tweaks-toggle", { type: "button" }, chev,
            h("span", 0, 0, `tweak rules · ${first.rules.length} rule${first.rules.length === 1 ? "" : "s"}`),
            h("span", "popup-tweaks-leader", 0, "·".repeat(60)));
          const tweaksRoot = h("div", "popup-tweaks");
          const rulesRoot = h("div");
          const stateBtns = ["", "hover", "focus", "active"].map((s) => {
            const b = h("button", "popup-state", { type: "button", "aria-pressed": String(!s) }, s || "default");
            b.addEventListener("click", () => {
              for (const o of stateBtns) o.setAttribute("aria-pressed", String(o === b));
              renderRules(s);
            });
            return b;
          });
          // Held (or Alt held), the page shows without the popup's edits.
          const compareBtn = h("button", "popup-compare", { type: "button", title: "Hold (or hold Alt) to see the page without these edits" }, "compare");
          const resetAll = h("button", "popup-reset-all", { type: "button", hidden: "" }, "reset all");
          const compare = (on) => {
            previewSheet.mute(on);
            compareBtn.setAttribute("aria-pressed", String(on));
          };
          compareBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); compare(true); });
          for (const t of ["pointerup", "pointerleave", "pointercancel"]) compareBtn.addEventListener(t, () => compare(false));
          popup.addEventListener("keydown", (e) => { if (e.key === "Alt") compare(true); });
          popup.addEventListener("keyup", (e) => { if (e.key === "Alt") compare(false); });
          popup._onBlur = () => compare(false);
          window.addEventListener("blur", popup._onBlur);
          const syncReset = () => { resetAll.hidden = !edits.size; };
          resetAll.addEventListener("click", () => {
            for (const rb of ruleBlocks) rb.undo();
            // Edits made under another state's tab have no block on screen.
            for (const k of edits.keys()) previewSheet.clear(k);
            edits.clear();
            syncReset();
          });
          tweaksRoot.append(h("div", "popup-states", { title: "Edit a state's rules; the preview holds that state" }, ...stateBtns,
            h("span", "popup-states-gap"), resetAll, compareBtn), rulesRoot);

          // The preview applies to the element in every state: it shows the forced one.
          function renderRules(state) {
            const { rules, unreadable } = state ? discoverMatchedRules(targetEl, state) : first;
            rulesRoot.replaceChildren();
            ruleBlocks.length = 0;
            const seen = new Set();
            for (const entry of rules) {
              const source = ruleSourceLabel(entry);
              const key = (tok, property) => tok ? `t|${tok.selectorText}|${tok.source}|${property}` : `${entry.selectorText}|${source}|${property}`;
              const rb = buildRuleBlock(entry, source, (decl, after, tok) => {
                const k = key(tok, decl.property);
                edits.delete(k);
                edits.set(k, {
                  selector: tok ? tok.selectorText : entry.selectorText, source: tok ? tok.source : source,
                  property: decl.property, before: tok ? tok.declared : decl.value, after,
                });
                previewSheet.set(k, decl.property, after, tok ? { sel: tok.selectorText, conds: tok.conds } : { conds: entry.conds });
                syncReset();
              }, (property, tok) => {
                const k = key(tok, property);
                edits.delete(k);
                previewSheet.clear(k);
                syncReset();
              }, { count: countMatches(targetEl, entry, state), hist, seen, tokenFor: (name) => findTokenRule(targetEl, name) });
              ruleBlocks.push(rb);
              rulesRoot.appendChild(rb.block);
            }
            if (!rules.length) rulesRoot.appendChild(h("div", "popup-tweaks-unreadable", 0, `· no :${state} rules for this element`));
            if (unreadable) {
              rulesRoot.appendChild(h("div", "popup-tweaks-unreadable", 0,
                `· ${unreadable} stylesheet${unreadable === 1 ? "" : "s"} unreadable (cross-origin)`));
            }
            // Edits made in another state show up again where their rule is listed.
            for (const t of [...edits.values()]) ruleBlocks.some((rb) => rb.hydrateTweak(t));
            kept = kept.filter((t) => !(typeof t.after === "string" && ruleBlocks.some((rb) => rb.hydrateTweak(t))));
            // Past the first two, blocks without edits start folded.
            ruleBlocks.forEach((rb, i) => rb.fold(i > 1 && !rb.block.querySelector(".touched")));
          }
          renderRules("");

          let isOpen = false;
          try { isOpen = localStorage.getItem(TWEAKS_OPEN_KEY) === "1"; } catch {}
          const applyOpen = (open) => {
            isOpen = open;
            chev.textContent = open ? "▾" : "▸";
            tweaksRoot.hidden = !open;
          };
          applyOpen(isOpen);
          toggle.addEventListener("click", () => {
            applyOpen(!isOpen);
            try { localStorage.setItem(TWEAKS_OPEN_KEY, isOpen ? "1" : "0"); } catch {}
          });

          const hint = popup.querySelector(".hint");
          popup.insertBefore(toggle, hint);
          popup.insertBefore(tweaksRoot, hint);

          // Outside the comment box, Cmd/Ctrl+Z puts back the last edited control's value.
          popup.addEventListener("keydown", (e) => {
            if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z") return;
            if (e.composedPath()[0].localName === "textarea" || !hist.stack.length) return;
            e.preventDefault();
            e.stopPropagation();
            const { info, prev } = hist.stack.pop();
            hist.skip = true;
            try { info.revert(prev); } finally { hist.skip = false; }
          });
        }
      }
    }
    popup._previewSheet = previewSheet;

    function collectTweaks() {
      return [...kept, ...edits.values()];
    }

    const ta = popup.querySelector("textarea");
    if (isEdit) ta.value = existing.comment;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);

    const labelEl = popup.querySelector(".label");
    let drag = null;
    labelEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      drag = {
        startX: e.clientX,
        startY: e.clientY,
        baseLeft: parseFloat(popup.style.left) || 0,
        baseTop: parseFloat(popup.style.top) || 0,
      };
      popup.classList.add("dragging");
      document.addEventListener("pointermove", onPopupDrag);
      document.addEventListener("pointerup", onPopupDragEnd);
      document.addEventListener("pointercancel", onPopupDragEnd);
    });
    function onPopupDrag(e) {
      if (!drag) return;
      const nx = drag.baseLeft + e.clientX - drag.startX;
      const ny = drag.baseTop + e.clientY - drag.startY;
      const b = viewBounds();
      popup.style.left = Math.max(b.l - 200, Math.min(b.r - 60, nx)) + "px";
      popup.style.top = Math.max(b.t, Math.min(b.b - 30, ny)) + "px";
    }
    function onPopupDragEnd() {
      document.removeEventListener("pointermove", onPopupDrag);
      document.removeEventListener("pointerup", onPopupDragEnd);
      document.removeEventListener("pointercancel", onPopupDragEnd);
      drag = null;
      popup.classList.remove("dragging");
    }
    popup._endDrag = onPopupDragEnd;

    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
    });
    popup.querySelector(".save").onclick = commit;
    popup.querySelector(".discard").onclick = discardPopup;

    // A marker's own mousedown commits, so the same gesture can start a drag.
    function onOutside(e) {
      const path = e.composedPath();
      if (path.includes(popup)) return;
      if (path.some((n) => n.classList && n.classList.contains("marker"))) return;
      commit();
    }
    document.addEventListener("pointerdown", onOutside, true);
    popup._onOutside = onOutside;
    popup._commit = commit;

    function commit() {
      const text = ta.value.trim();
      const tweaks = collectTweaks();
      const hasTweaks = tweaks.length > 0;
      // Detach the preview sheet before capture() reads computedStyles so the snapshot
      // reflects the baseline page, not the in-progress overrides.
      if (previewSheet) previewSheet.detach();
      let changed = true;
      if (isEdit) {
        const i = findAnnotationIndex(existing.id);
        if (i !== -1) {
          if (!text && !hasTweaks) {
            state.annotations.splice(i, 1);
          } else {
            const updated = { ...state.annotations[i], comment: text };
            if (hasTweaks) updated.styleTweaks = tweaks;
            else delete updated.styleTweaks;
            state.annotations[i] = updated;
          }
        }
      } else if (text || hasTweaks) {
        // A reply whose parent's element is gone anchors to the parent's saved geometry.
        const { element, elementPath, x, y, boundingBox, viewport } = existing || {};
        const ann = el
          ? capture(el, text, { replyTo: isReply ? existing.id : null, selector })
          : { id: newId(), comment: text, source: "user", replyTo: existing.id, element, elementPath, x, y, boundingBox, viewport, url: location.href, timestamp: Date.now() };
        if (hasTweaks) ann.styleTweaks = tweaks;
        state.annotations.push(ann);
      } else changed = false;
      if (changed) persist();
      closePopup();
      // Stay in point mode after a create so the user can keep batch-annotating.
      if (overlay) overlay.style.pointerEvents = "auto";
      render();
    }
  }

  function discardPopup() {
    closePopup();
    if (overlay) overlay.style.pointerEvents = "auto";
    render();
    // Replay hover so the outline reappears without waiting for a mousemove.
    if (state.pointing) { lastHoverEl = null; onHover({ clientX: lastHoverX, clientY: lastHoverY }); }
  }

  // The visible viewport, which shrinks when a phone keyboard opens.
  function viewBounds() {
    const v = window.visualViewport || { offsetLeft: 0, offsetTop: 0, width: innerWidth, height: innerHeight };
    return { l: v.offsetLeft, t: v.offsetTop, r: v.offsetLeft + v.width, b: v.offsetTop + v.height };
  }
  function fitPopup() {
    if (!popup) return;
    const b = viewBounds(), over = popup.getBoundingClientRect().bottom - b.b + 8;
    if (over > 0) popup.style.top = Math.max(b.t + 8, parseFloat(popup.style.top) - over) + "px";
  }

  function closePopup() {
    if (popup) {
      if (popup._previewSheet) popup._previewSheet.detach();
      if (popup._endDrag) popup._endDrag();
      if (popup._onBlur) window.removeEventListener("blur", popup._onBlur);
      if (popup._onOutside) document.removeEventListener("pointerdown", popup._onOutside, true);
      if (popup._ownsKeydown) window.removeEventListener("keydown", onKeydown, true);
      popup.remove();
      popup = null;
    }
    tentativeAnnotation = null;
    editingId = null;
  }

  // Commas in quotes, [] or up to two levels of () don't split.
  const splitSelectors = (s) =>
    (s.match(/(?:\((?:\([^()]*\)|[^()])*\)|\[[^\]]*\]|"[^"]*"|'[^']*'|\\.|[^,])+/g) || []).map((p) => p.trim());

  // The selector with a forced `:state` removed, so el.matches sees it as if the state held.
  // Null when the part lacks that state or carries another interaction state or a pseudo-element.
  function stripState(s, state) {
    if (!state || s.includes("::")) return null;
    const re = new RegExp(":" + state + "(?![-\\w])", "i");
    if (!re.test(s)) return null;
    const rest = s.replace(new RegExp(re.source, "gi"), "");
    return PSEUDO_SELECTOR_RE.test(rest) ? null : rest.trim() || "*";
  }

  // `@media`/`@supports` text a grouping rule adds; `holds()` evaluates it for el, only when asked.
  function ruleCondition(rule, el) {
    const q = rule.media?.mediaText;
    if (rule.type === 12) return { text: "@supports " + rule.conditionText, holds: () => CSS.supports(rule.conditionText) };
    if (q) return { text: "@media " + q, holds: () => viewOf(el).matchMedia(q).matches };
    return null;
  }

  // Block conditions are checked only once a rule inside matched. With `state`, only
  // rules that style that interaction state are returned, matched as if el were in it.
  function discoverMatchedRules(el, state = "") {
    const rules = [];
    let unreadable = 0;
    const matches = (s) => { try { return el.matches(s); } catch {} };
    function walk(rule, parent, conds) {
      const mark = rules.length;
      let sel = parent;
      // Typeless with a style: CSSNestedDeclarations.
      if (rule.type === 1 || (parent && !rule.type && rule.style)) {
        sel = rule.selectorText ?? parent;
        if (parent && rule.selectorText) sel = splitSelectors(sel).map((s) => (/&/.test(s) ? s : "& " + s).replace(/&/g, `:is(${parent})`)).join(", ");
        if (rule.style.length && (state || matches(sel) !== false) &&
            splitSelectors(sel).some((s) => state ? matches(stripState(s, state) || ":not(*)") : !PSEUDO_SELECTOR_RE.test(s) && matches(s))) rules.push({ rule, selectorText: sel, conds });
      }
      if (rule.constructor.name === "CSSStartingStyleRule") return;
      let list;
      try { list = rule.type === 3 ? rule.styleSheet?.cssRules : rule.cssRules; } catch { unreadable++; }
      const cond = ruleCondition(rule, el);
      if (list) for (const r of list) walk(r, sel, cond ? [...conds, cond.text] : conds);
      if (rules.length > mark && cond && !cond.holds()) rules.length = mark;
    }
    // A shadow root or frame document carries its own sheets.
    const root = el.getRootNode();
    for (const sheet of [...(root.styleSheets || []), ...(root.adoptedStyleSheets || [])]) {
      if (!ownSheets.has(sheet.ownerNode || sheet)) walk(sheet, undefined, []);
    }
    if (!state && el.style.length) rules.push({ rule: { style: el.style, _inline: true }, selectorText: "(inline)", conds: [] });
    return { rules, unreadable };
  }

  // How many elements in el's tree the rule's selector reaches (a forced state counts as held).
  function countMatches(el, entry, state = "") {
    if (entry.rule._inline) return null;
    const parts = splitSelectors(entry.selectorText)
      .map((s) => state ? stripState(s, state) : PSEUDO_SELECTOR_RE.test(s) ? null : s).filter(Boolean);
    try { return parts.length ? el.getRootNode().querySelectorAll(parts.join(", ")).length : null; } catch { return null; }
  }

  function ruleSourceLabel(entry) {
    if (entry.rule._inline) return "inline";
    const sheet = entry.rule.parentStyleSheet;
    const conds = entry.conds?.length ? " " + entry.conds.join(" ") : "";
    if (sheet.href) return (new URL(sheet.href).pathname.split("/").pop() || sheet.href) + conds;
    const owner = sheet.ownerNode;
    if (owner?.localName === "style") return (owner.id ? `<style id="${owner.id}">` : "<style>") + conds;
    return "(stylesheet)" + conds;
  }

  // The rule el inherits custom property `name` from (the last matching declaration in
  // source order), for editing a var() token. Null when no readable rule declares it.
  function findTokenRule(el, name) {
    let found = null;
    const reaches = (sel) => splitSelectors(sel).some((s) => { try { return !!el.closest(s); } catch {} });
    function walk(rule, conds) {
      if (rule.type === 1 && rule.style.getPropertyValue(name).trim() && reaches(rule.selectorText)) {
        found = { rule, selectorText: rule.selectorText, conds, declared: rule.style.getPropertyValue(name).trim() };
      }
      if (rule.constructor.name === "CSSStartingStyleRule" || rule.type === 1) return;
      const cond = ruleCondition(rule, el);
      if (cond && !cond.holds()) return;
      let list;
      try { list = rule.type === 3 ? rule.styleSheet?.cssRules : rule.cssRules; } catch {}
      if (list) for (const r of list) walk(r, cond ? [...conds, cond.text] : conds);
    }
    const root = el.getRootNode();
    for (const sheet of [...(root.styleSheets || []), ...(root.adoptedStyleSheets || [])]) {
      if (!ownSheets.has(sheet.ownerNode || sheet)) walk(sheet, []);
    }
    if (!found) return null;
    found.source = ruleSourceLabel(found);
    found.value = viewOf(el).getComputedStyle(el).getPropertyValue(name).trim();
    return found.value ? found : null;
  }

  // CSSOM lists `padding: 8px 16px` as four longhands; these fold back into one edges
  // control. Longhand order matches the shorthand's value order.
  const LONGHAND_GROUPS = [
    ["padding", ["padding-top", "padding-right", "padding-bottom", "padding-left"]],
    ["margin", ["margin-top", "margin-right", "margin-bottom", "margin-left"]],
    ["inset", ["top", "right", "bottom", "left"]],
    ["border-width", ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"]],
    ["border-radius", ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"]],
  ];

  function readDeclarations(entry) {
    const s = entry.rule.style;
    const raw = [];
    for (let i = 0; i < s.length; i++) {
      let property = s[i];
      let value = s.getPropertyValue(property).trim();
      // var() in a shorthand leaves its longhands "": show the shorthand.
      if (!value) {
        const g = LONGHAND_GROUPS.find((x) => x[1].includes(property));
        for (let p = g ? g[0] + "-" : property; !value && p.includes("-"); property = p) {
          p = p.replace(/-[^-]*$/, "");
          value = s.getPropertyValue(p).trim();
        }
        if (!value || raw.some((d) => d.property === property)) continue;
      }
      // `background: #fff` resets eight longhands to initial: only show the ones the author wrote.
      if (value === "initial" && !new RegExp(`(^|[\\s;])${property}\\s*:`).test(s.cssText)) continue;
      raw.push({ property, value, priority: s.getPropertyPriority(property) });
    }
    const byProp = new Map(raw.map((d) => [d.property, d]));
    const shorthandAt = new Map();
    const folded = new Set();
    for (const [shorthand, longhands] of LONGHAND_GROUPS) {
      const parts = longhands.map((p) => byProp.get(p));
      if (parts.some((d) => !d) || parts.some((d) => d.priority !== parts[0].priority)) continue;
      const parsed = parseShorthand4(parts.map((d) => d.value).join(" "));
      if (!parsed) continue;
      shorthandAt.set(raw.find((d) => longhands.includes(d.property)), {
        property: shorthand,
        value: formatShorthand4(parsed.values, parsed.unit),
      });
      for (const p of longhands) folded.add(p);
    }
    const out = [];
    for (const d of raw) {
      const decl = shorthandAt.get(d) || (folded.has(d.property) ? null : d);
      if (decl) out.push({ property: decl.property, value: decl.value, ...inferControl(decl.value, decl.property) });
    }
    return out;
  }

  // "8" → {n:8,unit:fallback}; "8px" → {n:8,unit:"px"}; "auto" → {raw:"auto"}.
  function parseDimension(text, fallbackUnit = "px") {
    const s = String(text ?? "").trim();
    if (!s) return null;
    if (/^(auto|inherit|initial|unset)$/.test(s)) return { raw: s };
    const m = s.match(/^(-?\d*\.?\d+)\s*(px|rem|em|%|vw|vh|fr|ch|ex|deg|turn|ms|s)?$/i);
    if (!m) return null;
    return { n: parseFloat(m[1]), unit: (m[2] || fallbackUnit || "px").toLowerCase() };
  }

  // "8px 16px 12px 4px" → {values:[t,r,b,l], unit}. Null on mixed nonzero units, auto, or invalid.
  function parseShorthand4(value) {
    const tokens = String(value).trim().split(/\s+/);
    if (tokens.length > 4) return null;
    const parsed = tokens.map((t) => parseDimension(t, "px"));
    if (parsed.some((p) => !p || p.n == null)) return null;
    const units = new Set(parsed.filter((p) => p.n).map((p) => p.unit));
    if (units.size > 1) return null;
    const unit = [...units][0] || parsed[0].unit;
    const [t, r = t, b = t, l = r] = parsed.map((p) => p.n);
    return { values: [t, r, b, l], unit };
  }

  const round3 = (n) => Math.round(n * 1000) / 1000;
  // [t,r,b,l] → shortest CSS form: "8px", "8px 16px", "8px 16px 12px", "8px 16px 12px 4px".
  function formatShorthand4(values, unit) {
    const [t, r, b, l] = values;
    const n = l !== r ? 4 : b !== t ? 3 : r !== t ? 2 : 1;
    return values.slice(0, n).map((v) => round3(v) + unit).join(" ");
  }

  const unitStep = (unit) => /^(r?em|ch|ex|s|turn)$/.test(unit) ? 0.05 : unit === "ms" ? 10 : 1;

  // One layer of `[inset] x y [blur [spread]] color` in px, in any token order; else null.
  // Several layers, other units and colors without a color control stay read-only.
  function parseShadow(value, property) {
    const text = value.trim();
    if (splitSelectors(text).length !== 1) return null;
    const tokens = [];
    let depth = 0, cur = "";
    for (const c of text) {
      depth += c === "(" ? 1 : c === ")" ? -1 : 0;
      if (/\s/.test(c) && !depth) { if (cur) tokens.push(cur); cur = ""; } else cur += c;
    }
    if (cur) tokens.push(cur);
    let inset = false, color = "";
    const nums = [];
    for (const tk of tokens) {
      if (tk === "inset") inset = true;
      else if (/^-?(\d+\.?\d*|\.\d+)(px)?$/.test(tk)) nums.push(parseFloat(tk));
      else if (!color) color = tk;
      else return null;
    }
    const isText = property === "text-shadow";
    if (nums.length < 2 || nums.length > (isText ? 3 : 4) || (isText && inset) || inferControl(color, "color").kind !== "color") return null;
    while (nums.length < (isText ? 3 : 4)) nums.push(0);
    return { inset, nums, color };
  }

  function formatShadow({ inset, nums, color }, property) {
    const [x, y, blur, spread] = nums.map((n) => round3(n) + "px");
    return [inset && "inset", x, y, blur, property === "box-shadow" && nums[3] && spread, color].filter(Boolean).join(" ");
  }

  // → {kind, ...range/unit info}
  function inferControl(value, property) {
    const v = value.trim();
    // A lone var(--token) stays read-only; `token` lets the popup offer the token itself.
    const tok = v.match(/^var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)$/);
    if (tok) return { kind: "readonly", token: tok[1] };
    if (/^(box|text)-shadow$/.test(property)) {
      const s = parseShadow(v, property);
      if (s) return { kind: "shadow", shadow: s };
    }
    if (/^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$|(rgb|hsl)a?\()/i.test(v) ||
        (/color|fill|stroke/.test(property) && /^[a-z]+$/i.test(v) && namedHex(v))) return { kind: "color" };
    const parsed = LONGHAND_GROUPS.some((g) => g[0] === property) && parseShorthand4(v);
    if (parsed) return { kind: "edges", shape: property === "border-radius" ? "corners" : "sides", ...parsed };
    const lenMatch = v.match(/^(-?\d+(?:\.\d+)?)(px|rem|em|%|vw|vh|fr|ch|ex|deg|turn|ms|s)$/i);
    if (lenMatch) {
      const unit = lenMatch[2].toLowerCase();
      return { kind: "length", unit, step: unitStep(unit) };
    }
    if (/^-?\d+(?:\.\d+)?$/.test(v)) {
      const n = parseFloat(v);
      if (property === "font-weight" && n % 100 === 0) return { kind: "number", step: 100 };
      // Shift steps flex factors by whole numbers.
      if (/^flex-(grow|shrink)$/.test(property)) return { kind: "number", step: 0.1 };
      const isFractional = !Number.isInteger(n) || (n >= 0 && n <= 1 && !/^(z-index|order|orphans|widows|.*-count|(-webkit-)?line-clamp)$/.test(property));
      return { kind: "number", step: isFractional ? 0.01 : 1 };
    }
    return { kind: "readonly" };
  }

  // A constructable sheet, or a <style> where CSP rejects one; !important on the
  // element's unique selector beats author rules without touching them.
  const ownSheets = new WeakSet();
  function createPreviewSheet() {
    const tweaks = new Map(); // key → {prop, value, sel, conds}
    let selector = null;
    let sheet = null; // CSSStyleSheet, or the <style> fallback
    let scope = document; // the document or shadow root the sheet joins
    let muted = false;
    // Each tweak lands in its rule's @media/@supports wrappers, on the element's selector
    // unless it names its own (a token's rule applies wherever that rule does).
    function flush() {
      if (!selector || !sheet) return;
      const groups = new Map();
      for (const t of muted ? [] : tweaks.values()) {
        const sel = t.sel || selector, k = [...t.conds, sel].join("\n");
        const g = groups.get(k) || groups.set(k, { sel, conds: t.conds, body: "" }).get(k);
        g.body += ` ${t.prop}: ${t.value} !important;`;
      }
      const css = [...groups.values()].map((g) => g.conds.reduceRight((inner, c) => `${c} { ${inner} }`, `${g.sel} {${g.body} }`)).join("\n");
      if (sheet.replaceSync) sheet.replaceSync(css);
      else sheet.textContent = css;
    }
    return {
      attach(sel, root = document) {
        selector = sel;
        if (!sheet) {
          scope = root;
          // A frame document rejects a sheet constructed in this one: that falls back to <style>.
          try {
            sheet = new CSSStyleSheet();
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
          } catch {
            (root.head || root).appendChild(sheet = (root.ownerDocument || root).createElement("style"));
          }
          ownSheets.add(sheet);
        }
        flush();
      },
      set(key, prop, value, { sel, conds = [] } = {}) { tweaks.delete(key); tweaks.set(key, { prop, value, sel, conds }); flush(); },
      clear(key) { tweaks.delete(key); flush(); },
      mute(on) { if (muted !== on) { muted = on; flush(); } },
      detach() {
        if (sheet && sheet.remove) sheet.remove();
        else if (sheet) scope.adoptedStyleSheets = scope.adoptedStyleSheets.filter((s) => s !== sheet);
        sheet = selector = null;
        tweaks.clear();
      },
    };
  }

  function textInput(cls, attrs) {
    const input = h("input", cls, { type: "text", spellcheck: "false", ...attrs });
    input.addEventListener("focus", () => { input._focusValue = input.value; });
    return input;
  }

  // Enter commits. With `read`, ArrowUp/Down hand read() ± step() (Shift = 10x) to write(),
  // and so does dragging `label`, or the unfocused input itself, sideways, a step per 4px.
  // A click on the input without a drag focuses it for typing.
  function stepKeys(input, step, read, write, label) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); input.blur(); return; }
      const dir = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
      if (!dir || !read) return;
      const cur = read();
      if (Number.isNaN(cur)) return;
      e.preventDefault();
      write(round3(cur + dir * step() * (e.shiftKey ? 10 : 1)));
    });
    if (!read) return;
    const scrub = (el, isInput) => {
      el.classList.add(isInput ? "scrub-input" : "scrub");
      el.addEventListener("pointerdown", (e) => {
        if (isInput && (e.button !== 0 || el.matches(":focus"))) return;
        const start = read();
        if (Number.isNaN(start)) return;
        e.preventDefault();
        try { el.setPointerCapture(e.pointerId); } catch {}
        const ac = new AbortController();
        let last = start, moved = false;
        el.addEventListener("pointermove", (ev) => {
          if (Math.abs(ev.clientX - e.clientX) > 3) moved = true;
          const n = round3(start + Math.round((ev.clientX - e.clientX) / 4) * step() * (ev.shiftKey ? 10 : 1));
          if (moved && n !== last) write(last = n);
        }, { signal: ac.signal });
        el.addEventListener("pointerup", () => {
          ac.abort();
          if (isInput && !moved) { el.focus(); el.select(); }
        }, { signal: ac.signal });
        el.addEventListener("pointercancel", () => ac.abort(), { signal: ac.signal });
      });
    };
    scrub(input, true);
    if (label) scrub(label, false);
  }

  // Each control fills `row` after its label and returns setValue.
  function lengthControl(row, decl, onChange) {
    const unit = decl.kind === "length" ? decl.unit : "";
    const input = textInput("popup-length-input", { inputmode: "decimal", "aria-label": decl.property });
    input.value = decl.value;
    row.append(input, h("span", "popup-length-unit", 0, unit));
    // Typing previews as it goes; change also normalizes the field.
    function emit(normalize) {
      const p = parseDimension(input.value, unit);
      if (!p) return;
      if (p.raw) return onChange(p.raw);
      const v = unit ? round3(p.n) + p.unit : String(round3(p.n));
      if (normalize) input.value = v;
      onChange(v);
    }
    let p;
    input.addEventListener("input", () => emit(false));
    input.addEventListener("change", () => emit(true));
    stepKeys(input, () => decl.step || 1, () => (p = parseDimension(input.value, unit)) ? +p.n : NaN,
      (n) => { input.value = unit ? n + p.unit : String(n); emit(true); }, row.firstChild);
    return (v) => { input.value = v; };
  }

  // Four sides or corners, linked or separate; emits one shorthand string.
  function edgeControl(row, decl, onChange) {
    const corners = decl.shape === "corners";
    const keys = corners ? ["tl", "tr", "br", "bl"] : ["top", "right", "bottom", "left"];
    let values = decl.values.slice(), unit = decl.unit;
    const allInput = textInput("popup-edge-all", { "aria-label": decl.property });
    const grid = h("div", "popup-edge-grid", { "data-shape": decl.shape, "data-prop": decl.property, "data-active": "" });
    const inputs = keys.map((key, i) => {
      const inp = textInput("popup-edge-input", { inputmode: "decimal", "aria-label": decl.property + " " + key, [corners ? "data-corner" : "data-side"]: key });
      inp.style.gridArea = key;
      // Focus drives the diagram highlight; change parses one cell.
      inp.addEventListener("focus", () => { grid.dataset.active = key; });
      inp.addEventListener("blur", () => { grid.dataset.active = ""; });
      inp.addEventListener("change", () => {
        const p = parseDimension(inp.value, unit);
        // Sides share one unit: another unit only while the other sides are 0.
        const ok = p && p.n != null && !(p.n && p.unit !== unit && values.some((v, j) => v && j !== i));
        if (ok) { values[i] = p.n; if (p.n) unit = p.unit; }
        inp.value = String(values[i]);
        if (ok) emit();
      });
      stepKeys(inp, () => unitStep(unit), () => parseFloat(inp.value), (n) => { values[i] = n; inp.value = String(n); emit(); });
      return inp;
    });
    grid.append(...inputs, h("div", "popup-edge-diagram", 0, h("div", "d-outer", 0, h("div", "d-ring", 0, h("div", "d-inner")))));
    const link = h("button", "popup-edge-link", { type: "button", title: "link / unlink sides" }, "⛓");
    row.append(link); // setMode puts allInput or grid before it

    function syncRadius() {
      if (corners) keys.forEach((k, i) => grid.style.setProperty("--r-" + k, Math.min(Math.max(values[i] / 4, 0), 6) + "px"));
    }
    function emit() {
      onChange(formatShorthand4(values, unit));
      syncRadius();
    }
    function setMode(linked) {
      const show = linked ? allInput : grid;
      row.dataset.mode = linked ? "linked" : "separate";
      (linked ? grid : allInput).remove();
      if (show.parentNode !== row) row.insertBefore(show, link);
      if (linked) allInput.value = formatShorthand4(values, unit);
      else inputs.forEach((inp, i) => { inp.value = String(values[i]); });
      link.setAttribute("aria-pressed", linked);
    }
    function autoMode() {
      setMode(values.every((v) => v === values[0]));
      syncRadius();
    }
    function take(v) {
      const p = parseShorthand4(v);
      if (p) ({ values, unit } = p);
      return p;
    }
    allInput.addEventListener("change", () => {
      const ok = take(allInput.value);
      allInput.value = formatShorthand4(values, unit);
      if (ok) emit();
    });
    // Linked stepping moves every side by the same amount, keeping their offsets.
    stepKeys(allInput, () => unitStep(unit), () => values[0], (n) => {
      const d = n - values[0];
      values = values.map((v) => round3(v + d));
      allInput.value = formatShorthand4(values, unit);
      inputs.forEach((inp, i) => { inp.value = String(values[i]); });
      emit();
    }, row.firstChild);
    link.addEventListener("click", () => setMode(row.dataset.mode !== "linked"));
    autoMode();
    return (v) => { take(v); autoMode(); };
  }

  function colorControl(row, decl, onChange) {
    // A swatch plus the hex as a text field: it fits the row and can be typed into.
    const input = h("input", 0, { type: "color", "aria-label": decl.property });
    const badge = textInput("popup-color-hex", { "aria-label": decl.property + " hex", maxlength: "7" });
    const setValue = (v) => { input.value = rgbToHex(v); badge.value = input.value; };
    setValue(decl.value);
    // The picker has no alpha; keep the original's, from rgba()/hsla()/"/ a" or #rgba/#rrggbbaa.
    const alpha = decl.value.match(/(?:(?:[^,]*,){3}|\/)\s*([\d.]+)(%?)\s*\)$/);
    const hx = decl.value.trim().match(/^#(?:[0-9a-f]{3}([0-9a-f])|[0-9a-f]{6}([0-9a-f]{2}))$/i);
    const a = alpha ? alpha[1] / (alpha[2] ? 100 : 1) : hx ? round3(parseInt(hx[2] || hx[1] + hx[1], 16) / 255) : 1;
    const emit = (v) => onChange(a < 1 ? `rgba(${[1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)).join(", ")}, ${a})` : v);
    input.addEventListener("input", () => { badge.value = input.value; emit(input.value); });
    badge.addEventListener("change", () => {
      const m = badge.value.trim().match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/i);
      if (m) input.value = "#" + (m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1]).toLowerCase();
      badge.value = input.value;
      if (m) emit(input.value);
    });
    stepKeys(badge);
    row.append(h("span", "popup-color", 0, input, badge));
    return setValue;
  }

  // x, y, blur (and spread for box-shadow) in px, plus a color; emits the whole value.
  function shadowControl(row, decl, onChange) {
    const isText = decl.property === "text-shadow";
    let { inset, nums, color } = decl.shadow;
    nums = nums.slice();
    const emit = () => onChange(formatShadow({ inset, nums, color }, decl.property));
    const inputs = (isText ? ["x", "y", "blur"] : ["x", "y", "blur", "spread"]).map((name, i) => {
      const inp = textInput("popup-edge-input", { inputmode: "decimal", "aria-label": decl.property + " " + name, title: name });
      inp.value = String(nums[i]);
      inp.addEventListener("change", () => {
        const p = parseDimension(inp.value, "px");
        if (p && p.n != null && (p.unit === "px" || !p.n)) { nums[i] = p.n; emit(); }
        inp.value = String(nums[i]);
      });
      stepKeys(inp, () => 1, () => parseFloat(inp.value), (n) => { nums[i] = n; inp.value = String(n); emit(); });
      return inp;
    });
    row.append(h("div", "popup-shadow", 0, ...inputs));
    const setColor = colorControl(row, { property: decl.property, value: color }, (c) => { color = c; emit(); });
    return (v) => {
      const s = parseShadow(v, decl.property);
      if (!s) return;
      ({ inset, nums, color } = s);
      inputs.forEach((inp, i) => { inp.value = String(nums[i]); });
      setColor(color);
    };
  }

  function buildDeclarationRow(decl, onChange) {
    const { kind, value } = decl;
    const row = h("div", kind === "edges" ? "popup-decl popup-decl-edges" : kind === "shadow" ? "popup-decl popup-decl-shadow" : "popup-decl", 0,
      h("span", "popup-decl-label", { title: decl.property }, decl.property));
    if (kind === "readonly") {
      row.append(h("span", "popup-decl-readonly", { title: value }, value));
      return { row, setValue() {} };
    }
    const control = { edges: edgeControl, color: colorControl, shadow: shadowControl }[kind] || lengthControl;
    return { row, setValue: control(row, decl, onChange) };
  }

  // opts: {count, hist, tokenFor}. `hist` is the popup's undo stack; tokenFor(name) finds the
  // rule declaring a var() token (or null). onTweak/onClear get `tok` for edits to a token.
  function buildRuleBlock(entry, source, onTweak, onClear, opts = {}) {
    const { hist = { stack: [] }, tokenFor } = opts;
    const block = h("div", "popup-rule", 0,
      h("button", "popup-rule-selector", { type: "button", title: entry.selectorText, "aria-expanded": "true" }, entry.selectorText),
      h("div", "popup-rule-source", 0, source + (opts.count == null ? "" : ` · ${opts.count} on page`)));
    const undoBtn = h("button", "popup-rule-undo", { type: "button", hidden: "" }, "↩ undo tweaks");
    const selBtn = block.firstChild;
    const fold = (folded) => {
      block.classList.toggle("folded", folded);
      selBtn.setAttribute("aria-expanded", String(!folded));
    };
    selBtn.addEventListener("click", () => fold(!block.classList.contains("folded")));
    const infos = [];
    const touch = (info, v) => {
      // Cmd+Z restores a control's value from before its current run of edits.
      if (!hist.skip && hist.stack[hist.stack.length - 1]?.info !== info) hist.stack.push({ info, prev: info.cur });
      info.cur = v;
      // Back to the page's value: no tweak.
      if (v === info.decl.value) {
        info.row.classList.remove("touched");
        info.was.remove();
        undoBtn.hidden = !block.querySelector(".touched");
        return onClear(info.decl.property, info.tok);
      }
      info.row.classList.add("touched");
      if (!info.was.isConnected) info.row.append(info.was);
      undoBtn.hidden = false;
      onTweak(info.decl, v, info.tok);
    };
    const addRow = (decl, tok) => {
      const info = { decl, tok, cur: decl.value, ...buildDeclarationRow(decl, (v) => touch(info, v)) };
      info.revert = (v) => { info.setValue(v); touch(info, v); };
      // The page's own value, shown once the row changes; clicking puts it back.
      info.was = h("button", "popup-decl-was", { type: "button", title: "Back to the page's value" }, "was " + decl.value);
      info.was.addEventListener("click", () => info.revert(decl.value));
      infos.push(info);
      return info;
    };
    for (const decl of readDeclarations(entry)) {
      const info = addRow(decl);
      block.append(info.row);
      const found = decl.token && tokenFor && tokenFor(decl.token);
      if (found) {
        const first = !opts.seen?.has(decl.token);
        opts.seen?.add(decl.token);
        // The var() chip stays; the token it reads follows as its own editable row.
        info.row.querySelector(".popup-decl-readonly").append(" = " + found.value);
        const tokDecl = { property: decl.token, value: found.value, ...inferControl(found.value, decl.token) };
        if (first && tokDecl.kind !== "readonly") {
          const tinfo = addRow(tokDecl, found);
          tinfo.row.classList.add("popup-decl-token");
          tinfo.row.title = `Edits ${decl.token} in ${found.selectorText} (${found.source}): every use on the page changes`;
          block.append(tinfo.row);
        }
      }
    }
    undoBtn.addEventListener("click", () => {
      for (const info of infos) {
        if (info.row.classList.contains("touched")) {
          info.row.classList.remove("touched");
          info.was.remove();
          info.setValue(info.decl.value);
          info.cur = info.decl.value;
          onClear(info.decl.property, info.tok);
        }
      }
      undoBtn.hidden = true;
      // Cmd+Z no longer reaches values from before the undo.
      const rest = hist.stack.filter((e) => !infos.includes(e.info));
      hist.stack.length = 0;
      hist.stack.push(...rest);
    });
    block.append(undoBtn);

    return {
      block,
      fold,
      undo: () => { if (!undoBtn.hidden) undoBtn.click(); },
      // A saved tweak lands on this block's own declaration, or on a token row it carries.
      hydrateTweak(t) {
        const own = t.selector === entry.selectorText && (t.source === source || !String(t.source).includes("@"));
        const info = infos.find((i) => i.decl.property === t.property && (i.tok ? i.tok.selectorText === t.selector : own));
        if (!info || info.decl.kind === "readonly") return false;
        hist.skip = true;
        try { info.setValue(t.after); touch(info, t.after); } finally { hist.skip = false; }
        return true;
      },
    };
  }

  let dragState = null;

  markerLayer.addEventListener("pointerdown", (e) => {
    let m = e.target.closest(".marker");
    if (!m || e.button !== 0) return;
    const id = m.dataset.annotationId;
    // Commit an open popup first, then rebind to the re-rendered marker.
    if (popup && popup._commit) {
      popup._commit();
      m = markerFor(id);
      if (!m) return;
    }
    e.preventDefault();
    e.stopPropagation();
    dragState = {
      id,
      marker: m,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
    };
    markerDragListeners("addEventListener");
  });
  function openMarker(m) {
    const ann = m && findAnnotation(m.dataset.annotationId);
    if (!ann) return;
    const r = m.getBoundingClientRect();
    openPopup(null, r.left, r.bottom, ann);
  }
  // Enter or Space on a focused marker opens it, like a click.
  markerLayer.addEventListener("keydown", (e) => {
    const id = e.target.dataset.annotationId;
    if (!id || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    if (popup && popup._commit) popup._commit();
    openMarker(markerFor(id));
  });
  function markerDragListeners(f) {
    document[f]("pointermove", onMarkerDragMove);
    document[f]("pointerup", onMarkerDragEnd);
    document[f]("pointercancel", cancelMarkerDrag);
    document[f]("keydown", onMarkerDragKey, true);
  }

  function onMarkerDragKey(e) {
    if (e.key !== "Escape" || !dragState) return;
    e.preventDefault();
    e.stopPropagation();
    cancelMarkerDrag();
  }
  function cancelMarkerDrag() {
    if (!dragState) return;
    markerDragListeners("removeEventListener");
    if (dragState.dropOutline) dragState.dropOutline.remove();
    dragState.marker.classList.remove("dragging");
    dragState = null;
    render();
  }

  function onMarkerDragMove(e) {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) > 5) {
      dragState.moved = true;
      dragState.marker.classList.add("dragging");
      shadow.appendChild(dragState.dropOutline = h("div", "outline drop"));
      dragState.dropOutline.style.display = "none";

    }
    if (!dragState.moved) return;
    dragState.marker.style.left = (e.clientX - 11) + "px";
    dragState.marker.style.top = (e.clientY - 11) + "px";

    dragState.marker.style.pointerEvents = "none";
    const target = elementBeneathPoint(e.clientX, e.clientY);
    dragState.marker.style.pointerEvents = "auto";

    if (target && target !== host && target !== dragState.lastTarget) {
      dragState.lastTarget = target;
      showBox(dragState.dropOutline, target);
    } else if (!target || target === host) {
      dragState.dropOutline.style.display = "none";
      dragState.lastTarget = null;
    }
  }

  function onMarkerDragEnd(e) {
    markerDragListeners("removeEventListener");
    if (!dragState) return;
    const { id, marker, moved, dropOutline } = dragState;
    dragState = null;
    marker.classList.remove("dragging");
    if (dropOutline) dropOutline.remove();

    if (!moved) return openMarker(marker);

    marker.style.pointerEvents = "none";
    const target = elementBeneathPoint(e.clientX, e.clientY);
    marker.style.pointerEvents = "auto";

    if (!target || target === host) {
      render();
      return;
    }

    const i = findAnnotationIndex(id);
    if (i === -1) return;
    const old = state.annotations[i];
    const updated = capture(target, old.comment, { source: old.source, replyTo: old.replyTo });
    // Re-anchoring moves the pin; the note, thread, status and runtime context stay.
    for (const k of ["id", "timestamp", "consoleLog", "priorClicks", "status", "styleTweaks"]) if (old[k] !== undefined) updated[k] = old[k];
    state.annotations[i] = updated;
    persist();
    render();
  }

  pointBtn.addEventListener("click", () => {
    state.pointing ? exitPointMode() : enterPointMode();
  });

  copyBtn.addEventListener("click", async () => {
    // Pasted into an agent with no browser access, so it says what to do with the list.
    const text = `Feedback pinned with avis on ${location.origin}. Find each element's source ` +
      "(sourceFile, reactComponents, then text/elementPath) and apply its comment; " +
      "styleTweaks are CSS edits to the rule at selector/source.\n\n" +
      "[\n" + api.summary({ console: true }).map((a) => JSON.stringify(a)).join(",\n") + "\n]";
    let ok = true;
    try { await navigator.clipboard.writeText(text); }
    catch { ok = false; }
    copyBtn.classList.add(ok ? "copied" : "copy-failed");
    setTimeout(() => copyBtn.classList.remove(ok ? "copied" : "copy-failed"), 1400);
  });

  // Scroll doesn't bubble; capture catches it from any scrolling element.
  document.addEventListener("scroll", positionMarkers, { passive: true, capture: true });
  window.addEventListener("resize", positionMarkers);
  if (window.visualViewport) for (const t of ["resize", "scroll"]) window.visualViewport.addEventListener(t, fitPopup);

  // Feeds clickChain. Reads text nodes only up to the label's length: no layout, no whole-subtree string.
  document.addEventListener("mousedown", (e) => {
    const el = e.target;
    if (!el || el.nodeType !== 1 || host.contains(el)) return;
    const tag = el.tagName.toLowerCase();
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let txt = "";
    while (txt.length < 42 && w.nextNode()) txt = (txt + w.currentNode.data).replace(/\s+/g, " ");
    txt = txt.trim().slice(0, 40);
    clickChain.push({ target: txt ? `<${tag}> "${txt}"` : `<${tag}>`, ts: Date.now() });
    if (clickChain.length > PRIOR_CLICKS_MAX) clickChain.shift();
  }, { passive: true, capture: true });

  // Coalesce navigation re-renders via rAF - back/forward + framework replaceState can fire in the same tick.
  let navPending = false;
  function scheduleRender() {
    if (navPending) return;
    navPending = true;
    requestAnimationFrame(() => { navPending = false; render(); });
  }
  // Polls location: from an isolated world a history patch never sees the page's
  // pushState. Late-mounting orphan targets (async routes) re-render too.

  let lastHref = location.href;
  function checkNav() {
    if (location.href === lastHref && ![...markerLayer.children].some((m) => !m._targetEl && resolveTarget(m._elementPath))) return;
    lastHref = location.href;
    scheduleRender();
  }
  const checkNavSoon = () => setTimeout(checkNav, 0);
  window.addEventListener("popstate", checkNav);
  document.addEventListener("mousedown", checkNavSoon, { passive: true, capture: true });
  document.addEventListener("click", checkNavSoon, { passive: true, capture: true });
  setInterval(checkNav, 500);

  document.documentElement.appendChild(host);
  window.__avis = api;
  if (window.__AVIS_TEST__) {
    api._t = {
      rgbToHex, parseDimension, parseShorthand4, formatShorthand4, inferControl, isMinified,
      getSelector, resolveTarget, viewRect, a11y, nearbyText, getReactInfo, discoverMatchedRules, findTokenRule, countMatches, parseShadow, formatShadow, ruleSourceLabel, readDeclarations, capture,
      serializeConsoleArg, bridged,
    };
  }

  render();
  avisLog("[avis] toolbar installed - click '+ annotate' to point at an element. Existing annotations:", state.annotations.length);
})();
