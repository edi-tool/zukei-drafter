/*
SPDX-License-Identifier: Apache-2.0
Copyright 2026 ISHIKAWA, Natsuki
Project: edi-tool
Source: https://github.com/edi-tool
Applies to original code; third-party materials and separately licensed content retain their terms.
*/
// SVG -> Canvas -> PNG export, plus plain SVG download. Browser-only (uses
// Image/Canvas/Blob), so it is covered by tests/e2e rather than node:test.

/**
 * Rasterize an SVG string to a PNG Blob at an arbitrary output resolution,
 * independent of how large the on-screen preview is.
 * @param {string} svgString
 * @param {{outputWidth:number, outputHeight:number, background:'transparent'|'white', dpi?:number|null}} options
 *   `dpi` adds a pHYs chunk so the PNG is placed at its real size.
 * @returns {Promise<Blob>}
 */
export function svgToPngBlob(svgString, { outputWidth, outputHeight, background = 'transparent', dpi = null }) {
  return new Promise((resolve, reject) => {
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = outputWidth;
        canvas.height = outputHeight;
        const ctx = canvas.getContext('2d');
        if (background === 'white') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, outputWidth, outputHeight);
        }
        ctx.drawImage(img, 0, 0, outputWidth, outputHeight);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          if (blob) resolve(dpi ? withPngDpi(blob, dpi) : blob);
          else reject(new Error('canvas.toBlob returned null'));
        }, 'image/png');
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('failed to load SVG into an Image for rasterization'));
    };
    img.src = url;
  });
}

// ---------- PNG resolution metadata (pHYs) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Return PNG bytes with a pHYs chunk declaring `dpi`, inserted right after
 * IHDR (any existing pHYs is dropped). Word / PowerPoint / InDesign use it to
 * place the image at its intended physical size. Pure: works on Uint8Array.
 * @param {Uint8Array} png
 * @param {number} dpi
 * @returns {Uint8Array}
 */
export function setPngDpi(png, dpi) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21);
  const cv = new DataView(chunk.buffer);
  cv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // 'pHYs'
  cv.setUint32(8, ppm);
  cv.setUint32(12, ppm);
  chunk[16] = 1; // unit: metre
  cv.setUint32(17, crc32(chunk.subarray(4, 17)));

  const parts = [png.subarray(0, 8)];
  let pos = 8;
  while (pos < png.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(...png.subarray(pos + 4, pos + 8));
    const end = pos + 12 + len;
    if (type !== 'pHYs') parts.push(png.subarray(pos, end));
    if (type === 'IHDR') parts.push(chunk);
    pos = end;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Blob version of setPngDpi (browser). */
export async function withPngDpi(blob, dpi) {
  if (!(dpi > 0)) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return new Blob([setPngDpi(bytes, dpi)], { type: 'image/png' });
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadSvg(svgString, filename) {
  const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  downloadBlob(blob, filename);
}

export async function downloadPng(svgString, options, filename) {
  const blob = await svgToPngBlob(svgString, options);
  downloadBlob(blob, filename);
}
