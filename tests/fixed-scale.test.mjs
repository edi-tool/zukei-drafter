/*
SPDX-License-Identifier: Apache-2.0
Copyright 2026 ISHIKAWA, Natsuki
Project: edi-tool
Source: https://github.com/edi-tool
Applies to original code; third-party materials and separately licensed content retain their terms.
*/
// 実寸（縮尺固定）出力: fixed scale fitting, mm-sized SVG, PNG pHYs metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScene2D, buildScene3D, computeFit, PX_PER_MM } from '../js/scene-builder.js';
import { renderSvgString } from '../js/render-svg.js';
import { setPngDpi } from '../js/export-png.js';

const square = (a) => [[0, 0], [a, 0], [a, a], [0, a]];

test('fixed scale keeps the size ratio between figures', () => {
  const s = { fixedScale: PX_PER_MM, margin: 0 };
  const small = buildScene2D(square(30), true, s);
  const large = buildScene2D(square(60), true, s);
  assert.ok(Math.abs(small.width - 30 * PX_PER_MM) <= 1);
  assert.ok(Math.abs(large.width - 60 * PX_PER_MM) <= 1);
  // Auto fit makes both the same size; fixed scale does not.
  assert.equal(buildScene2D(square(30), true).width, buildScene2D(square(60), true).width);
});

test('fixed scale also applies with annotations and in 3D', () => {
  const s = { fixedScale: 2, margin: 10 };
  const ann = buildScene2D(square(50), true, s, { vertexNames: true, sideLengths: 'value' });
  assert.equal(ann.meta.scale, 2);
  const cube = buildScene3D('cube', { size: 40 }, 'cabinet', {}, s);
  assert.equal(cube.meta.scale, 2);
});

test('computeFit without fixedScale is unchanged', () => {
  const bbox = { minX: 0, maxX: 10, minY: 0, maxY: 5 };
  assert.deepEqual(
    { ...computeFit(bbox, 800, 32), map: null },
    { ...computeFit(bbox, 800, 32, {}, null), map: null },
  );
});

test('physicalSize writes width/height in mm and keeps the viewBox', () => {
  const sceneObj = { width: 96, height: 192, items: [] };
  const svg = renderSvgString(sceneObj, { physicalSize: true });
  assert.match(svg, /width="25.4mm" height="50.8mm" viewBox="0 0 96 192"/);
  assert.match(renderSvgString(sceneObj), /width="96" height="192"/);
});

// Minimal valid PNG (1x1) to exercise the chunk rewrite.
const PNG_1x1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

function chunks(png) {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out = [];
  for (let p = 8; p < png.length; p += 12 + v.getUint32(p)) {
    out.push({ type: String.fromCharCode(...png.subarray(p + 4, p + 8)), pos: p, len: v.getUint32(p) });
  }
  return out;
}

test('setPngDpi inserts one pHYs after IHDR with the right density', () => {
  const once = setPngDpi(PNG_1x1, 350);
  const twice = setPngDpi(once, 300);
  for (const [png, dpi] of [[once, 350], [twice, 300]]) {
    const list = chunks(png);
    assert.deepEqual(list.map((c) => c.type), ['IHDR', 'pHYs', 'IDAT', 'IEND']);
    const v = new DataView(png.buffer, png.byteOffset);
    const ppm = v.getUint32(list[1].pos + 8);
    assert.equal(ppm, Math.round(dpi / 0.0254));
    assert.equal(png[list[1].pos + 16], 1);
  }
});
