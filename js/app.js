/*
SPDX-License-Identifier: Apache-2.0
Copyright 2026 ISHIKAWA, Natsuki
Project: edi-tool
Source: https://github.com/edi-tool
Applies to original code; third-party materials and separately licensed content retain their terms.
*/
// UI wiring only: reads form state, validates it, calls the pure
// geometry/scene modules, and renders the resulting SVG. No geometry math here.
import {
  regularPolygon,
  triangleFromSSS,
  triangleFromSAS,
  triangleFromASA,
  generalPolygon,
  closingEdge,
  triangleMeasures,
  rectangle,
  parallelogram,
  trapezoid,
  sector,
} from './geometry2d.js';
import { NET_FACTORIES } from './nets.js';
import { renderSvgString } from './render-svg.js';
import { buildScene2D, buildScene3D, buildSceneCircular, buildSceneNet, PX_PER_MM } from './scene-builder.js';
import { downloadSvg, downloadPng, svgToPngBlob } from './export-png.js';
import { encodeState, decodeState } from './url-state.js';

const $ = (id) => document.getElementById(id);

// 共有URLのハッシュを残したまま、本文へフォーカスを移す。
document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  $('main-content').focus();
});
const num = (id) => Number($(id).value);
// <input type=number> reports "" (-> 0 via Number) for empty or malformed text.
const escapeHtml = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const readNumber = (el) => (el.value.trim() === '' ? NaN : Number(el.value));

// Keeps both sides within what every modern browser's canvas supports.
const MAX_PNG_SIDE = 10000;

let mode = '2d';
let current = null; // { svg, width, height } of the last successful render
let defaults = {}; // form state at page load, so the URL only carries changes
let restoring = true; // suppress URL writes until the initial state is applied

// Form controls live in the settings panel and in the export bar under the preview.
const formRoots = () => [$('panel'), $('export-bar')];
const inForm = (el) => formRoots().some((root) => root.contains(el));

// Small line icons for the shape chips (24x24, stroke = currentColor).
const ICONS = {
  regular: '<polygon points="12,2.5 20.5,7.3 20.5,16.7 12,21.5 3.5,16.7 3.5,7.3" />',
  triangle: '<polygon points="12,3 21.5,20.5 2.5,20.5" />',
  general: '<polygon points="4,18 7,5 15,3 21,11 14,20" />',
  rectangle: '<rect x="2.5" y="6" width="19" height="12" />',
  parallelogram: '<polygon points="2,18 7,6 22,6 17,18" />',
  trapezoid: '<polygon points="2,18 7,6 15,6 22,18" />',
  circle: '<circle cx="12" cy="12" r="9" />',
  sector: '<path d="M12 19L4.2 7.5A10 10 0 0 1 19.8 7.5Z" />',
  netCube: '<path d="M8 2h5v20H8zM3 7h18v5H3zM8 17h5" />',
  netBox: '<path d="M7 3h6v4H7zM2 7h20v8H2zM7 7v8M13 7v8M16 7v8M7 15h6v4H7z" />',
  netCylinder: '<circle cx="12" cy="4.5" r="2.5" /><rect x="3" y="7" width="18" height="10" /><circle cx="12" cy="19.5" r="2.5" />',
  netCone: '<path d="M12 2L4.5 12.5A9 9 0 0 0 19.5 12.5Z" /><circle cx="12" cy="19" r="3" />',
  cube: '<path d="M4 8h11v11H4zM4 8l5-5h11v11l-5 5M15 8l5-5" />',
  box: '<path d="M2 10h14v9H2zM2 10l5-5h15v9l-6 5M16 10l6-5" />',
  triangularPrism: '<path d="M3 20l5-13 5 13zM8 7h11l5 13H13M19 7" transform="scale(.9) translate(-1 1)" />',
  quadrangularPrism: '<path d="M5 8h9v13H5zM5 8l4-4h9v13l-4 4M14 8l4-4" />',
  triangularPyramid: '<path d="M12 3L3 19l9 2 9-4zM12 3l0 18" />',
  quadrangularPyramid: '<path d="M12 3L3 16l6 4 12-2zM12 3l-3 17M12 3l9 15M3 16l4-3 14 5" />',
  cylinder: '<ellipse cx="12" cy="6" rx="7" ry="2.5" /><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6" />',
  cone: '<path d="M12 3L5 18c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5z" />',
};

/** Replace a hidden <select> with a row of radio-like chips that drive it. */
function buildChips(container) {
  const select = $(container.dataset.for);
  container.setAttribute('role', 'radiogroup');
  for (const option of select.options) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.value = option.value;
    chip.setAttribute('role', 'radio');
    const icon = ICONS[option.value];
    chip.innerHTML = (icon ? `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>` : '') + '<span></span>';
    chip.querySelector('span').textContent = option.textContent;
    chip.addEventListener('click', () => {
      if (select.value === option.value) return;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
    });
    container.appendChild(chip);
  }
}

function syncChips() {
  for (const container of document.querySelectorAll('.chips')) {
    const value = $(container.dataset.for).value;
    for (const chip of container.children) {
      const on = chip.dataset.value === value;
      chip.setAttribute('aria-checked', String(on));
      chip.tabIndex = on ? 0 : -1;
    }
  }
}

// Arrow keys move between chips, as in a native radio group.
function onChipKeydown(event) {
  const chip = event.target.closest('.chip');
  if (!chip || !['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  const chips = [...chip.parentElement.children];
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
  const next = chips[(chips.indexOf(chip) + step + chips.length) % chips.length];
  next.click();
  next.focus();
}

const TRIANGLE_PRESETS = {
  equilateral: { 'sss-a': 50, 'sss-b': 50, 'sss-c': 50 },
  right345: { 'sss-a': 40, 'sss-b': 30, 'sss-c': 50 },
  isosceles: { 'sss-a': 40, 'sss-b': 60, 'sss-c': 60 },
};

function applyTrianglePreset(name) {
  $('triangle-method').value = 'sss';
  for (const [id, value] of Object.entries(TRIANGLE_PRESETS[name])) $(id).value = value;
  if (name === 'right345') $('ann-right-angles').value = 'auto';
  $('panel').dispatchEvent(new Event('input'));
}

// Highlight empty / out-of-range numbers. Native :invalid is not used because it
// also flags harmless step mismatches (e.g. 40 against min=0.01 step=0.1).
function markInvalidFields() {
  for (const el of document.querySelectorAll('#panel input[type="number"], #export-bar input[type="number"]')) {
    const v = el.validity;
    const bad = v.valueMissing || v.badInput || v.rangeUnderflow || v.rangeOverflow;
    if (bad) el.setAttribute('aria-invalid', 'true');
    else el.removeAttribute('aria-invalid');
  }
}

// ---------- sliders ----------

/** Pair every <input data-slider="min,max,step"> with a range slider. */
function buildSliders() {
  for (const input of document.querySelectorAll('input[data-slider]')) {
    const [min, max, step] = input.dataset.slider.split(',');
    const range = Object.assign(document.createElement('input'), { type: 'range', min, max, step, tabIndex: -1 });
    range.className = 'slider';
    range.setAttribute('aria-hidden', 'true');
    const snap = Number(input.dataset.snap) || 0;
    if (snap) {
      // Tick marks at the common angles, and a gentle pull toward them while dragging.
      const list = document.createElement('datalist');
      list.id = `${input.id}-ticks`;
      for (let v = Math.ceil(Number(min) / snap) * snap; v <= Number(max); v += snap) {
        list.append(Object.assign(document.createElement('option'), { value: String(v) }));
      }
      range.setAttribute('list', list.id);
      range.after(list);
    }
    range.addEventListener('input', () => {
      let v = Number(range.value);
      if (snap) {
        const near = Math.round(v / snap) * snap;
        if (Math.abs(v - near) <= snap * 0.15 && near >= Number(min) && near <= Number(max)) v = near;
      }
      input.value = String(v);
    });
    const pair = document.createElement('div');
    pair.className = 'slider-pair';
    input.before(pair);
    // The number comes first in the DOM so the surrounding <label> names it (a
    // label targets its first labelable descendant); CSS puts the slider on the left.
    pair.append(input, range);
  }
}

function syncSliders() {
  for (const range of document.querySelectorAll('.slider-pair .slider')) {
    const value = readNumber(range.previousElementSibling);
    if (Number.isFinite(value)) range.value = value;
  }
}

// ---------- steppers ----------

// Native number spinners are tiny (or missing) on touch screens, so every free
// number field without a slider gets large −/+ buttons. Holding a button repeats.
const STEPPER_SKIP = new Set(['png-custom-width']);

/** Step used by −/+ and the arrow keys: 1 for lengths (their `step` is 0.1 for typing). */
function nudgeStep(input) {
  return Number(input.dataset.nudge || (Number(input.step) >= 1 ? input.step : 1));
}

/**
 * Move to the next multiple of `step` in `direction` (snap): 40.3 + → 41, − → 40.
 * `multiplier` scales the step (Shift = ×10, Alt = ×0.1 from the keyboard).
 */
function nudge(input, direction, multiplier = 1) {
  const step = nudgeStep(input) * multiplier;
  const current = readNumber(input);
  const base = Number.isFinite(current) ? current : 0;
  const k = base / step;
  const snapped = Math.abs(k - Math.round(k)) < 1e-9 ? Math.round(k) : direction > 0 ? Math.floor(k) : Math.ceil(k);
  let value = (snapped + direction) * step;
  if (input.min !== '') value = Math.max(Number(input.min), value);
  if (input.max !== '') value = Math.min(Number(input.max), value);
  input.value = String(Number(value.toFixed(6)));
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function addStepper(input) {
  if (input.closest('.stepper, .slider-pair') || STEPPER_SKIP.has(input.id)) return;
  const wrap = document.createElement('div');
  wrap.className = 'stepper';
  const name = input.closest('.field')?.querySelector('span')?.textContent ?? '値';
  const button = (direction) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'stepper-btn';
    b.textContent = direction > 0 ? '+' : '−';
    b.title = `${name}を${direction > 0 ? '増やす' : '減らす'}`;
    // A pointer shortcut only, like the sliders: keyboard and screen-reader users
    // use the number field itself (arrow keys), and hiding the buttons keeps
    // them out of the field's accessible name.
    b.tabIndex = -1;
    b.setAttribute('aria-hidden', 'true');
    let timer = 0;
    const stop = () => clearTimeout(timer);
    const repeat = (delay) => {
      nudge(input, direction);
      timer = setTimeout(() => repeat(70), delay);
    };
    b.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || input.readOnly) return;
      event.preventDefault(); // keep focus (and the on-screen keyboard) where it was
      repeat(450);
    });
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(type, stop);
    b.addEventListener('contextmenu', (event) => event.preventDefault()); // long press = repeat, not a menu
    return b;
  };
  input.before(wrap);
  // Input first, as in buildSliders, so the <label> clicks focus it instead of pressing −.
  const minus = button(-1);
  minus.classList.add('stepper-minus');
  wrap.append(input, minus, button(1));
}

// Arrow keys in number fields: same step and snapping as the −/+ buttons
// (the native step of 0.1 is too fine for lengths). Shift = ×10, Alt = ×0.1.
function onNumberKeydown(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.type !== 'number' || input.readOnly) return;
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  if (event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  nudge(input, event.key === 'ArrowUp' ? 1 : -1, event.shiftKey ? 10 : event.altKey ? 0.1 : 1);
}

function buildSteppers(root = document) {
  for (const input of root.querySelectorAll('input[type="number"]:not([data-slider])')) {
    if (input.closest('#panel .field')) addStepper(input);
  }
}

// ---------- triangle helper ----------

// Schematic of which parts each construction method takes (given = accent).
const TRIANGLE_GIVEN = {
  sss: { sides: ['AB', 'CA', 'BC'], angles: [] },
  sas: { sides: ['AB', 'CA'], angles: ['A'] },
  asa: { sides: ['AB'], angles: ['A', 'B'] },
};

function renderTriangleDiagram() {
  const given = TRIANGLE_GIVEN[$('triangle-method').value];
  const P = { A: [30, 100], B: [190, 100], C: [80, 22] };
  const side = (name) => {
    const [p, q] = [P[name[0]], P[name[1]]];
    return `<line x1="${p[0]}" y1="${p[1]}" x2="${q[0]}" y2="${q[1]}" class="${given.sides.includes(name) ? 'given' : 'other'}" />`;
  };
  const arc = (v) => {
    const [cx, cy] = P[v];
    const [a, b] = v === 'A' ? [P.B, P.C] : [P.C, P.A];
    const at = (q) => {
      const d = Math.hypot(q[0] - cx, q[1] - cy);
      return [cx + ((q[0] - cx) * 18) / d, cy + ((q[1] - cy) * 18) / d].map((n) => n.toFixed(1));
    };
    const [p1, p2] = [at(a), at(b)];
    return `<path d="M${p1} A18 18 0 0 0 ${p2}" class="given" fill="none" />`;
  };
  const label = (v, dx, dy) => `<text x="${P[v][0] + dx}" y="${P[v][1] + dy}" class="${given.angles.includes(v) ? 'given-label' : ''}">${v}</text>`;
  $('triangle-diagram').innerHTML = `<svg viewBox="0 0 220 120">${['AB', 'BC', 'CA'].map(side).join('')}${given.angles.map(arc).join('')}${label('A', -14, 12)}${label('B', 6, 12)}${label('C', -4, -8)}</svg>`;
}

const fmt = (v) => String(Number(v.toFixed(2)));

function showTriangleMeasures(points) {
  if (!points) {
    $('triangle-measures').textContent = '';
    return;
  }
  const { sides, angles } = triangleMeasures(points);
  $('triangle-measures').textContent =
    `辺: AB = ${fmt(sides.AB)}, BC = ${fmt(sides.BC)}, CA = ${fmt(sides.CA)}　` +
    `角: A = ${fmt(angles.A)}°, B = ${fmt(angles.B)}°, C = ${fmt(angles.C)}°`;
}

// ---------- toast ----------

let toastTimer = 0;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('is-error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2500);
}


/** 押したボタンの中で結果を示し、1.5 秒で元に戻す（DESIGN.md「4. 部品」押した結果） */
function flashDone(btn, label, spoken = label) {
  if (btn.dataset.label === undefined) btn.dataset.label = btn.innerHTML;
  btn.innerHTML = '<span class="et-i et-i-check" aria-hidden="true"></span>' + label;
  btn.classList.add('is-done');
  let live = document.getElementById('et-live');
  if (!live) { live = document.createElement('p'); live.id = 'et-live'; live.className = 'et-live'; live.setAttribute('role', 'status'); document.body.append(live); }
  live.textContent = spoken;
  clearTimeout(Number(btn.dataset.timer));
  btn.dataset.timer = String(setTimeout(() => {
    btn.innerHTML = btn.dataset.label ?? '';
    delete btn.dataset.label;
    btn.classList.remove('is-done');
  }, 1500));
}

// ---------- URL state ----------

function collectState() {
  const state = { mode };
  for (const el of formRoots().flatMap((root) => [...root.querySelectorAll('input[id], select[id]')])) {
    state[el.id] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value;
  }
  document.querySelectorAll('.general-length').forEach((el, i) => (state[`gl${i}`] = el.value));
  document.querySelectorAll('.general-heading').forEach((el, i) => (state[`gh${i}`] = el.value));
  for (const el of document.querySelectorAll('.shape3d-field')) state[`d.${el.dataset.key}`] = el.value;
  for (const el of document.querySelectorAll('.net-field')) state[`n.${el.dataset.key}`] = el.value;
  return state;
}

function applyState(state) {
  const setValue = (el, value) => {
    if (el.type === 'checkbox') el.checked = value === '1';
    else el.value = value;
  };
  // Controls that rebuild other fields go first.
  for (const id of ['general-count', 'shape3d-type', 'net-type']) if (id in state) setValue($(id), state[id]);
  buildGeneralEdgeInputs();
  buildShape3DFields();
  buildNetFields();
  for (const [key, value] of Object.entries(state)) {
    const el = document.getElementById(key);
    if (el && inForm(el) && el.matches('input, select')) setValue(el, value);
  }
  const lengths = document.querySelectorAll('.general-length');
  const headings = document.querySelectorAll('.general-heading');
  lengths.forEach((el, i) => {
    if (`gl${i}` in state) el.value = state[`gl${i}`];
    if (`gh${i}` in state) headings[i].value = state[`gh${i}`];
  });
  if (Object.keys(state).some((k) => /^g[lh]\d/.test(k))) $('general-edges').dataset.edited = 'true';
  for (const el of document.querySelectorAll('.shape3d-field')) {
    const key = `d.${el.dataset.key}`;
    if (key in state) el.value = state[key];
  }
  for (const el of document.querySelectorAll('.net-field')) {
    const key = `n.${el.dataset.key}`;
    if (key in state) el.value = state[key];
  }
  if (['2d', '3d', 'net'].includes(state.mode)) mode = state.mode;
}

// Debounced: browsers throttle rapid history.replaceState calls (typing fires one render per key).
let urlTimer = 0;
function writeUrlState() {
  if (restoring) return;
  clearTimeout(urlTimer);
  urlTimer = setTimeout(writeUrlStateNow, 250);
}

// ---------- undo / redo ----------
// Snapshots of the whole form, recorded at the same debounced moments as the URL
// (so one drag of a slider or one typed number is one step).
const undoStack = [];
const redoStack = [];
const UNDO_LIMIT = 100;
let lastSnapshot = null;

function recordSnapshot(state) {
  const key = JSON.stringify(state);
  if (key === lastSnapshot) return;
  if (lastSnapshot !== null) {
    undoStack.push(lastSnapshot);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack.length = 0;
  }
  lastSnapshot = key;
  updateUndoButtons();
}

function updateUndoButtons() {
  if (!$('btn-undo')) return;
  $('btn-undo').disabled = undoStack.length === 0;
  $('btn-redo').disabled = redoStack.length === 0;
}

function restoreSnapshot(key) {
  clearTimeout(urlTimer);
  delete $('general-edges').dataset.edited;
  restoring = true;
  applyState(JSON.parse(key));
  restoring = false;
  lastSnapshot = key;
  setMode(mode);
  syncVisibility();
  render();
  writeUrlStateNow(true);
  updateUndoButtons();
}

function undo() {
  flushPendingSnapshot();
  if (!undoStack.length) return;
  redoStack.push(lastSnapshot);
  restoreSnapshot(undoStack.pop());
}

function redo() {
  flushPendingSnapshot();
  if (!redoStack.length) return;
  undoStack.push(lastSnapshot);
  restoreSnapshot(redoStack.pop());
}

/** Record an edit that is still waiting for the debounce, so undo goes back past it. */
function flushPendingSnapshot() {
  if (!urlTimer) return;
  clearTimeout(urlTimer);
  writeUrlStateNow();
}

function writeUrlStateNow(skipSnapshot = false) {
  urlTimer = 0;
  const state = collectState();
  if (!skipSnapshot) recordSnapshot(state);
  const hash = encodeState(state, defaults);
  const url = location.pathname + location.search + (hash ? `#${hash}` : '');
  if (url !== location.pathname + location.search + location.hash) history.replaceState(null, '', url);
}

/** ASCII file name (without extension); Chromium drops non-ASCII download names. */
function fileBaseName() {
  if (mode === '2d') {
    const type = $('shape2d-type').value;
    if (type === 'regular') return `regular-${$('regular-sides').value}gon`;
    if (type === 'triangle') return `triangle-${$('triangle-method').value}`;
    if (type === 'general') return `polygon-${document.querySelectorAll('.general-length').length}`;
    return type;
  }
  if (mode === 'net') return `net-${$('net-type').value.slice(3).toLowerCase()}`;
  return `${$('shape3d-type').value}_${$('projection-type').value}`;
}

/** A short Japanese label for the current figure (shown under the preview). */
function figureName() {
  if (mode === '2d') {
    const type = $('shape2d-type').value;
    if (type === 'regular') return `正${$('regular-sides').value}角形`;
    if (type === 'general') return `${document.querySelectorAll('.general-length').length}角形`;
    return $('shape2d-type').selectedOptions[0].textContent;
  }
  const label = (id) => $(id).selectedOptions[0].textContent;
  if (mode === 'net') return `${label('net-type')}の展開図`;
  return `${label('shape3d-type')}_${label('projection-type')}`;
}

function currentStyle() {
  const fillMode = $('style-fill-mode').value;
  const fill = { none: 'none', white: '#ffffff', hatch: 'hatch' }[fillMode] ?? $('style-fill-color').value;
  const strokeWidth = readNumber($('style-stroke-width'));
  return {
    stroke: $('style-stroke').value,
    strokeWidth: strokeWidth > 0 ? strokeWidth : 2,
    fill,
    fixedScale: realScaleMm() ? realScaleMm() * PX_PER_MM : null,
  };
}

/** mm per input unit in 実寸 mode, or null (自動 mode / invalid input). */
function realScaleMm() {
  if ($('size-mode').value !== 'real') return null;
  const mm = readNumber($('scale-mm'));
  return mm > 0 && mm <= 100 ? mm : null;
}

const pxToMm = (px) => (px * 25.4) / 96;
const fmtMm = (px) => `${+pxToMm(px).toFixed(1)}`;

// ---------- 2D ----------

function buildGeneralEdgeInputs() {
  const count = Math.max(3, Math.min(20, Math.round(num('general-count')) || 3));
  const container = $('general-edges');
  // Once the user has edited an edge, keep those values for the edges that
  // survive a count change; untouched defaults are regenerated for the new count.
  const edited = container.dataset.edited === 'true';
  const kept = !edited ? [] : [...container.querySelectorAll('.edge-row')].slice(1).map((row) => ({
    length: row.querySelector('.general-length').value,
    heading: row.querySelector('.general-heading').value,
  }));
  if (container.children.length - 1 === count) return;
  container.innerHTML = '';
  const header = document.createElement('div');
  header.className = 'edge-row';
  header.innerHTML = '<span></span><span>長さ</span><span>方向角(度)</span>';
  container.appendChild(header);
  for (let i = 0; i < count; i++) {
    // Defaults trace a regular polygon; 10 decimals keeps it within the closure tolerance.
    const heading = i < kept.length ? kept[i].heading : Number(((360 / count) * i).toFixed(10));
    const length = i < kept.length ? kept[i].length : '40';
    const row = document.createElement('div');
    row.className = 'edge-row';
    row.innerHTML = `
      <span>辺${i + 1}</span>
      <input type="number" required class="general-length" min="0.01" step="0.1" value="${escapeHtml(length)}" aria-label="辺${i + 1}の長さ" />
      <input type="number" required class="general-heading" step="any" value="${escapeHtml(heading)}" aria-label="辺${i + 1}の方向角" />
    `;
    container.appendChild(row);
  }
}

function formatError(value) {
  return value < 0.001 ? value.toExponential(2) : value.toFixed(3);
}

function compute2DShape() {
  const type = $('shape2d-type').value;
  for (const el of document.querySelectorAll('#panel-2d .error-message')) el.textContent = '';

  // Shapes given by a few numbers; a failure is shown in `#<type>-error`.
  const simple = {
    rectangle: () => rectangle({ width: readNumber($('rect-width')), height: readNumber($('rect-height')) }),
    parallelogram: () =>
      parallelogram({ base: readNumber($('para-base')), side: readNumber($('para-side')), angleDeg: readNumber($('para-angle')) }),
    trapezoid: () =>
      trapezoid({
        bottom: readNumber($('trap-bottom')),
        top: readNumber($('trap-top')),
        height: readNumber($('trap-height')),
        offset: readNumber($('trap-offset')),
      }),
    sector: () => sector({ radius: readNumber($('sector-radius')), angleDeg: readNumber($('sector-angle')) }),
  };
  if (type in simple) {
    const result = simple[type]();
    if (!result.ok) {
      $(`${type}-error`).textContent = result.reason;
      return null;
    }
    return type === 'sector' ? { circular: result } : { points: result.points, closed: true };
  }
  if (type === 'circle') {
    const radius = readNumber($('circle-radius'));
    if (!(radius > 0)) {
      $('circle-error').textContent = '半径は正の数で入力してください。';
      return null;
    }
    return { circular: { radius } };
  }

  if (type === 'regular') {
    const sides = readNumber($('regular-sides'));
    const sideLength = readNumber($('regular-side-length'));
    const rotationDeg = readNumber($('regular-rotation'));
    if (!(Number.isInteger(sides) && sides >= 3 && sides <= 20)) {
      $('regular-error').textContent = '頂点数は3〜20の整数で入力してください。';
      return null;
    }
    if (!(sideLength > 0)) {
      $('regular-error').textContent = '一辺の長さは正の数で入力してください。';
      return null;
    }
    const { points } = regularPolygon({ sides, sideLength, rotationDeg: Number.isFinite(rotationDeg) ? rotationDeg : 0 });
    return { points, closed: true };
  }

  if (type === 'triangle') {
    const method = $('triangle-method').value;
    let result;
    if (method === 'sss') {
      result = triangleFromSSS({ a: readNumber($('sss-a')), b: readNumber($('sss-b')), c: readNumber($('sss-c')) });
    } else if (method === 'sas') {
      result = triangleFromSAS({ sideA: readNumber($('sas-a')), angleA: readNumber($('sas-angle')), sideB: readNumber($('sas-b')) });
    } else {
      result = triangleFromASA({ side: readNumber($('asa-side')), angleA: readNumber($('asa-angle-a')), angleB: readNumber($('asa-angle-b')) });
    }
    if (!result.ok) {
      $('triangle-error').textContent = result.reason;
      showTriangleMeasures(null);
      return null;
    }
    showTriangleMeasures(result.points);
    return { points: result.points, closed: true };
  }

  const lengthInputs = [...document.querySelectorAll('.general-length')];
  const headingInputs = [...document.querySelectorAll('.general-heading')];
  const autoClose = $('general-autoclose').checked;
  lengthInputs.at(-1).readOnly = headingInputs.at(-1).readOnly = autoClose;
  const lengths = lengthInputs.map(readNumber);
  const headingsDeg = headingInputs.map(readNumber);
  if (autoClose) {
    const last = closingEdge({ lengths: lengths.slice(0, -1), headingsDeg: headingsDeg.slice(0, -1) });
    if (!last.ok) {
      $('general-error').textContent = last.reason;
      return null;
    }
    lengths[lengths.length - 1] = last.length;
    headingsDeg[headingsDeg.length - 1] = last.headingDeg;
    lengthInputs.at(-1).value = Number(last.length.toFixed(6));
    headingInputs.at(-1).value = Number(last.headingDeg.toFixed(6));
  }
  const result = generalPolygon({ lengths, headingsDeg });
  if (!result.ok) {
    $('general-error').textContent = result.reason;
    return null;
  }
  if (!result.closed) {
    $('general-error').textContent = `閉じていません（閉合誤差 ${formatError(result.closureError)}）`;
  }
  return { points: result.points, closed: result.closed };
}

/** Annotation options for buildScene2D, or null when every annotation is off. */
function currentAnnotation() {
  const lengths = $('ann-lengths').checked ? $('ann-length-style').value : 'none';
  const vertexNames = $('ann-vertex-names').checked;
  const angles = $('ann-angles').checked;
  const rightAngles = $('ann-right-angles').value;
  const equalMarks = $('ann-equal-marks').checked;
  if (!vertexNames && !angles && !equalMarks && rightAngles !== 'auto' && lengths === 'none') return null;
  const decimals = readNumber($('ann-decimals'));
  const fontSize = readNumber($('ann-font-size'));
  return {
    vertexNames,
    angles,
    rightAngles,
    equalMarks,
    lengths,
    unit: $('ann-unit').value.trim(),
    decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 4 ? decimals : 1,
    fontSize: fontSize >= 6 && fontSize <= 72 ? fontSize : 18,
  };
}

/** Dimension options for buildScene3D, or null when the toggle is off. */
function currentDimensions3D() {
  if (!$('dim3d-show').checked) return null;
  const decimals = readNumber($('dim3d-decimals'));
  const fontSize = readNumber($('dim3d-font-size'));
  return {
    show: true,
    unit: $('dim3d-unit').value.trim(),
    decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 4 ? decimals : 1,
    fontSize: fontSize >= 6 && fontSize <= 72 ? fontSize : 18,
  };
}

// ---------- 3D ----------

const SHAPE3D_FIELDS = {
  cube: [{ id: 'size', label: '一辺の長さ', value: 60 }],
  box: [
    { id: 'width', label: '幅', value: 80 },
    { id: 'height', label: '高さ', value: 50 },
    { id: 'depth', label: '奥行き', value: 40 },
  ],
  triangularPrism: [
    { id: 'sideLength', label: '底面の一辺', value: 50 },
    { id: 'height', label: '高さ', value: 70 },
  ],
  quadrangularPrism: [
    { id: 'width', label: '幅', value: 60 },
    { id: 'depth', label: '奥行き', value: 60 },
    { id: 'height', label: '高さ', value: 90 },
  ],
  triangularPyramid: [
    { id: 'sideLength', label: '底面の一辺', value: 60 },
    { id: 'height', label: '高さ', value: 70 },
  ],
  quadrangularPyramid: [
    { id: 'baseWidth', label: '底面の一辺', value: 60 },
    { id: 'height', label: '高さ', value: 70 },
  ],
  cylinder: [
    { id: 'radius', label: '半径', value: 30 },
    { id: 'height', label: '高さ', value: 70 },
  ],
  cone: [
    { id: 'radius', label: '半径', value: 35 },
    { id: 'height', label: '高さ', value: 70 },
  ],
};

function buildShape3DFields() {
  const container = $('shape3d-params');
  container.innerHTML = '';
  for (const field of SHAPE3D_FIELDS[$('shape3d-type').value]) {
    const label = document.createElement('label');
    label.className = 'field';
    label.innerHTML = `<span>${field.label}</span><input type="number" required class="shape3d-field" data-key="${field.id}" min="0.01" step="0.5" value="${field.value}" />`;
    container.appendChild(label);
  }
  buildSteppers(container);
}

// ---------- nets ----------

const NET_FIELDS = {
  netCube: [{ id: 'size', label: '一辺の長さ', value: 40 }],
  netBox: [
    { id: 'width', label: '横', value: 50 },
    { id: 'depth', label: '奥行き', value: 30 },
    { id: 'height', label: '高さ', value: 40 },
  ],
  netCylinder: [
    { id: 'radius', label: '底面の半径', value: 10 },
    { id: 'height', label: '高さ', value: 30 },
  ],
  netCone: [
    { id: 'radius', label: '底面の半径', value: 10 },
    { id: 'slant', label: '母線の長さ', value: 30 },
  ],
};

const NET_DIM_HINTS = {
  netCube: '一辺の長さを1か所に表示します。',
  netBox: '横・奥行き・高さをそれぞれ1か所に表示します。',
  netCylinder: '側面の横（底面の円周）・高さ・底面の半径を表示します。',
  netCone: '母線・底面の半径と、側面のおうぎ形の中心角を表示します。',
};

function buildNetFields() {
  const container = $('net-params');
  container.innerHTML = '';
  for (const field of NET_FIELDS[$('net-type').value]) {
    const label = document.createElement('label');
    label.className = 'field';
    label.innerHTML = `<span>${field.label}</span><input type="number" required class="net-field" data-key="${field.id}" min="0.01" step="0.5" value="${field.value}" />`;
    container.appendChild(label);
  }
  buildSteppers(container);
}

function computeNet() {
  $('net-error').textContent = '';
  const params = {};
  for (const input of document.querySelectorAll('.net-field')) params[input.dataset.key] = readNumber(input);
  const type = $('net-type').value;
  if (type === 'netCylinder') params.pi = $('net-pi').value === 'pi' ? Math.PI : 3.14;
  const factory = { netCube: 'cube', netBox: 'box', netCylinder: 'cylinder', netCone: 'cone' }[type];
  const net = NET_FACTORIES[factory](params);
  if (!net.ok) {
    $('net-error').textContent = net.reason;
    return null;
  }
  return net;
}

function currentNetDimensions() {
  if (!$('netdim-show').checked) return null;
  const decimals = readNumber($('netdim-decimals'));
  const fontSize = readNumber($('netdim-font-size'));
  return {
    show: true,
    lengths: $('netdim-style').value,
    unit: $('netdim-unit').value.trim(),
    decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 4 ? decimals : 1,
    fontSize: fontSize >= 6 && fontSize <= 72 ? fontSize : 18,
  };
}

function compute3DShape() {
  $('shape3d-error').textContent = '';
  $('oblique-error').textContent = '';
  const params = {};
  for (const input of document.querySelectorAll('.shape3d-field')) {
    params[input.dataset.key] = readNumber(input);
  }
  if (!Object.values(params).every((v) => v > 0)) {
    $('shape3d-error').textContent = '寸法はすべて正の数で入力してください。';
    return null;
  }
  const projection = $('projection-type').value;
  const options = {};
  if (projection === 'oblique') {
    const angleDeg = readNumber($('oblique-angle'));
    const scale = readNumber($('oblique-scale'));
    if (!Number.isFinite(angleDeg) || !(scale > 0 && scale <= 2)) {
      $('oblique-error').textContent = '角度は数値、奥行き倍率は0より大きく2以下で入力してください。';
      return null;
    }
    Object.assign(options, { angleDeg, scale });
  }
  return { shape: $('shape3d-type').value, params, projection, options };
}

// ---------- render ----------

function render() {
  const style = currentStyle();
  let scene = null;
  if (mode === '2d') {
    const shape = compute2DShape();
    if (shape?.circular) scene = buildSceneCircular(shape.circular, style, currentAnnotation());
    else if (shape) scene = buildScene2D(shape.points, shape.closed, style, currentAnnotation());
  } else if (mode === 'net') {
    const net = computeNet();
    if (net) scene = buildSceneNet(net, style, { foldLines: $('net-fold').value }, currentNetDimensions());
  } else {
    const input = compute3DShape();
    if (input) {
      scene = buildScene3D(
        input.shape,
        input.params,
        input.projection,
        input.options,
        { ...style, hiddenLineMode: $('hidden-line-mode').value },
        currentDimensions3D(),
      );
    }
  }
  const real = Boolean(realScaleMm());
  // 実寸 selected but the scale is unusable: never fall back to auto fit silently.
  const badScale = $('size-mode').value === 'real' && !real;
  if (badScale) scene = null;
  current = scene
    ? { svg: renderSvgString(scene, { physicalSize: real }), width: scene.width, height: scene.height, real }
    : null;
  $('preview').innerHTML = current
    ? current.svg
    : badScale
      ? '<p class="preview-empty">縮尺（入力値 1 = ○ mm）には 0 より大きく 100 以下の数を入れてください。</p>'
      : '<p class="preview-empty">図形を描けません。左側の赤いメッセージの項目を確認してください。</p>';
  $('preview-caption').textContent = !current
    ? ''
    : current.real
      ? `${figureName()}（実寸 ${fmtMm(current.width)} × ${fmtMm(current.height)} mm）`
      : `${figureName()}（${current.width} × ${current.height} px 基準）`;
  markInvalidFields();
  updateExportInfo();
  writeUrlState();
}

function pngSize() {
  if (!current) return null;
  if (current.real) {
    const dpi = Number($('png-dpi').value);
    const width = Math.round((current.width / 96) * dpi);
    const height = Math.round((current.height / 96) * dpi);
    const ok = (v) => v >= 16 && v <= MAX_PNG_SIDE;
    return ok(width) && ok(height) ? { width, height, dpi } : null;
  }
  const choice = $('png-resolution').value;
  const width =
    choice === 'custom'
      ? Math.round(readNumber($('png-custom-width')))
      : current.width * Number(choice);
  const height = Math.round((width * current.height) / current.width);
  const inRange = (v) => v >= 16 && v <= MAX_PNG_SIDE;
  return inRange(width) && inRange(height) ? { width, height } : null;
}

function updateExportInfo() {
  const real = $('size-mode').value === 'real';
  $('scale-mm-field').hidden = !real;
  $('png-dpi-field').hidden = !real;
  $('png-resolution-field').hidden = real;
  $('png-custom-width-field').hidden = real || $('png-resolution').value !== 'custom';
  const size = pngSize();
  $('btn-save-svg').disabled = !current;
  $('btn-copy-png').disabled = !size;
  $('btn-save-png').disabled = !size;
  if (!current) {
    $('png-size-info').textContent = '図形が生成されていないため保存できません。';
  } else if (!size) {
    $('png-size-info').textContent = `出力サイズは縦横とも16〜${MAX_PNG_SIDE}pxの範囲になるよう指定してください。`;
  } else {
    $('png-size-info').textContent = size.dpi
      ? `出力サイズ: ${size.width} × ${size.height} px（${size.dpi} dpi で ${fmtMm(current.width)} × ${fmtMm(current.height)} mm）`
      : `出力サイズ: ${size.width} × ${size.height} px`;
  }
}

// ---------- wiring ----------

function setMode(newMode) {
  mode = newMode;
  $('panel-2d').hidden = mode !== '2d';
  $('panel-3d').hidden = mode !== '3d';
  $('panel-net').hidden = mode !== 'net';
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  syncChips();
  render();
}

function syncVisibility() {
  const type2d = $('shape2d-type').value;
  $('fieldset-regular').hidden = type2d !== 'regular';
  $('fieldset-triangle').hidden = type2d !== 'triangle';
  $('fieldset-general').hidden = type2d !== 'general';
  for (const type of ['rectangle', 'parallelogram', 'trapezoid', 'circle', 'sector']) $(`fieldset-${type}`).hidden = type2d !== type;
  // A circle has no corners or edges to compare.
  for (const id of ['ann-angles-field', 'ann-equal-marks-field', 'ann-right-angles-field']) $(id).hidden = type2d === 'circle';
  const method = $('triangle-method').value;
  $('triangle-sss').hidden = method !== 'sss';
  $('triangle-sas').hidden = method !== 'sas';
  $('triangle-asa').hidden = method !== 'asa';
  $('oblique-params').hidden = $('projection-type').value !== 'oblique';
  const anyAnnotation =
    ['ann-vertex-names', 'ann-lengths', 'ann-angles', 'ann-equal-marks'].some((id) => $(id).checked) ||
    $('ann-right-angles').value === 'auto';
  $('ann-options').hidden = !anyAnnotation;
  $('ann-length-style-field').hidden = !$('ann-lengths').checked;
  $('ann-unit-field').hidden = !$('ann-lengths').checked;
  $('dim3d-options').hidden = !$('dim3d-show').checked;
  const netType = $('net-type').value;
  $('net-fold-field').hidden = !['netCube', 'netBox'].includes(netType);
  $('net-pi-field').hidden = netType !== 'netCylinder';
  $('net-dim-hint').textContent = NET_DIM_HINTS[netType];
  $('netdim-options').hidden = !$('netdim-show').checked;
  $('style-fill-color').hidden = $('style-fill-mode').value !== 'custom';
  syncChips();
  syncSliders();
  renderTriangleDiagram();
}

function wireEvents() {
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });

  // Rebuild dynamic field lists before the generic handler below re-renders.
  $('general-count').addEventListener('input', buildGeneralEdgeInputs);
  $('general-edges').addEventListener('input', () => {
    $('general-edges').dataset.edited = 'true';
  });
  $('shape3d-type').addEventListener('input', buildShape3DFields);
  $('net-type').addEventListener('input', buildNetFields);

  // One delegated handler: any form change re-syncs visibility and re-renders.
  for (const root of formRoots()) {
    root.addEventListener('input', () => {
      syncVisibility();
      render();
    });
    root.addEventListener('keydown', onChipKeydown);
  }

  document.querySelectorAll('.chips').forEach(buildChips);

  // Phones: jump past the settings to the save buttons (a #fragment link would clobber the URL state).
  $('btn-jump-save').addEventListener('click', () => $('export-bar').scrollIntoView({ behavior: 'smooth' }));

  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  for (const root of formRoots()) root.addEventListener('keydown', onNumberKeydown);

  // Ctrl/Cmd+Z = undo, Ctrl/Cmd+Shift+Z or Ctrl+Y = redo (whole form, not one field).
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'z' && !event.shiftKey) {
      event.preventDefault();
      undo();
    } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
      event.preventDefault();
      redo();
    }
  });

  // Ctrl/Cmd+S saves the PNG instead of the page.
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!$('btn-save-png').disabled) $('btn-save-png').click();
    }
  });
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyTrianglePreset(btn.dataset.preset));
  });

  $('btn-copy-png').addEventListener('click', async () => {
    const size = pngSize();
    if (!current || !size) return;
    try {
      // Pass the Blob promise directly so Safari keeps the user-gesture context.
      const blob = svgToPngBlob(current.svg, {
        outputWidth: size.width,
        outputHeight: size.height,
        background: $('png-background').value,
        dpi: size.dpi,
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      flashDone($('btn-copy-png'), 'コピーしました', `PNG（${size.width} × ${size.height} px）をコピーしました`);
    } catch (err) {
      console.info(err);
      toast('このブラウザではクリップボードへのコピーができません。「PNGを保存」を使ってください。', true);
    }
  });

  $('btn-copy-link').addEventListener('click', async () => {
    clearTimeout(urlTimer);
    writeUrlStateNow();
    try {
      await navigator.clipboard.writeText(location.href);
      flashDone($('btn-copy-link'), 'コピーしました', 'この図のリンクをコピーしました');
    } catch {
      toast('リンクをコピーできませんでした。アドレスバーのURLをそのまま使えます。', true);
    }
  });

  $('btn-reset').addEventListener('click', () => {
    if (!confirm('すべての入力を初期値に戻しますか？')) return;
    delete $('general-edges').dataset.edited;
    clearTimeout(urlTimer);
    restoring = true;
    applyState(defaults);
    restoring = false;
    setMode(mode);
    syncVisibility();
    render();
    toast('初期値に戻しました');
  });

  $('btn-save-svg').addEventListener('click', () => {
    if (current) downloadSvg(current.svg, `${fileBaseName()}.svg`);
  });

  $('btn-save-png').addEventListener('click', async () => {
    const size = pngSize();
    if (!current || !size) return;
    const button = $('btn-save-png');
    button.disabled = true;
    try {
      await downloadPng(
        current.svg,
        { outputWidth: size.width, outputHeight: size.height, background: $('png-background').value, dpi: size.dpi },
        `${fileBaseName()}.png`,
      );
    } catch (err) {
      console.error(err);
      alert('PNGの生成に失敗しました: ' + err.message);
    } finally {
      updateExportInfo();
    }
  });
}

buildGeneralEdgeInputs();
buildShape3DFields();
buildNetFields();
buildSliders();
buildSteppers();
wireEvents();
defaults = collectState();
const initial = decodeState(location.hash);
if (Object.keys(initial).length) applyState(initial);
restoring = false;
syncVisibility();
setMode(mode);
