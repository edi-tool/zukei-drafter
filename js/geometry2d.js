/*
SPDX-License-Identifier: Apache-2.0
Copyright 2026 ISHIKAWA, Natsuki
Project: edi-tool
Source: https://github.com/edi-tool
Applies to original code; third-party materials and separately licensed content retain their terms.
*/
// Pure 2D geometry calculations. No DOM / SVG dependencies.
// All angles in these public APIs are in degrees unless noted otherwise.

export const EPSILON = 1e-6;

function deg2rad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Regular polygon with `sides` vertices, given edge length and rotation.
 * At rotationDeg = 0 the bottom edge is horizontal (a square is upright, not
 * a diamond); rotationDeg turns the shape counter-clockwise from there.
 * @returns {{points:[number,number][]}}
 */
export function regularPolygon({ sides, sideLength, rotationDeg = 0 }) {
  if (!Number.isInteger(sides) || sides < 3) {
    throw new RangeError('sides must be an integer >= 3');
  }
  if (!(sideLength > 0)) {
    throw new RangeError('sideLength must be > 0');
  }
  const circumradius = sideLength / (2 * Math.sin(Math.PI / sides));
  const start = -Math.PI / 2 - Math.PI / sides + deg2rad(rotationDeg);
  const points = [];
  for (let i = 0; i < sides; i++) {
    const angle = start + (2 * Math.PI * i) / sides;
    points.push([circumradius * Math.cos(angle), circumradius * Math.sin(angle)]);
  }
  return { points };
}

/**
 * Triangle from three side lengths (SSS).
 * Convention: a = |AB| (horizontal base), b = |AC|, c = |BC|.
 */
export function triangleFromSSS({ a, b, c }) {
  if (!(a > 0 && b > 0 && c > 0)) {
    return { ok: false, reason: '辺の長さは正の数である必要があります。' };
  }
  // Relative tolerance so a degenerate (flat) triangle is rejected at any scale.
  const tol = EPSILON * Math.max(a, b, c);
  if (!(a + b > c + tol && b + c > a + tol && a + c > b + tol)) {
    return { ok: false, reason: '三角形の成立条件（どの2辺の和も残りの1辺より長い）を満たしていません。' };
  }
  // Place A at origin, B at (a, 0), solve for C using law of cosines.
  const A = [0, 0];
  const B = [a, 0];
  const cosA = (a * a + b * b - c * c) / (2 * a * b);
  const clamped = Math.min(1, Math.max(-1, cosA));
  const angleA = Math.acos(clamped);
  const C = [b * Math.cos(angleA), b * Math.sin(angleA)];
  return { ok: true, points: [A, B, C] };
}

/**
 * Triangle from two sides and the included angle (SAS).
 * sideA = |AB| (horizontal base) and sideB = |AC| meet at vertex A with the
 * included angle angleA.
 */
export function triangleFromSAS({ sideA, angleA, sideB }) {
  if (!(sideA > 0) || !(sideB > 0)) {
    return { ok: false, reason: '辺の長さは正の数である必要があります。' };
  }
  if (!(angleA > 0 && angleA < 180)) {
    return { ok: false, reason: '角度は 0°〜180° の範囲で指定してください。' };
  }
  const A = [0, 0];
  const B = [sideA, 0];
  const rad = deg2rad(angleA);
  const C = [sideB * Math.cos(rad), sideB * Math.sin(rad)];
  return { ok: true, points: [A, B, C] };
}

/**
 * Triangle from one side and the two angles adjacent to it (ASA).
 * `side` runs from vertex A to vertex B; angleA/angleB are the interior
 * angles at A and B respectively.
 */
export function triangleFromASA({ side, angleA, angleB }) {
  if (!(side > 0)) {
    return { ok: false, reason: '辺の長さは正の数である必要があります。' };
  }
  if (!(angleA > 0 && angleB > 0 && angleA + angleB < 180)) {
    return { ok: false, reason: '両端の角の和は180°未満である必要があります。' };
  }
  const A = [0, 0];
  const B = [side, 0];
  const ra = deg2rad(angleA);
  const rb = deg2rad(angleB);
  // Ray from A at angle angleA above the AB axis; ray from B at (180 - angleB).
  const d1 = [Math.cos(ra), Math.sin(ra)];
  const d2 = [-Math.cos(rb), Math.sin(rb)];
  // Solve A + t*d1 = B + s*d2 for t (Cramer's rule).
  const denom = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(denom) < EPSILON) {
    return { ok: false, reason: '三角形が成立しません（角度の組み合わせを確認してください）。' };
  }
  const bx = B[0] - A[0];
  const by = B[1] - A[1];
  const t = (bx * d2[1] - by * d2[0]) / denom;
  const C = [A[0] + t * d1[0], A[1] + t * d1[1]];
  return { ok: true, points: [A, B, C] };
}

/**
 * General polygon defined by a sequence of edge lengths and absolute heading
 * angles (degrees, measured counter-clockwise from the positive x-axis).
 * Does not auto-correct if the path fails to close: the open path is returned
 * together with the closure error (distance from the last point back to the
 * start). The tolerance is relative to the perimeter so that closure does not
 * depend on the drawing's scale.
 */
export function generalPolygon({ lengths, headingsDeg }) {
  if (lengths.length !== headingsDeg.length) {
    throw new RangeError('lengths and headingsDeg must have the same length');
  }
  if (lengths.length < 3) {
    throw new RangeError('a polygon needs at least 3 edges');
  }
  if (!lengths.every((l) => l > 0)) {
    return { ok: false, reason: '辺の長さはすべて正の数で入力してください。' };
  }
  if (!headingsDeg.every(Number.isFinite)) {
    return { ok: false, reason: '方向角はすべて数値で入力してください。' };
  }
  const points = [[0, 0]];
  let [x, y] = [0, 0];
  for (let i = 0; i < lengths.length; i++) {
    const rad = deg2rad(headingsDeg[i]);
    x += lengths[i] * Math.cos(rad);
    y += lengths[i] * Math.sin(rad);
    points.push([x, y]);
  }
  const closureError = Math.hypot(x, y);
  const perimeter = lengths.reduce((sum, l) => sum + l, 0);
  const closed = closureError <= EPSILON * perimeter;
  // A closed path's last point duplicates the start, so drop it.
  return { ok: true, points: closed ? points.slice(0, -1) : points, closed, closureError };
}

/**
 * The edge that closes a path of edges back to its start: given all edges but
 * the last, returns the last edge's length and heading (degrees in [0, 360)).
 * @returns {{ok:true, length:number, headingDeg:number} | {ok:false, reason:string}}
 */
export function closingEdge({ lengths, headingsDeg }) {
  if (!lengths.every((l) => l > 0) || !headingsDeg.every(Number.isFinite)) {
    return { ok: false, reason: '最後以外の辺の長さ・方向角を正しく入力してください。' };
  }
  let [x, y] = [0, 0];
  for (let i = 0; i < lengths.length; i++) {
    x += lengths[i] * Math.cos(deg2rad(headingsDeg[i]));
    y += lengths[i] * Math.sin(deg2rad(headingsDeg[i]));
  }
  const length = Math.hypot(x, y);
  const perimeter = lengths.reduce((sum, l) => sum + l, 0);
  if (length <= EPSILON * perimeter) {
    return { ok: false, reason: '最後以外の辺だけで既に閉じているため、最後の辺を決められません。' };
  }
  const headingDeg = (((Math.atan2(-y, -x) * 180) / Math.PI) % 360 + 360) % 360;
  return { ok: true, length, headingDeg };
}

/**
 * Side lengths and interior angles (degrees) of triangle [A, B, C].
 * @returns {{sides:{AB:number, BC:number, CA:number}, angles:{A:number, B:number, C:number}}}
 */
export function triangleMeasures([A, B, C]) {
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const angleAt = (p, q, r) => {
    const u = [q[0] - p[0], q[1] - p[1]];
    const v = [r[0] - p[0], r[1] - p[1]];
    const cos = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v));
    return (Math.acos(Math.min(1, Math.max(-1, cos))) * 180) / Math.PI;
  };
  return {
    sides: { AB: dist(A, B), BC: dist(B, C), CA: dist(C, A) },
    angles: { A: angleAt(A, B, C), B: angleAt(B, C, A), C: angleAt(C, A, B) },
  };
}

/**
 * Rectangle with its bottom edge on the x-axis: A(0,0), B(w,0), C(w,h), D(0,h).
 */
export function rectangle({ width, height }) {
  if (!(width > 0 && height > 0)) {
    return { ok: false, reason: '縦・横の長さは正の数である必要があります。' };
  }
  return { ok: true, points: [[0, 0], [width, 0], [width, height], [0, height]] };
}

/**
 * Parallelogram from its base, the adjacent side and the angle between them
 * (at vertex A, on the left end of the horizontal base).
 */
export function parallelogram({ base, side, angleDeg }) {
  if (!(base > 0 && side > 0)) {
    return { ok: false, reason: '辺の長さは正の数である必要があります。' };
  }
  if (!(angleDeg > 0 && angleDeg < 180)) {
    return { ok: false, reason: '角度は 0°〜180° の範囲で指定してください。' };
  }
  const rad = deg2rad(angleDeg);
  const [dx, dy] = [side * Math.cos(rad), side * Math.sin(rad)];
  return { ok: true, points: [[0, 0], [base, 0], [base + dx, dy], [dx, dy]] };
}

/**
 * Trapezoid with a horizontal lower base and a parallel upper base `height`
 * above it. `offset` is how far the upper base's left end sits to the right of
 * the lower base's left end (negative = to the left, 0 = a right trapezoid).
 */
export function trapezoid({ bottom, top, height, offset }) {
  if (!(bottom > 0 && top > 0 && height > 0)) {
    return { ok: false, reason: '上底・下底・高さは正の数である必要があります。' };
  }
  if (!Number.isFinite(offset)) {
    return { ok: false, reason: '上底のずれは数値で入力してください。' };
  }
  return { ok: true, points: [[0, 0], [bottom, 0], [offset + top, height], [offset, height]] };
}

/**
 * Sector (fan shape) of `radius` with central angle `angleDeg`, symmetric
 * about the vertical axis with the arc on top. O is the center; A and B are
 * the arc ends (A on the right, the arc runs counter-clockwise from A to B).
 * @returns {{ok:true, center:number[], radius:number, startDeg:number, endDeg:number, points:number[][]} | {ok:false, reason:string}}
 */
export function sector({ radius, angleDeg }) {
  if (!(radius > 0)) {
    return { ok: false, reason: '半径は正の数である必要があります。' };
  }
  if (!(angleDeg > 0 && angleDeg < 360)) {
    return { ok: false, reason: '中心角は 0°〜360° の範囲で指定してください（360° は円を使ってください）。' };
  }
  const startDeg = 90 - angleDeg / 2;
  const endDeg = 90 + angleDeg / 2;
  const at = (deg) => [radius * Math.cos(deg2rad(deg)), radius * Math.sin(deg2rad(deg))];
  return { ok: true, center: [0, 0], radius, startDeg, endDeg, points: [at(startDeg), [0, 0], at(endDeg)] };
}

/**
 * Axis-aligned bounds of the arc of a circle from startDeg counter-clockwise
 * to endDeg (endDeg > startDeg; a span of 360 or more is the whole circle).
 */
export function arcBBox(center, radius, startDeg, endDeg) {
  const at = (deg) => [center[0] + radius * Math.cos(deg2rad(deg)), center[1] + radius * Math.sin(deg2rad(deg))];
  const pts = [at(startDeg), at(endDeg)];
  for (let k = Math.ceil(startDeg / 90); k * 90 <= endDeg; k++) pts.push(at(k * 90));
  return {
    minX: Math.min(...pts.map((p) => p[0])),
    maxX: Math.max(...pts.map((p) => p[0])),
    minY: Math.min(...pts.map((p) => p[1])),
    maxY: Math.max(...pts.map((p) => p[1])),
  };
}
