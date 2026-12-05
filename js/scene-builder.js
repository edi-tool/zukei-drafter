/*
SPDX-License-Identifier: Apache-2.0
Copyright 2026 ISHIKAWA, Natsuki
Project: edi-tool
Source: https://github.com/edi-tool
Applies to original code; third-party materials and separately licensed content retain their terms.
*/
// Bridges geometry2d / geometry3d / projections / hidden-line / curved-solids
// into the plain-data "scene" consumed by render-svg.js. Pure functions: no
// DOM access, so this module is unit-testable under Node.
//
// Layout: the scene size follows the figure's aspect ratio. The longer side
// of the figure is scaled to `size - 2 * margin`, so the exported image is
// tight around the drawing with a uniform margin instead of a fixed square.

import * as geometry3d from './geometry3d.js';
import { matrixOf, applyMatrix, viewDirectionOf } from './projections.js';
import { classifyEdges } from './hidden-line.js';
import { ellipseBBox, ellipseArcBeziers, ellipsePoint } from './ellipse.js';
import { cylinderOutline, coneOutline } from './curved-solids.js';
import { annotate2D, annotateSegments, hasAnnotations, formatNumber, signedArea } from './annotations.js';
import { arcBBox } from './geometry2d.js';
import { hatchSegments } from './hatch.js';
import { polyhedronDimensionItems, curvedDimensionItems, hasDimensions3D } from './annotations3d.js';

const DEFAULT_SIZE = 800;

/** CSS px per mm (SVG user units are CSS px; 96 px = 1 in = 25.4 mm). */
export const PX_PER_MM = 96 / 25.4;

const DEFAULT_STYLE = {
  stroke: '#111111',
  strokeWidth: 2,
  fill: 'none',
  size: DEFAULT_SIZE,
  margin: 32,
  hiddenLineMode: 'dashed',
};

/**
 * Affine map from logical coordinates (y up) to SVG coordinates (y down).
 * Because it is affine, Bezier control points can be mapped through it too.
 *
 * `pad` reserves extra px on each side (beyond `margin`) for things drawn at a
 * fixed px size around the figure, such as annotation labels. The figure is
 * scaled so that the padded figure's longer side is `size - 2 * margin`; with
 * no padding this is the plain "longer side = size - 2 * margin" rule.
 */
export function computeFit(bbox, size, margin, pad = {}, fixedScale = null) {
  const { left = 0, right = 0, top = 0, bottom = 0 } = pad;
  const spanX = bbox.maxX - bbox.minX;
  const spanY = bbox.maxY - bbox.minY;
  let scale;
  if (fixedScale > 0) {
    // Fixed scale: one logical unit is always `fixedScale` px, so figures of
    // different sizes keep their real proportions to each other (print use).
    scale = fixedScale;
  } else {
    const target = size - 2 * margin;
    // Never let huge padding shrink the figure to nothing.
    const room = (padSum) => Math.max(target * 0.2, target - padSum);
    const byX = spanX > 0 ? room(left + right) / spanX : Infinity;
    const byY = spanY > 0 ? room(top + bottom) / spanY : Infinity;
    scale = Number.isFinite(Math.min(byX, byY)) ? Math.min(byX, byY) : target;
  }
  const width = Math.round(spanX * scale + 2 * margin + left + right);
  const height = Math.round(spanY * scale + 2 * margin + top + bottom);
  // Center inside the rounded canvas so rounding never clips the margin.
  const offsetX = left + (width - left - right - spanX * scale) / 2;
  const offsetY = top + (height - top - bottom - spanY * scale) / 2;
  const map = ([x, y]) => [offsetX + (x - bbox.minX) * scale, offsetY + (bbox.maxY - y) * scale];
  return { width, height, scale, map };
}

function bboxOfPoints(points) {
  const bbox = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const [x, y] of points) {
    bbox.minX = Math.min(bbox.minX, x);
    bbox.maxX = Math.max(bbox.maxX, x);
    bbox.minY = Math.min(bbox.minY, y);
    bbox.maxY = Math.max(bbox.maxY, y);
  }
  return bbox;
}

function unionBBox(a, b) {
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

/** Andrew's monotone chain convex hull; used as the fill region of a convex solid. */
export function convexHull(points) {
  const pts = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (pts.length < 3) return pts;
  const crossZ = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && crossZ(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && crossZ(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

function strokeStyle(s, hidden) {
  return {
    stroke: s.stroke,
    strokeWidth: hidden ? Math.max(0.5, s.strokeWidth * 0.75) : s.strokeWidth,
    dash: hidden,
  };
}

/** Fill style 'hatch' draws 45° lines instead of a solid colour (白黒印刷向けの斜線). */
export const HATCH = 'hatch';

function hatchItems(s, polygon) {
  const spacing = Math.max(6, s.strokeWidth * 4);
  const strokeWidth = Math.max(0.5, s.strokeWidth * 0.5);
  return hatchSegments(polygon, spacing).map((points) => ({ type: 'line', points, stroke: s.stroke, strokeWidth }));
}

/** Fill of a region given as a px polygon: a solid polygon, hatch lines, or nothing. */
function fillItem(s, polygon) {
  if (s.fill === 'none') return [];
  if (s.fill === HATCH) return hatchItems(s, polygon);
  return [{ type: 'polygon', points: polygon, stroke: 'none', strokeWidth: 0, fill: s.fill }];
}

function scene(fit, s, items) {
  return { width: fit.width, height: fit.height, background: s.background ?? 'none', items, meta: { scale: fit.scale } };
}

function shapeItems2D(mapped, closed, s) {
  if (!closed) return [{ type: 'polyline', points: mapped, stroke: s.stroke, strokeWidth: s.strokeWidth }];
  if (s.fill !== HATCH) return [{ type: 'polygon', points: mapped, stroke: s.stroke, strokeWidth: s.strokeWidth, fill: s.fill }];
  return [...hatchItems(s, mapped), { type: 'polygon', points: mapped, stroke: s.stroke, strokeWidth: s.strokeWidth, fill: 'none' }];
}

/**
 * Fits `bbox` into `size`/`margin`, growing the pad reserved for annotations
 * (computed by `computeAnnotation(fit)`, returning `{items, bounds}`) each
 * round until they no longer overflow it. Labels have a fixed px size, so how
 * far they stick out beyond the figure barely depends on the scale: a few
 * rounds of "fit, lay out, measure the overhang, pad by it" settle. Padding
 * only grows, so this terminates. Shared by the 2D and 3D annotation layouts.
 * @param {(fit: ReturnType<typeof computeFit>) => {items: object[], bounds: object|null}} computeAnnotation
 */
function fitWithPad(bbox, size, margin, computeAnnotation, fixedScale = null) {
  let pad = { left: 0, right: 0, top: 0, bottom: 0 };
  let fit;
  let ann;
  for (let round = 0; round < 8; round++) {
    fit = computeFit(bbox, size, margin, pad, fixedScale);
    ann = computeAnnotation(fit);
    // Nothing was drawn (e.g. right-angle marks on a figure without a 90° corner).
    if (!ann.bounds) break;
    const [x0, y0] = fit.map([bbox.minX, bbox.maxY]);
    const [x1, y1] = fit.map([bbox.maxX, bbox.minY]);
    const need = {
      left: Math.max(0, x0 - ann.bounds.minX),
      right: Math.max(0, ann.bounds.maxX - x1),
      top: Math.max(0, y0 - ann.bounds.minY),
      bottom: Math.max(0, ann.bounds.maxY - y1),
    };
    if (Object.keys(need).every((k) => need[k] <= pad[k] + 0.01)) break;
    for (const k of Object.keys(pad)) pad[k] = Math.max(pad[k], Math.ceil(need[k]));
  }
  return { fit, ann };
}

/**
 * Scene for a flat 2D shape; an open (non-closing) path is drawn as a polyline.
 * With `annotation` options (see annotations.js) labels / dimension lines are
 * drawn above the shape and the fit reserves room for them; without any
 * annotation enabled the output is exactly the plain figure.
 */
export function buildScene2D(points, closed, style = {}, annotation = null) {
  const s = { ...DEFAULT_STYLE, ...style };
  const bbox = bboxOfPoints(points);
  if (!hasAnnotations(annotation)) {
    const fit = computeFit(bbox, s.size, s.margin, {}, s.fixedScale);
    return scene(fit, s, shapeItems2D(points.map(fit.map), closed, s));
  }
  const options = { ...annotation, color: s.stroke, strokeWidth: s.strokeWidth };
  const { fit, ann } = fitWithPad(bbox, s.size, s.margin, (fit) => annotate2D(points, closed, fit.map, options), s.fixedScale);
  return scene(fit, s, [...shapeItems2D(points.map(fit.map), closed, s), ...ann.items]);
}

// ---------- circles and sectors ----------

const fmtPt = (p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`;

/** Points on a logical arc (counter-clockwise startDeg -> endDeg), `perTurn` samples per full turn. */
function arcSamples(center, radius, startDeg, endDeg, perTurn = 96) {
  const steps = Math.max(2, Math.ceil(((endDeg - startDeg) / 360) * perTurn));
  const pts = [];
  for (let k = 0; k <= steps; k++) {
    const t = ((startDeg + ((endDeg - startDeg) * k) / steps) * Math.PI) / 180;
    pts.push([center[0] + radius * Math.cos(t), center[1] + radius * Math.sin(t)]);
  }
  return pts;
}

/**
 * SVG path data for a logical circle or sector under `fit` (a uniform scale
 * plus a y flip, so a circle stays a circle and counter-clockwise on paper is
 * sweep-flag 0 in SVG's y-down coordinates).
 */
function circularPath({ center, radius, startDeg, endDeg }, fit) {
  const r = (radius * fit.scale).toFixed(2);
  const at = (deg) => fit.map([center[0] + radius * Math.cos((deg * Math.PI) / 180), center[1] + radius * Math.sin((deg * Math.PI) / 180)]);
  if (startDeg === undefined) {
    // Whole circle: two half arcs.
    return `M${fmtPt(at(0))} A${r},${r} 0 1 0 ${fmtPt(at(180))} A${r},${r} 0 1 0 ${fmtPt(at(0))} Z`;
  }
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M${fmtPt(fit.map(center))} L${fmtPt(at(startDeg))} A${r},${r} 0 ${large} 0 ${fmtPt(at(endDeg))} Z`;
}

/** Outline (+ fill) of a circle or sector; `region` is the px polygon used for hatching. */
function circularItems(shape, fit, s, fill = s.fill) {
  const region = (shape.startDeg === undefined
    ? arcSamples(shape.center, shape.radius, 0, 360).slice(0, -1)
    : [shape.center, ...arcSamples(shape.center, shape.radius, shape.startDeg, shape.endDeg)]
  ).map(fit.map);
  const solid = fill !== HATCH ? fill : 'none';
  return [
    ...(fill === HATCH ? hatchItems(s, region) : []),
    { type: 'path', d: circularPath(shape, fit), stroke: s.stroke, strokeWidth: s.strokeWidth, fill: solid },
  ];
}

function circularBBox(shape) {
  if (shape.startDeg === undefined) return arcBBox(shape.center, shape.radius, 0, 360);
  return unionBBox(arcBBox(shape.center, shape.radius, shape.startDeg, shape.endDeg), bboxOfPoints([shape.center]));
}

/**
 * Scene for a circle ({ radius }) or a sector (geometry2d `sector` result:
 * { center, radius, startDeg, endDeg, points: [A, O, B] }). Annotations use
 * the same options as polygons: a sector is annotated as the open path A-O-B
 * (its two radii and central angle); a circle gets its center O and, with
 * lengths on, a radius drawn to the right.
 */
export function buildSceneCircular(shape, style = {}, annotation = null) {
  const s = { ...DEFAULT_STYLE, ...style };
  const center = shape.center ?? [0, 0];
  const geom = { ...shape, center };
  const bbox = circularBBox(geom);
  if (!hasAnnotations(annotation)) {
    const fit = computeFit(bbox, s.size, s.margin, {}, s.fixedScale);
    return scene(fit, s, circularItems(geom, fit, s));
  }
  const options = { ...annotation, color: s.stroke, strokeWidth: s.strokeWidth };

  if (geom.startDeg !== undefined) {
    const path = geom.points;
    // The inside of the open path A-O-B is the sector, whichever way its angle goes.
    const orientation = (fit) => {
      const outline = [...path, ...arcSamples(center, geom.radius, geom.startDeg, geom.endDeg).reverse()].map(fit.map);
      return signedArea(outline) >= 0 ? 1 : -1;
    };
    const { fit, ann } = fitWithPad(bbox, s.size, s.margin, (fit) =>
      annotate2D(path, false, fit.map, { ...options, names: ['A', 'O', 'B'], orientation: orientation(fit) }), s.fixedScale);
    return scene(fit, s, [...circularItems(geom, fit, s), ...ann.items]);
  }

  const showRadius = options.lengths && options.lengths !== 'none';
  const edge = [center, [center[0] + geom.radius, center[1]]];
  const { fit, ann } = fitWithPad(bbox, s.size, s.margin, (fit) => {
    const dims = showRadius
      ? [{ p: edge[0], q: edge[1], side: [0, 1], text: formatNumber(geom.radius, options.decimals ?? 1) + (options.unit ?? '') }]
      : [];
    const names = options.vertexNames ? [{ p: center, dir: [-0.6, -0.8], text: 'O' }] : [];
    return annotateSegments(dims, names, fit.map, showRadius ? [edge.map(fit.map)] : [], options);
  }, s.fixedScale);
  const marks = [];
  if (showRadius || options.vertexNames) {
    const c = fit.map(center);
    marks.push({ type: 'path', d: centerDot(c, s.strokeWidth), stroke: 'none', strokeWidth: 0, fill: s.stroke });
  }
  if (showRadius) marks.push({ type: 'line', points: edge.map(fit.map), stroke: s.stroke, strokeWidth: s.strokeWidth });
  return scene(fit, s, [...circularItems(geom, fit, s), ...marks, ...ann.items]);
}

function centerDot([x, y], strokeWidth) {
  const r = Math.max(2, strokeWidth * 1.2).toFixed(2);
  return `M${(x - r).toFixed(2)},${y.toFixed(2)} a${r},${r} 0 1 0 ${2 * r},0 a${r},${r} 0 1 0 ${-2 * r},0 Z`;
}

// ---------- nets ----------

/**
 * Scene for a net (nets.js). `options.foldLines` 'solid' | 'dashed' draws the
 * folds (edges shared by two faces); `dimensions` ({ show, lengths, unit,
 * decimals, fontSize }) labels each length once (dims of the net).
 */
export function buildSceneNet(net, style = {}, options = {}, dimensions = null) {
  const s = { ...DEFAULT_STYLE, ...style };
  const foldDashed = options.foldLines === 'dashed';
  let bbox = null;
  const grow = (b) => (bbox = bbox ? unionBBox(bbox, b) : b);
  for (const face of net.faces) grow(bboxOfPoints(face));
  for (const c of net.circles) grow(circularBBox(c));
  for (const sec of net.sectors) grow(circularBBox(sec));

  const figure = (fit) => {
    const items = [];
    for (const face of net.faces) items.push(...fillItem(s, face.map(fit.map)));
    for (const line of net.lines) {
      items.push({ type: 'line', points: [fit.map(line.p), fit.map(line.q)], ...strokeStyle(s, line.fold && foldDashed) });
    }
    for (const shape of [...net.circles, ...net.sectors]) items.push(...circularItems(shape, fit, s));
    return items;
  };

  if (!(dimensions && dimensions.show)) {
    const fit = computeFit(bbox, s.size, s.margin, {}, s.fixedScale);
    return scene(fit, s, figure(fit));
  }
  const o = { lengths: 'label', unit: '', decimals: 1, fontSize: 18, ...dimensions, color: s.stroke, strokeWidth: s.strokeWidth };
  const text = (v) => formatNumber(v, o.decimals) + o.unit;
  const { fit, ann } = fitWithPad(bbox, s.size, s.margin, (fit) => {
    const obstacles = net.lines.map((l) => [fit.map(l.p), fit.map(l.q)]);
    for (const shape of [...net.circles, ...net.sectors]) {
      const pts = (shape.startDeg === undefined
        ? arcSamples(shape.center, shape.radius, 0, 360)
        : [shape.center, ...arcSamples(shape.center, shape.radius, shape.startDeg, shape.endDeg), shape.center]
      ).map(fit.map);
      for (let i = 0; i + 1 < pts.length; i++) obstacles.push([pts[i], pts[i + 1]]);
    }
    const extra = [];
    for (const d of net.dims) if (d.radiusLine) obstacles.push([fit.map(d.p), fit.map(d.q)]);
    const points = [];
    if (net.angle) {
      // Central angle: a small arc at the apex and its value just beyond it.
      const a = net.angle;
      const r = Math.min(o.fontSize * 1.6, 0.3 * a.radius * fit.scale) / fit.scale;
      const arc = { center: a.center, radius: r, startDeg: a.startDeg, endDeg: a.endDeg };
      const pts = arcSamples(arc.center, r, arc.startDeg, arc.endDeg).map(fit.map);
      const d = `M${fmtPt(pts[0])} A${(r * fit.scale).toFixed(2)},${(r * fit.scale).toFixed(2)} 0 ${a.endDeg - a.startDeg > 180 ? 1 : 0} 0 ${fmtPt(pts.at(-1))}`;
      extra.push({ type: 'path', d, fill: 'none', stroke: o.color, strokeWidth: Math.max(0.75, o.strokeWidth * 0.6) });
      for (let i = 0; i + 1 < pts.length; i++) obstacles.push([pts[i], pts[i + 1]]);
      const mid = ((a.startDeg + a.endDeg) / 2) * (Math.PI / 180);
      const dir = [Math.cos(mid), Math.sin(mid)];
      points.push({ p: [a.center[0] + dir[0] * r, a.center[1] + dir[1] * r], dir, text: `${formatNumber(a.value, o.decimals)}°` });
    }
    const dims = net.dims.map((d) => ({ ...d, text: text(d.value) }));
    const ann = annotateSegments(dims, points, fit.map, obstacles, o);
    return { items: [...extra, ...ann.items], bounds: ann.bounds };
  }, s.fixedScale);
  const radiusLines = net.dims
    .filter((d) => d.radiusLine)
    .flatMap((d) => [
      { type: 'path', d: centerDot(fit.map(d.p), s.strokeWidth), stroke: 'none', strokeWidth: 0, fill: s.stroke },
      { type: 'line', points: [fit.map(d.p), fit.map(d.q)], stroke: s.stroke, strokeWidth: s.strokeWidth },
    ]);
  return scene(fit, s, [...figure(fit), ...radiusLines, ...ann.items]);
}

const SHAPE_FACTORIES = {
  cube: geometry3d.cube,
  box: geometry3d.box,
  triangularPrism: geometry3d.triangularPrism,
  quadrangularPrism: geometry3d.quadrangularPrism,
  triangularPyramid: geometry3d.triangularPyramid,
  quadrangularPyramid: geometry3d.quadrangularPyramid,
  cylinder: geometry3d.cylinder,
  cone: geometry3d.cone,
};

/**
 * @param {string} shapeName one of the keys of SHAPE_FACTORIES
 * @param {object} shapeParams passed straight to the shape factory
 * @param {string} projectionName 'isometric' | 'cavalier' | 'cabinet' | 'oblique'
 * @param {object} projectionOptions e.g. { angleDeg, scale }
 * @param {{hiddenLineMode?: 'dashed'|'hidden'}} style plus stroke/fill/size options
 * @param {object|null} dimensions annotations3d.js options ({ show, unit, decimals, fontSize });
 *   omitted or `{ show: false }` draws exactly the plain figure
 */
export function buildScene3D(shapeName, shapeParams, projectionName, projectionOptions = {}, style = {}, dimensions = null) {
  const factory = SHAPE_FACTORIES[shapeName];
  if (!factory) throw new RangeError(`unknown 3D shape: ${shapeName}`);
  const shape = factory(shapeParams);
  const matrix = matrixOf(projectionName, projectionOptions);
  const viewDir = viewDirectionOf(projectionName, projectionOptions);
  const s = { ...DEFAULT_STYLE, ...style };

  if (shape.kind === 'cylinder' || shape.kind === 'cone') {
    const outline = shape.kind === 'cylinder' ? cylinderOutline(shape, matrix, viewDir) : coneOutline(shape, matrix, viewDir);
    return buildCurvedScene(outline, s, shape, matrix, dimensions);
  }
  return buildPolyhedronScene(shape, matrix, viewDir, s, dimensions);
}

function buildPolyhedronScene(shape, matrix, viewDir, s, dimensions) {
  const projected = shape.vertices.map((p) => applyMatrix(matrix, p));
  const { hidden } = classifyEdges(shape.vertices, shape.faces, shape.edges, viewDir);
  const bbox = bboxOfPoints(projected);
  const project = (fit) => (v3d) => fit.map(applyMatrix(matrix, v3d));

  let fit;
  let dimItems = [];
  if (hasDimensions3D(dimensions)) {
    const dimOptions = { ...dimensions, color: s.stroke, strokeWidth: s.strokeWidth };
    const result = fitWithPad(bbox, s.size, s.margin, (fit) =>
      polyhedronDimensionItems(shape, projected.map(fit.map), project(fit), hidden, dimOptions), s.fixedScale);
    fit = result.fit;
    dimItems = result.ann.items;
  } else {
    fit = computeFit(bbox, s.size, s.margin, {}, s.fixedScale);
  }
  const mapped = projected.map(fit.map);

  const hiddenItems = [];
  const visibleItems = [];
  for (const edge of shape.edges) {
    const isHidden = hidden.has(`${edge.a}_${edge.b}`);
    if (isHidden && s.hiddenLineMode === 'hidden') continue;
    const line = { type: 'line', points: [mapped[edge.a], mapped[edge.b]], ...strokeStyle(s, isHidden) };
    (isHidden ? hiddenItems : visibleItems).push(line);
  }
  return scene(fit, s, [...fillItem(s, convexHull(mapped)), ...hiddenItems, ...visibleItems, ...dimItems]);
}

function arcPath(ellipse, arc, map) {
  const segments = ellipseArcBeziers(ellipse, arc.t0, arc.t1);
  const fmt = (p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`;
  let d = `M${fmt(map(segments[0][0]))}`;
  for (const [, c1, c2, p3] of segments) {
    d += ` C${fmt(map(c1))} ${fmt(map(c2))} ${fmt(map(p3))}`;
  }
  return d;
}

function buildCurvedScene(outline, s, shape, matrix, dimensions) {
  let bbox = bboxOfPoints(outline.extraPoints.length ? outline.extraPoints : [outline.rims[0].ellipse.center]);
  for (const rim of outline.rims) bbox = unionBBox(bbox, ellipseBBox(rim.ellipse));
  const project = (fit) => (v3d) => fit.map(applyMatrix(matrix, v3d));

  let fit;
  let dimItems = [];
  if (hasDimensions3D(dimensions)) {
    const dimOptions = { ...dimensions, color: s.stroke, strokeWidth: s.strokeWidth };
    const result = fitWithPad(bbox, s.size, s.margin, (fit) => curvedDimensionItems(shape.kind, shape, project(fit), dimOptions), s.fixedScale);
    fit = result.fit;
    dimItems = result.ann.items;
  } else {
    fit = computeFit(bbox, s.size, s.margin, {}, s.fixedScale);
  }

  const samples = [...outline.extraPoints];
  for (const rim of outline.rims) {
    for (let i = 0; i < 96; i++) samples.push(ellipsePoint(rim.ellipse, (2 * Math.PI * i) / 96));
  }

  const hiddenItems = [];
  const visibleItems = [];
  for (const rim of outline.rims) {
    for (const arc of rim.arcs) {
      const isHidden = !arc.visible;
      if (isHidden && s.hiddenLineMode === 'hidden') continue;
      const item = { type: 'path', d: arcPath(rim.ellipse, arc, fit.map), fill: 'none', ...strokeStyle(s, isHidden) };
      (isHidden ? hiddenItems : visibleItems).push(item);
    }
  }
  for (const [p, q] of outline.silhouettes) {
    visibleItems.push({ type: 'line', points: [fit.map(p), fit.map(q)], ...strokeStyle(s, false) });
  }
  return scene(fit, s, [...fillItem(s, convexHull(samples.map(fit.map))), ...hiddenItems, ...visibleItems, ...dimItems]);
}
