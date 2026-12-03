// Styles of the toolbar (scoped to its shadow root).
export const STYLES = `
:host {
  all: initial;
  position: fixed !important;
  inset: auto;
  z-index: 2147483647;
  margin: 0;
  border: 0;
  padding: 0;
  width: max-content;
  height: auto;
  overflow: visible;
  background: transparent;
  transform: translateX(-50%);
  font: 13px/1.4 system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1b1b1f;
  --muted: #5f6368;
  --line: rgba(0, 0, 0, 0.12);
  --hover: rgba(0, 0, 0, 0.07);
  --accent: #1677e0;
  --accent-fg: #ffffff;
  --danger: #c62828;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #2b2c30;
    --fg: #f1f1f3;
    --muted: #a6a8ad;
    --line: rgba(255, 255, 255, 0.16);
    --hover: rgba(255, 255, 255, 0.1);
    --accent: #6cb0ff;
    --accent-fg: #10233b;
    --danger: #ff8a80;
  }
}
[hidden] { display: none !important; }
.wrap { display: flex; flex-direction: column; align-items: center; gap: 6px; color: var(--fg); }
.wrap.up { flex-direction: column-reverse; }
.bar {
  display: flex; align-items: center; gap: 2px; padding: 4px 6px;
  background: var(--bg); border-radius: 12px;
  box-shadow: 0 0 0 1px var(--line), 0 4px 16px rgba(0, 0, 0, 0.2);
  user-select: none; cursor: grab; touch-action: none; position: relative;
}
.progress { position: absolute; left: 12px; right: 12px; bottom: 0; height: 2px; border-radius: 2px; background: var(--line); overflow: hidden; pointer-events: none; }
.fill { display: block; height: 100%; background: var(--accent); transition: width 0.4s linear; }
.time { padding: 0 6px; color: var(--muted); font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.bar.dragging { cursor: grabbing; }
button { all: unset; box-sizing: border-box; cursor: pointer; color: inherit; font: inherit; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 2px;
  min-width: 34px; height: 34px; border-radius: 8px; position: relative;
}
.btn:hover { background: var(--hover); }
.btn[aria-expanded="true"] { background: var(--hover); }
svg { width: 20px; height: 20px; fill: currentColor; flex: none; }
.btn.text { padding: 0 8px; font-weight: 600; font-variant-numeric: tabular-nums; }
.btn.rate { min-width: 52px; }
.btn.voice { max-width: 168px; padding-right: 2px; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btn.play { width: 38px; height: 38px; border-radius: 50%; background: var(--accent); color: var(--accent-fg); margin: 0 2px; }
.btn.play:hover { background: var(--accent); filter: brightness(1.08); }
.btn.play svg { width: 22px; height: 22px; }
.btn.play[data-mode="play"] svg:nth-of-type(2),
.btn.play[data-mode="pause"] svg:nth-of-type(1),
.btn.play[data-mode="busy"] svg:nth-of-type(1) { display: none; }
.spinner { display: none; position: absolute; inset: -3px; border-radius: 50%; border: 2px solid transparent; border-top-color: var(--accent); animation: spin 0.8s linear infinite; }
.btn.play[data-mode="busy"] .spinner { display: block; }
@keyframes spin { to { transform: rotate(360deg); } }
.btn.locate { color: var(--accent); }
.btn.back svg, .btn.fwd svg { width: 18px; height: 18px; }
.btn.more[data-dot="1"]::after { content: ""; position: absolute; top: 6px; right: 6px; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.grip { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 34px; color: var(--muted); opacity: 0.7; }
.grip svg { width: 16px; height: 16px; }
.sep { width: 1px; height: 20px; background: var(--line); margin: 0 4px; }
.note {
  display: flex; align-items: center; gap: 8px; max-width: 420px; padding: 6px 10px;
  background: var(--bg); border-radius: 8px; box-shadow: 0 0 0 1px var(--line), 0 4px 16px rgba(0, 0, 0, 0.2);
}
.note[data-kind="error"] { color: var(--danger); }
.link { color: var(--accent); font-weight: 600; padding: 0 2px; border-radius: 4px; white-space: nowrap; flex: none; }
.link:hover { text-decoration: underline; }
.link.start { align-self: flex-start; font-weight: 500; }
.item:focus-visible { background: var(--hover); }
.panel {
  width: 300px; max-width: calc(100vw - 16px); padding: 12px;
  background: var(--bg); border-radius: 12px; box-shadow: 0 0 0 1px var(--line), 0 8px 28px rgba(0, 0, 0, 0.26);
  display: flex; flex-direction: column; gap: 8px;
  max-height: calc(100vh - 84px); overflow-y: auto; overscroll-behavior: contain; box-sizing: border-box;
}
.panel[data-kind="voice"] { width: 320px; padding: 8px; }
.big { align-self: center; font-size: 24px; font-weight: 650; padding: 0 10px; border-radius: 8px; font-variant-numeric: tabular-nums; }
.big:hover { background: var(--hover); }
input[type="range"] { width: 100%; margin: 4px 0 0; accent-color: var(--accent); }
.scale { display: flex; justify-content: space-between; color: var(--muted); font-size: 12px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; }
.chips.left { justify-content: flex-start; }
.row { display: flex; align-items: center; gap: 10px; }
.row input[type="range"] { flex: 1; margin: 0; }
.label { color: var(--muted); font-size: 12px; flex: none; }
.value { min-width: 36px; text-align: right; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.section { display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--line); padding-top: 8px; }
.sub { color: var(--muted); font-size: 12px; }
.swatches { display: flex; gap: 8px; }
.swatch { width: 20px; height: 20px; border-radius: 50%; box-shadow: inset 0 0 0 1px var(--line); }
.swatch.yellow { background: #ffcf33; }
.swatch.green { background: #7ddc8c; }
.swatch.blue { background: #8cc4ff; }
.swatch.pink { background: #ff9ec4; }
.swatch.on { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent); }
.unset { opacity: 0.8; }
.chip { padding: 3px 9px; border-radius: 999px; box-shadow: inset 0 0 0 1px var(--line); font-variant-numeric: tabular-nums; }
.chip:hover { background: var(--hover); }
.chip.on { background: var(--accent); color: var(--accent-fg); box-shadow: none; }
.search {
  all: unset; box-sizing: border-box; width: 100%; padding: 6px 10px; border-radius: 8px;
  box-shadow: inset 0 0 0 1px var(--line); color: var(--fg); font: inherit; cursor: text;
}
.search::placeholder { color: var(--muted); }
.list { max-height: min(340px, 50vh); overflow-y: auto; display: flex; flex-direction: column; overscroll-behavior: contain; }
.group { position: sticky; top: 0; padding: 6px 8px 2px; background: var(--bg); color: var(--muted); font-size: 12px; }
.item { display: flex; align-items: baseline; gap: 8px; padding: 6px 8px; border-radius: 6px; }
.item:hover { background: var(--hover); }
.item svg { width: 14px; height: 14px; align-self: center; visibility: hidden; color: var(--accent); }
.item.on svg { visibility: visible; }
.item.on .name { color: var(--accent); }
.name { font-weight: 600; white-space: nowrap; }
.meta { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: 16px 8px; color: var(--muted); text-align: center; }
.option { display: flex; align-items: center; gap: 8px; padding: 4px 2px; cursor: pointer; }
.option input { accent-color: var(--accent); margin: 0; width: 15px; height: 15px; }
.hint { border-top: 1px solid var(--line); padding-top: 8px; color: var(--muted); font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
kbd { font: inherit; padding: 0 5px; border-radius: 4px; box-shadow: inset 0 0 0 1px var(--line); color: var(--fg); }
@media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.4s; } }
`;
