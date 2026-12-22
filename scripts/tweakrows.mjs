// Picks a card styled the way real pages style one and prints how many of its tweak rows
// stay read-only: the rows a reviewer sees but can't change. Lower is better.
// node scripts/tweakrows.mjs [toolbar.js]   (--list names every read-only row on stderr)
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

const src = readFileSync(process.argv.slice(2).find((a) => !a.startsWith("--")) || new URL("../toolbar.js", import.meta.url), "utf8");

const CSS = `
.card {
  display: flex; flex-direction: column; gap: 12px;
  padding: 16px 24px; margin: 0 auto; max-width: 480px;
  background: #ffffff; color: #1a1a1a;
  border: 1px solid #e5e5e5; border-radius: 12px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
  font-family: Inter, system-ui, sans-serif; font-size: 16px; font-weight: 500; line-height: 1.5;
  transition: transform 0.2s ease-out, box-shadow 200ms ease-out;
}
.card.featured {
  flex-grow: 1; z-index: 2; opacity: 0.95;
  rotate: -2deg; transform-origin: center;
  background-image: linear-gradient(135deg, #ff6b6b, #feca57);
  animation: pop 0.4s ease-in-out 1;
  filter: saturate(1.2);
}
`;

const window = new Window({ url: "http://localhost:3000/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
const { document } = window;
document.body.innerHTML = `<style>${CSS}</style><div class="card featured" id="t">Card</div>`;
const target = document.getElementById("t");
document.elementFromPoint = () => target;
document.elementsFromPoint = () => [target];
window.ShadowRoot.prototype.elementsFromPoint ||= () => [];
window.eval(src);

const shadow = document.getElementById("__avis_host").shadowRoot;
shadow.querySelector("[data-act=point]").click();
shadow.querySelector(".overlay").dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 5, clientY: 5 }));
const rows = [...shadow.querySelectorAll(".popup-rule .popup-decl")];
if (!rows.length) throw new Error("the popup listed no tweak rows");
const readonly = rows.filter((r) => r.querySelector(".popup-decl-readonly"));
if (process.argv.includes("--list")) {
  for (const r of readonly) console.error(`${r.firstChild.textContent}: ${r.querySelector(".popup-decl-readonly").textContent}`);
}
console.error(`${rows.length} rows, ${rows.length - readonly.length} editable`);
await window.happyDOM.close();
console.log(readonly.length);
