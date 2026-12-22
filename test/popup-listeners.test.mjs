// The popup's page-level listeners: its label drags it inside the visible viewport until
// the pointer lifts, and closing it takes every listener it added off window and document.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mount } from "./_mount.mjs";

const seen = new Map();
const id = (f) => seen.get(f) ?? seen.set(f, seen.size).get(f);

async function withPopup(fn) {
  const live = new Set();
  const m = mount({
    html: `<style>#t { color: #ff0000 }</style><div id="t">x</div>`,
    before(w) {
      w.document.elementFromPoint = () => w.document.getElementById("t");
      // What stays registered, whether it's removed by hand or by a signal.
      for (const target of [w, w.document]) {
        const { addEventListener: add, removeEventListener: remove } = target;
        const key = (type, f, o) => [target === w ? "window" : "document", type, !!(o?.capture ?? o), id(f)].join();
        target.addEventListener = function (type, f, o) {
          const k = key(type, f, o);
          live.add(k);
          o?.signal?.addEventListener("abort", () => live.delete(k));
          return add.call(target, type, f, o);
        };
        target.removeEventListener = function (type, f, o) { live.delete(key(type, f, o)); return remove.call(target, type, f, o); };
      }
    },
  });
  const { window, document } = m;
  const shadow = document.getElementById("__avis_host").shadowRoot;
  const fire = (node, type, x, y) => node.dispatchEvent(new window.PointerEvent(type, { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y }));
  try { await fn({ window, document, shadow, live, fire }); } finally { await window.happyDOM.close(); }
}

const open = ({ window, shadow }) => {
  shadow.querySelector(".overlay").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 50, clientY: 60 }));
  return shadow.querySelector(".popup");
};

test("dragging the label moves the popup by the pointer's distance, until the pointer lifts", () =>
  withPopup((ui) => {
    ui.shadow.querySelector("[data-act=point]").click();
    const popup = open(ui);
    const at = () => [parseFloat(popup.style.left), parseFloat(popup.style.top)];
    const [x, y] = at();
    ui.fire(popup.querySelector(".label"), "pointerdown", 100, 100);
    assert.ok(popup.classList.contains("dragging"));
    ui.fire(ui.document, "pointermove", 130, 145);
    assert.deepEqual(at(), [x + 30, y + 45]);
    ui.fire(ui.document, "pointermove", 1e5, 1e5);
    assert.deepEqual(at(), [ui.window.innerWidth - 60, ui.window.innerHeight - 30], "it stays reachable");
    ui.fire(ui.document, "pointerup", 130, 145);
    assert.ok(!popup.classList.contains("dragging"));
    const rest = at();
    ui.fire(ui.document, "pointermove", 10, 10);
    assert.deepEqual(at(), rest);
  }));

test("closing the popup, mid-drag too, leaves no listener of its own behind", () =>
  withPopup((ui) => {
    ui.shadow.querySelector("[data-act=point]").click();
    const before = [...ui.live].sort();
    for (const drag of [false, true]) {
      const popup = open(ui);
      if (drag) ui.fire(popup.querySelector(".label"), "pointerdown", 100, 100);
      assert.notDeepEqual([...ui.live].sort(), before);
      popup.querySelector(".discard").click();
      assert.equal(ui.shadow.querySelector(".popup"), null);
      assert.deepEqual([...ui.live].sort(), before);
    }
  }));
