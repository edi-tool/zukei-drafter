// Browser end-to-end check (development only; the app itself never needs it).
//   npm install && npm run test:e2e
// Serves the repo with a tiny static server, drives the UI with Playwright and
// verifies rendering, validation, PNG/SVG export and a clean console.
// Set CHROMIUM_PATH to use an already-installed Chromium instead of
// `npx playwright install chromium`.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = createServer(async (req, res) => {
  const path = normalize(join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
  if (!path.startsWith(ROOT)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const file = (await stat(path)).isDirectory() ? join(path, 'index.html') : path;
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(await readFile(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/`;

// Fall back to the cloud sessions' preinstalled Chromium when Playwright's own
// bundled build is missing (its version often differs from the preinstalled one).
const PREINSTALLED_CHROMIUM = '/opt/pw-browsers/chromium';
function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  if (existsSync(chromium.executablePath())) return undefined;
  return existsSync(PREINSTALLED_CHROMIUM) ? PREINSTALLED_CHROMIUM : undefined;
}
const browser = await chromium.launch({ executablePath: chromiumPath() });
const page = await browser.newPage({ acceptDownloads: true });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') errors.push(`console.${msg.type()}: ${msg.text()}`);
});

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

async function set(selector, value) {
  await page.fill(selector, String(value));
}
// Shape / method / projection pickers are chip buttons driving a hidden <select>.
async function choose(selectId, value) {
  await page.click(`.chips[data-for="${selectId}"] .chip[data-value="${value}"]`);
  assert.equal(await page.inputValue(`#${selectId}`), value);
}
const preview = () => page.locator('#preview').innerHTML();
const count = async (tag) => ((await preview()).match(new RegExp(`<${tag}[ >]`, 'g')) || []).length;
const dashed = async () => ((await preview()).match(/stroke-dasharray/g) || []).length;

function pngInfo(buffer) {
  assert.deepEqual([...buffer.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

try {
  await page.goto(baseUrl);
  await page.waitForSelector('#preview svg');

  await check('2D regular polygon renders by default', async () => {
    assert.equal(await count('polygon'), 1);
  });

  await check('annotations are off by default (no text, options hidden)', async () => {
    assert.equal(await count('text'), 0);
    assert.equal(await page.locator('#ann-options').isVisible(), false);
    for (const id of ['#ann-vertex-names', '#ann-lengths', '#ann-angles']) assert.equal(await page.isChecked(id), false);
  });

  await check('only the selected shape\'s inputs are visible (hidden attribute is honored)', async () => {
    const visible = async () => ({
      regular: await page.locator('#fieldset-regular').isVisible(),
      triangle: await page.locator('#fieldset-triangle').isVisible(),
      general: await page.locator('#fieldset-general').isVisible(),
    });
    assert.deepEqual(await visible(), { regular: true, triangle: false, general: false });
    await choose('shape2d-type', 'general');
    assert.deepEqual(await visible(), { regular: false, triangle: false, general: true });
    assert.equal(await page.locator('#png-custom-width-field').isVisible(), false);
    await choose('shape2d-type', 'regular');
  });

  await check('2D SSS triangle: valid, then impossible, then empty input', async () => {
    await choose('shape2d-type', 'triangle');
    await set('#sss-a', 3);
    await set('#sss-b', 4);
    await set('#sss-c', 5);
    assert.equal(await count('polygon'), 1);
    assert.equal(await page.locator('#triangle-error').innerText(), '');
    await set('#sss-c', 10);
    assert.match(await page.locator('#triangle-error').innerText(), /成立条件/);
    assert.equal(await count('svg'), 0);
    assert.ok(await page.locator('#btn-save-png').isDisabled());
    await set('#sss-c', '');
    assert.match(await page.locator('#triangle-error').innerText(), /正の数/);
  });

  await check('2D general polygon: defaults close for 7 edges, editing opens it', async () => {
    await choose('shape2d-type', 'general');
    await set('#general-count', 7);
    assert.equal(await page.locator('#general-error').innerText(), '');
    assert.equal(await count('polygon'), 1);
    await page.locator('.general-length').first().fill('55');
    assert.match(await page.locator('#general-error').innerText(), /閉じていません（閉合誤差 15\.000）/);
    assert.equal(await count('polyline'), 1);
    // Changing the edge count keeps what was typed for the surviving edges.
    await set('#general-count', 8);
    assert.equal(await page.locator('.general-length').count(), 8);
    assert.equal(await page.locator('.general-length').first().inputValue(), '55');
    await set('#general-count', 7);
    assert.equal(await page.locator('.general-length').first().inputValue(), '55');
  });

  await check('annotations: vertex names, lengths (label / dimension line), angles, then off again', async () => {
    await choose('shape2d-type', 'triangle');
    await choose('triangle-method', 'sss');
    await set('#sss-a', 3);
    await set('#sss-b', 4);
    await set('#sss-c', 5);
    const plain = await preview();
    const textsNow = () => page.$$eval('#preview svg text', (els) => els.map((e) => e.textContent).sort());

    await page.check('#ann-vertex-names');
    assert.deepEqual(await textsNow(), ['A', 'B', 'C']);
    assert.equal(await page.locator('#ann-options').isVisible(), true);
    assert.equal(await page.locator('#ann-unit').isVisible(), false, 'unit only applies to lengths');

    await page.check('#ann-lengths');
    await set('#ann-unit', 'cm');
    assert.deepEqual(await textsNow(), ['3cm', '4cm', '5cm', 'A', 'B', 'C']);
    await choose('ann-length-style', 'dimension');
    assert.equal(await count('line'), 9, '2 extension lines + 1 dimension line per edge');
    assert.equal(await count('polygon'), 1 + 6, 'figure + 2 arrowheads per edge');

    await page.check('#ann-angles');
    await set('#ann-decimals', 0);
    assert.deepEqual(await textsNow(), ['37°', '3cm', '4cm', '53°', '5cm', '90°', 'A', 'B', 'C']);
    assert.ok(!(await preview()).includes('NaN'));

    await page.uncheck('#ann-vertex-names');
    await page.uncheck('#ann-lengths');
    await page.uncheck('#ann-angles');
    assert.equal(await preview(), plain, 'all off gives the plain figure again');
    assert.equal(await page.locator('#ann-options').isVisible(), false);
  });

  await check('right-angle mark: "auto" detects the 90° corner of a 3-4-5 triangle and suppresses its angle label', async () => {
    const textsNow = () => page.$$eval('#preview svg text', (els) => els.map((e) => e.textContent).sort());

    // Right-angle marks work even with the angle arcs/labels turned off.
    assert.equal(await page.locator('#ann-options').isVisible(), false);
    await choose('ann-right-angles', 'auto');
    assert.equal(await page.locator('#ann-options').isVisible(), true, 'font-size etc. become relevant once a mark can be drawn');
    assert.equal(await count('text'), 0, 'no angle labels are drawn just for the mark');
    const linesWithMarkOnly = await count('line');
    assert.ok(linesWithMarkOnly > 0, 'the mark itself is drawn as line segments');

    await page.check('#ann-angles');
    await set('#ann-decimals', 0);
    assert.deepEqual(await textsNow(), ['37°', '53°'], '90° label is replaced by the right-angle mark, not duplicated');
    assert.equal(await count('line'), linesWithMarkOnly, 'same mark, now alongside the other two angle arcs');

    await choose('ann-right-angles', 'hidden');
    assert.deepEqual(await textsNow(), ['37°', '53°', '90°'], 'back to a normal arc + label once "hidden" is selected');

    await page.uncheck('#ann-angles');
    await choose('ann-right-angles', 'hidden');
    assert.equal(await count('text'), 0);
    assert.equal(await page.locator('#ann-options').isVisible(), false);
  });

  await check('annotations: text in the PNG matches the browser\'s own glyphs and stays inside the image', async () => {
    await choose('shape2d-type', 'regular');
    await page.check('#ann-vertex-names');
    await page.check('#ann-lengths');
    await page.check('#ann-angles');
    await set('#ann-decimals', 1);
    await set('#ann-unit', 'cm');
    await choose('ann-length-style', 'label');
    const result = await page.evaluate(async () => {
      const { svgToPngBlob } = await import('./js/export-png.js');
      const { estimateTextBox } = await import('./js/annotations.js');
      const svgEl = document.querySelector('#preview svg');
      const w = Number(svgEl.getAttribute('width'));
      const h = Number(svgEl.getAttribute('height'));
      const texts = [...svgEl.querySelectorAll('text')];
      const boxes = texts.map((t) => {
        const b = t.getBBox();
        return { x: b.x, y: b.y, width: b.width, height: b.height, estimate: estimateTextBox(t.textContent, Number(t.getAttribute('font-size'))).width };
      });

      const k = 3; // rasterize at 3x
      const pixels = async (svg, drawExtra) => {
        const bitmap = await createImageBitmap(await svgToPngBlob(svg, { outputWidth: w * k, outputHeight: h * k, background: 'white' }));
        const canvas = new OffscreenCanvas(w * k, h * k);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0);
        if (drawExtra) drawExtra(ctx);
        return ctx.getImageData(0, 0, w * k, h * k).data; // throws if the canvas were tainted
      };
      const withText = await pixels(svgEl.outerHTML);
      const bare = svgEl.cloneNode(true);
      bare.querySelectorAll('text').forEach((t) => t.remove());
      const reference = await pixels(bare.outerHTML, (ctx) => {
        for (const t of texts) {
          ctx.font = `${Number(t.getAttribute('font-size')) * k}px ${t.getAttribute('font-family')}`;
          ctx.textAlign = 'center';
          ctx.fillStyle = t.getAttribute('fill');
          ctx.fillText(t.textContent, Number(t.getAttribute('x')) * k, Number(t.getAttribute('y')) * k);
        }
      });
      const withoutText = await pixels(bare.outerHTML);

      // Compare dark-pixel masks inside the text boxes only.
      let both = 0;
      let either = 0;
      let inkPng = 0;
      let inkBare = 0;
      const dark = (data, i) => data[i] < 128;
      for (const b of boxes) {
        for (let y = Math.floor(b.y * k); y < Math.ceil((b.y + b.height) * k); y++) {
          for (let x = Math.floor(b.x * k); x < Math.ceil((b.x + b.width) * k); x++) {
            const i = (y * w * k + x) * 4;
            const a = dark(withText, i);
            const r = dark(reference, i);
            if (a && r) both++;
            if (a || r) either++;
            if (a) inkPng++;
            if (dark(withoutText, i)) inkBare++;
          }
        }
      }
      return { w, h, boxes, iou: both / either, inkPng, inkBare, count: texts.length };
    });
    assert.equal(result.count, 6 + 6 + 6, 'hexagon: 6 names, 6 lengths, 6 angles');
    for (const b of result.boxes) {
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= result.w && b.y + b.height <= result.h, `text box inside image: ${JSON.stringify(b)}`);
      assert.ok(b.width <= b.estimate * 1.1, `layout estimate covers the real width: ${JSON.stringify(b)}`);
    }
    assert.ok(result.inkPng > 5 * Math.max(1, result.inkBare), `text is drawn into the PNG (ink ${result.inkPng} vs ${result.inkBare} without text)`);
    assert.ok(result.iou > 0.8, `PNG glyphs match canvas fillText with the same font (IoU ${result.iou.toFixed(3)})`);

    for (const id of ['#ann-vertex-names', '#ann-lengths', '#ann-angles']) await page.uncheck(id);
    assert.equal(await count('text'), 0);
  });

  await page.click('.mode-btn[data-mode="3d"]');

  const projections = ['isometric', 'cavalier', 'cabinet', 'oblique'];
  for (const projection of projections) {
    await check(`3D cube (${projection}): 12 edges, 3 dashed`, async () => {
      await choose('shape3d-type', 'cube');
      await choose('projection-type', projection);
      await choose('hidden-line-mode', 'dashed');
      assert.equal(await count('line'), 12);
      assert.equal(await dashed(), 3);
    });
  }

  await check('3D every shape renders under every projection without errors', async () => {
    const shapes = await page.$$eval('#shape3d-type option', (opts) => opts.map((o) => o.value));
    for (const shape of shapes) {
      await choose('shape3d-type', shape);
      for (const projection of projections) {
        await choose('projection-type', projection);
        assert.ok((await preview()).includes('<svg'), `${shape}/${projection}`);
        assert.ok(!(await preview()).includes('NaN'), `${shape}/${projection} has NaN`);
      }
    }
  });

  await check('3D dimensions: off by default, on adds labels and stays error-free for every shape/projection', async () => {
    await choose('shape3d-type', 'box');
    await choose('projection-type', 'isometric');
    assert.equal(await count('text'), 0, 'off by default');

    await page.check('#dim3d-show');
    assert.equal(await page.locator('#dim3d-options').isVisible(), true);
    const texts = await page.$$eval('#preview text', (els) => els.map((el) => el.textContent));
    assert.deepEqual(texts.sort(), ['幅 80', '奥行き 40', '高さ 50'].sort());

    const shapes = await page.$$eval('#shape3d-type option', (opts) => opts.map((o) => o.value));
    for (const shape of shapes) {
      await choose('shape3d-type', shape);
      for (const projection of projections) {
        await choose('projection-type', projection);
        assert.ok((await count('text')) > 0, `${shape}/${projection} has no dimension labels`);
        assert.ok(!(await preview()).includes('NaN'), `${shape}/${projection} has NaN`);
      }
    }

    await page.uncheck('#dim3d-show');
    assert.equal(await count('text'), 0);
  });

  await check('3D cylinder: hidden back arc is dashed or omitted per setting', async () => {
    await choose('shape3d-type', 'cylinder');
    await choose('projection-type', 'cabinet');
    await choose('hidden-line-mode', 'dashed');
    assert.equal(await count('path'), 3);
    assert.equal(await dashed(), 1);
    await choose('hidden-line-mode', 'hidden');
    assert.equal(await count('path'), 2);
    assert.equal(await dashed(), 0);
  });

  await check('3D invalid dimensions and oblique scale are reported, nothing is drawn', async () => {
    await page.locator('.shape3d-field').first().fill('');
    assert.match(await page.locator('#shape3d-error').innerText(), /正の数/);
    assert.equal(await count('svg'), 0);
    await page.locator('.shape3d-field').first().fill('30');
    await choose('projection-type', 'oblique');
    await set('#oblique-scale', 0);
    assert.match(await page.locator('#oblique-error').innerText(), /奥行き倍率/);
    await set('#oblique-scale', 0.5);
    assert.equal(await count('svg'), 1);
  });

  await check('PNG download: 4x preset gives > 2000px with the reported size', async () => {
    await choose('shape3d-type', 'box');
    await choose('png-resolution', '4');
    const info = await page.locator('#png-size-info').innerText();
    const [, w, h] = info.match(/(\d+) × (\d+)/).map(Number);
    assert.ok(w > 2000);
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save-png')]);
    assert.equal(download.suggestedFilename(), 'box_oblique.png');
    const size = pngInfo(await readFile(await download.path()));
    assert.deepEqual(size, { width: w, height: h });
  });

  await check('PNG custom width keeps the figure aspect ratio', async () => {
    await choose('png-resolution', 'custom');
    await set('#png-custom-width', 2500);
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save-png')]);
    const { width, height } = pngInfo(await readFile(await download.path()));
    const svgSize = await page.$eval('#preview svg', (s) => [Number(s.getAttribute('width')), Number(s.getAttribute('height'))]);
    assert.equal(width, 2500);
    assert.ok(Math.abs(height - (2500 * svgSize[1]) / svgSize[0]) <= 1);
  });

  await check('PNG background: transparent corners vs white corners, dark crisp strokes', async () => {
    const result = await page.evaluate(async () => {
      const { svgToPngBlob } = await import('./js/export-png.js');
      const svg = document.querySelector('#preview svg').outerHTML;
      const w = 3000;
      const h = Math.round((w * document.querySelector('#preview svg').getAttribute('height')) / document.querySelector('#preview svg').getAttribute('width'));
      const out = {};
      for (const background of ['transparent', 'white']) {
        const bitmap = await createImageBitmap(await svgToPngBlob(svg, { outputWidth: w, outputHeight: h, background }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0);
        const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
        let dark = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200 && data[i] < 60) dark++;
        out[background] = { corner: [...ctx.getImageData(0, 0, 1, 1).data], dark };
      }
      return out;
    });
    assert.equal(result.transparent.corner[3], 0, 'transparent background');
    assert.deepEqual(result.white.corner, [255, 255, 255, 255], 'white background');
    // Strokes scale with the output (2px at 800 => ~7.5px at 3000), so many solid dark pixels exist.
    assert.ok(result.transparent.dark > 20000, `dark pixels: ${result.transparent.dark}`);
  });

  await check('SVG download', async () => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save-svg')]);
    assert.equal(download.suggestedFilename(), 'box_oblique.svg');
    assert.match(await readFile(await download.path(), 'utf8'), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  });

  await check('実寸 mode: mm-sized SVG, size ratio kept, PNG carries its dpi', async () => {
    await page.click('.mode-btn[data-mode="2d"]');
    await choose('shape2d-type', 'rectangle');
    await choose('size-mode', 'real');
    assert.equal(await page.isVisible('#png-dpi-field'), true);
    assert.equal(await page.isVisible('#png-resolution-field'), false);
    const mmWidth = () => page.$eval('#preview svg', (s) => s.getAttribute('width'));
    const before = parseFloat(await mmWidth());
    assert.match(await mmWidth(), /mm$/);
    await set('#scale-mm', 2);
    const after = parseFloat(await mmWidth());
    assert.ok(Math.abs(after - 2 * before + 0) < 20, `${before} -> ${after}`);
    await choose('png-dpi', '600');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save-png')]);
    const buf = await readFile(await download.path());
    const at = buf.indexOf('pHYs');
    assert.ok(at > 0, 'pHYs chunk present');
    assert.equal(buf.readUInt32BE(at + 4), Math.round(600 / 0.0254));
    const info = await page.locator('#png-size-info').innerText();
    assert.match(info, /600 dpi/);
    await set('#scale-mm', 1);
    await choose('size-mode', 'fit');
    assert.equal(await page.isVisible('#png-resolution-field'), true);
    assert.doesNotMatch(await mmWidth(), /mm$/);
  });

  await check('実寸 mode: an invalid scale blocks saving instead of falling back to auto fit', async () => {
    await choose('size-mode', 'real');
    await set('#scale-mm', 0);
    assert.equal(await page.isDisabled('#btn-save-png'), true);
    assert.equal(await page.isDisabled('#btn-save-svg'), true);
    assert.match(await page.locator('#preview').innerText(), /縮尺/);
    await set('#scale-mm', 1);
    assert.equal(await page.isDisabled('#btn-save-png'), false);
    await choose('size-mode', 'fit');
  });

  await check('adjust: −/+ and arrow keys snap to whole steps; Shift = ×10', async () => {
    await page.click('.mode-btn[data-mode="2d"]');
    await choose('shape2d-type', 'rectangle');
    await set('#rect-width', 40.3);
    await page.click('#rect-width ~ .stepper-btn:not(.stepper-minus)');
    assert.equal(await page.inputValue('#rect-width'), '41');
    await page.focus('#rect-width');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.inputValue('#rect-width'), '40');
    await page.keyboard.press('Shift+ArrowUp');
    assert.equal(await page.inputValue('#rect-width'), '50');
    await page.keyboard.press('Alt+ArrowUp');
    assert.equal(await page.inputValue('#rect-width'), '50.1');
  });

  await check('adjust: angle sliders snap to multiples of 15° and show ticks', async () => {
    await choose('shape2d-type', 'parallelogram');
    const slider = page.locator('#para-angle').locator('xpath=following-sibling::input[@type="range"]');
    assert.ok(await slider.getAttribute('list'));
    await slider.evaluate((r) => {
      r.value = '46';
      r.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await page.inputValue('#para-angle'), '45');
    await slider.evaluate((r) => {
      r.value = '52';
      r.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await page.inputValue('#para-angle'), '52');
  });

  await check('undo / redo restore the whole form (buttons and Ctrl+Z)', async () => {
    await page.waitForTimeout(400);
    await set('#para-base', 77);
    await page.waitForTimeout(400);
    await set('#para-base', 88);
    await page.click('#btn-undo');
    assert.equal(await page.inputValue('#para-base'), '77');
    await page.click('body');
    await page.keyboard.press('Control+z');
    assert.notEqual(await page.inputValue('#para-base'), '77');
    await page.click('#btn-redo');
    assert.equal(await page.inputValue('#para-base'), '77');
    await page.click('.mode-btn[data-mode="3d"]');
    await page.waitForTimeout(400);
    await page.click('#btn-undo');
    assert.equal(await page.getAttribute('.mode-btn[data-mode="2d"]', 'aria-selected'), 'true');
  });

  await check('UI: triangle presets, invalid-field highlight and empty-preview message', async () => {
    await page.click('.mode-btn[data-mode="2d"]');
    await choose('shape2d-type', 'triangle');
    await page.click('.preset-btn[data-preset="right345"]');
    assert.equal(await page.inputValue('#triangle-method'), 'sss');
    assert.equal(await page.getAttribute('.chips[data-for="triangle-method"] .chip[data-value="sss"]', 'aria-checked'), 'true');
    assert.equal(await page.inputValue('#ann-right-angles'), 'auto');
    assert.equal(await count('polygon'), 1);
    await set('#sss-a', '');
    assert.equal(await page.getAttribute('#sss-a', 'aria-invalid'), 'true');
    assert.equal(await page.getAttribute('#sss-b', 'aria-invalid'), null, 'valid values are not flagged');
    assert.match(await page.locator('.preview-empty').innerText(), /赤いメッセージ/);
    await set('#sss-a', 40);
    assert.equal(await count('polygon'), 1);
  });

  await check('UI: settings live in the URL hash and are restored on reload; reset clears them', async () => {
    await choose('shape2d-type', 'regular');
    await set('#regular-sides', 5);
    await page.waitForURL(/regular-sides=5/);
    await page.reload();
    await page.waitForSelector('#preview svg');
    assert.equal(await page.inputValue('#regular-sides'), '5');
    assert.equal(await page.getAttribute('.chips[data-for="shape2d-type"] .chip[data-value="regular"]', 'aria-checked'), 'true');
    assert.match(await page.locator('#preview-caption').innerText(), /正5角形/);
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-reset');
    assert.equal(await page.inputValue('#regular-sides'), '6');
    assert.equal(await page.inputValue('#ann-right-angles'), 'hidden');
    await page.waitForTimeout(400);
    assert.equal(new URL(page.url()).hash, '');
  });

  await check('UI: 3D state (mode, shape, dimensions) round-trips through the URL', async () => {
    await page.click('.mode-btn[data-mode="3d"]');
    await choose('shape3d-type', 'cylinder');
    await set('.shape3d-field[data-key="radius"]', 12);
    await page.check('#dim3d-show');
    await page.waitForURL(/d\.radius=12/);
    assert.match(page.url(), /dim3d-show=1/);
    await page.reload();
    await page.waitForSelector('#preview svg');
    assert.equal(await page.locator('#panel-3d').isVisible(), true);
    assert.equal(await page.inputValue('#shape3d-type'), 'cylinder');
    assert.equal(await page.inputValue('.shape3d-field[data-key="radius"]'), '12');
    assert.ok(await page.locator('#dim3d-show').isChecked());
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-reset');
    assert.equal(await page.locator('#panel-2d').isVisible(), true);
  });

  await check('UI: copy PNG to the clipboard', async () => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
    await page.click('#btn-copy-png');
    await page.waitForFunction(() => /PNG.*コピーしました/.test(document.querySelector('#et-live')?.textContent ?? '') && /コピーしました/.test(document.querySelector('#btn-copy-png').textContent));
    const types = await page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types));
    assert.ok(types.includes('image/png'), `clipboard types: ${types}`);
  });

  await check('input aids: slider drives the number, triangle readout, auto-close last edge', async () => {
    await page.click('.mode-btn[data-mode="2d"]');
    await choose('shape2d-type', 'regular');
    const slider = page.locator('#regular-sides').locator('xpath=following-sibling::input[@type="range"]');
    await slider.fill('8');
    assert.equal(await page.inputValue('#regular-sides'), '8');
    assert.match(await page.locator('#preview-caption').innerText(), /正8角形/);
    await set('#regular-sides', 5);
    assert.equal(await slider.inputValue(), '5', 'typing moves the slider');

    await choose('shape2d-type', 'triangle');
    await page.click('.preset-btn[data-preset="right345"]');
    assert.match(await page.locator('#triangle-measures').innerText(), /BC = 50.*A = 90°/);
    await choose('triangle-method', 'asa');
    assert.equal(await page.locator('#triangle-diagram path.given').count(), 2, 'ASA highlights two angles');

    await choose('shape2d-type', 'general');
    await set('#general-count', 4);
    await page.locator('.general-length').nth(1).fill('25');
    assert.match(await page.locator('#general-error').innerText(), /閉じていません/);
    await page.check('#general-autoclose');
    assert.equal(await page.locator('#general-error').innerText(), '');
    assert.equal(await count('polygon'), 1);
    assert.equal(await page.locator('.general-length').last().getAttribute('readonly'), '');
    await page.uncheck('#general-autoclose');
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-reset');
  });

  await check('touch aids: −/+ steppers nudge and clamp, export settings live in the URL', async () => {
    await choose('shape2d-type', 'regular');
    await set('#regular-side-length', 40);
    await page.click('.stepper-btn[title="一辺の長さを増やす"]');
    assert.equal(await page.inputValue('#regular-side-length'), '41');
    await page.click('#fieldset-regular label:has(#regular-side-length) > span');
    assert.equal(await page.inputValue('#regular-side-length'), '41', 'clicking the label text must not press −');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'regular-side-length', 'label focuses the number field');
    for (const [label, id] of [['一辺の長さ', 'regular-side-length'], ['頂点数 (3〜20)', 'regular-sides'], ['回転角 (度、0で底辺が水平)', 'regular-rotation']]) {
      assert.equal(await page.getByRole('spinbutton', { name: label, exact: true }).getAttribute('id'), id, `"${label}" names its number field`);
    }
    await set('#regular-side-length', 0.5);
    await page.click('.stepper-btn[title="一辺の長さを減らす"]');
    assert.equal(await page.inputValue('#regular-side-length'), '0.01', 'clamped to min');
    await choose('shape2d-type', 'general');
    await set('#general-count', 4);
    await page.click('.stepper-btn[title="頂点数を増やす"]');
    assert.equal(await page.locator('.general-length').count(), 5, 'stepper rebuilds the edge rows');

    await choose('png-background', 'white');
    await page.waitForURL(/png-background=white/);
    await page.reload();
    await page.waitForSelector('#preview svg');
    assert.equal(await page.inputValue('#png-background'), 'white');
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-reset');
    assert.equal(await page.inputValue('#png-background'), 'transparent');
  });

  await check('phone layout: preview stays in view while scrolling, no sideways scroll', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      await phone.goto(baseUrl);
      await phone.waitForSelector('#preview svg');
      await phone.evaluate(() => window.scrollTo(0, 900));
      const box = await phone.locator('#preview').boundingBox();
      assert.ok(box.y >= 0 && box.y < 40, `preview top after scrolling: ${box.y}`);
      await phone.click('#btn-jump-save');
      await phone.locator('#btn-save-png').waitFor();
      await phone.waitForFunction(() => document.querySelector('#btn-save-png').getBoundingClientRect().bottom <= window.innerHeight);
      assert.equal(new URL(phone.url()).hash, '', 'jumping to the save buttons leaves the URL state alone');
      const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
      for (const sel of ['.chip', '.stepper-btn', '#btn-save-png', '.mode-btn']) {
        const { height } = await phone.locator(sel).first().boundingBox();
        assert.ok(height >= 40, `${sel} is ${height}px tall`);
      }
    } finally {
      await phone.close();
    }
  });

  await check('2D: rectangle, parallelogram, trapezoid, circle and sector render; bad input is reported', async () => {
    await page.click('.mode-btn[data-mode="2d"]');
    for (const type of ['rectangle', 'parallelogram', 'trapezoid', 'circle', 'sector']) {
      await choose('shape2d-type', type);
      assert.ok(await page.isVisible(`#fieldset-${type}`));
      assert.ok((await count('polygon')) + (await count('path')) >= 1, type);
    }
    await set('#sector-angle', 400);
    assert.match(await page.textContent('#sector-error'), /中心角/);
    assert.equal(await count('svg'), 0);
    await set('#sector-angle', 120);
    await page.check('#ann-vertex-names');
    await page.check('#ann-angles');
    const html = await preview();
    for (const text of ['>A<', '>O<', '>B<', '>120°<']) assert.ok(html.includes(text), text);
    await page.uncheck('#ann-vertex-names');
    await page.uncheck('#ann-angles');
    await choose('shape2d-type', 'circle');
    assert.ok(!(await page.isVisible('#ann-angles')), 'no angle option for a circle');
    await choose('shape2d-type', 'regular');
  });

  await check('equal-length marks and hatch fill', async () => {
    await choose('shape2d-type', 'rectangle');
    const before = await count('line');
    await page.check('#ann-equal-marks');
    assert.equal((await count('line')) - before, 6, '1 + 2 ticks on each pair of sides');
    await page.uncheck('#ann-equal-marks');
    await choose('style-fill-mode', 'hatch');
    assert.ok((await count('line')) > 20);
    assert.ok(!(await preview()).includes('fill="hatch"'));
    await choose('style-fill-mode', 'none');
    await choose('shape2d-type', 'regular');
  });

  await check('nets: every type renders, lengths and folds toggle, state survives a reload', async () => {
    await page.click('.mode-btn[data-mode="net"]');
    assert.ok(await page.isVisible('#panel-net'));
    for (const type of ['netCube', 'netBox', 'netCylinder', 'netCone']) {
      await choose('net-type', type);
      assert.ok((await count('line')) + (await count('path')) >= 1, type);
    }
    await choose('net-type', 'netBox');
    assert.equal(await dashed(), 0);
    await choose('net-fold', 'dashed');
    assert.equal(await dashed(), 5);
    await page.check('#netdim-show');
    await page.fill('#netdim-unit', 'cm');
    await page.dispatchEvent('#netdim-unit', 'input');
    assert.equal(await count('text'), 3);
    await choose('net-type', 'netCylinder');
    assert.ok((await preview()).includes('>62.8cm<'), 'circumference with π = 3.14');
    await choose('net-pi', 'pi');
    assert.ok((await preview()).includes('>62.8cm<'));
    await page.fill('.net-field[data-key="radius"]', '20');
    await page.dispatchEvent('.net-field[data-key="radius"]', 'input');
    assert.ok((await preview()).includes('>125.7cm<'));
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForSelector('#preview svg');
    assert.equal(await page.inputValue('#net-type'), 'netCylinder');
    assert.equal(await page.inputValue('.net-field[data-key="radius"]'), '20');
    assert.ok((await preview()).includes('>125.7cm<'));
    await choose('net-type', 'netCone');
    await page.fill('.net-field[data-key="slant"]', '5');
    await page.dispatchEvent('.net-field[data-key="slant"]', 'input');
    assert.match(await page.textContent('#net-error'), /母線/);
    page.once('dialog', (d) => d.accept());
    await page.click('#btn-reset');
    await page.waitForTimeout(400);
    await page.click('.mode-btn[data-mode="2d"]');
  });

  await check('no console errors or warnings during the whole session', async () => {
    assert.deepEqual(errors, []);
  });

  console.log(`\n${passed} browser checks passed`);
} finally {
  await browser.close();
  server.close();
}
