import type { Snapshot } from "../core/session.js";
import { hiddenLineEdges, type RenderBody } from "./raster.js";

const esc = (s: string): string => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);

/**
 * Dimensioned wireframe blueprint. The sheet contains front/top/right views
 * with raster hidden-line removal, overall dimensions and a title block.
 * Orthographic projections are in millimetres; SVG user units are mm at 1:1
 * unless the view is scaled (the scale is printed in the title block).
 */
export function blueprintSvg(bodies: RenderBody[], snapshot: Snapshot): string {
  const sheetW = 1380;
  const sheetH = 960;
  const views = [
    { view: "front" as const, title: "FRONT", x: 40, y: 90, w: 600, h: 380 },
    { view: "top" as const, title: "TOP", x: 40, y: 510, w: 600, h: 360 },
    { view: "right" as const, title: "RIGHT", x: 700, y: 90, w: 460, h: 380 },
  ];
  let min: [number, number, number] = [Infinity, Infinity, Infinity];
  let max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of bodies) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, b.mesh.bboxMm[i]!);
      max[i] = Math.max(max[i]!, b.mesh.bboxMm[i + 3]!);
    }
  }
  if (!Number.isFinite(min[0]!)) min = [0, 0, 0];
  if (!Number.isFinite(max[0]!)) max = [0, 0, 0];
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const parts: string[] = [];
  parts.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${sheetW}" height="${sheetH}" viewBox="0 0 ${sheetW} ${sheetH}">`);
  parts.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
  parts.push(`<g stroke="#cbd5e1" stroke-width="1" fill="none">`);
  parts.push(`<rect x="20" y="20" width="${sheetW - 40}" height="${sheetH - 40}"/>`);
  parts.push(`<line x1="20" y1="70" x2="${sheetW - 20}" y2="70"/>`);
  parts.push(`</g>`);
  parts.push(`<text x="40" y="52" font-family="monospace" font-size="24" fill="#0f172a">KREODA BLUEPRINT</text>`);
  parts.push(`<text x="${sheetW - 40}" y="52" text-anchor="end" font-family="monospace" font-size="14" fill="#475569">UNITS MM · ${esc(snapshot.documentId)} · REV ${snapshot.revision}</text>`);

  for (const v of views) {
    const { lines, bounds } = hiddenLineEdges(bodies, v.view, v.w, v.h);
    parts.push(`<g transform="translate(${v.x},${v.y})">`);
    parts.push(`<rect width="${v.w}" height="${v.h}" fill="#fbfcfe" stroke="#e2e8f0"/>`);
    parts.push(`<text x="10" y="22" font-family="monospace" font-size="14" fill="#334155">${v.title}</text>`);
    // Fit the hidden-line raster (already fitted) into the view rectangle
    // with a small margin.
    for (const [x0, y0, x1, y1] of lines) {
      if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
      parts.push(`<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" stroke="#0f172a" stroke-width="1.1"/>`);
    }
    // Overall dimension on the widest projected extent.
    const dimY = v.h - 24;
    parts.push(`<line x1="30" y1="${dimY}" x2="${v.w - 30}" y2="${dimY}" stroke="#64748b" stroke-width="0.8" marker-start="url(#arrow)" marker-end="url(#arrow)"/>`);
    const label =
      v.view === "top" ? `${size[0]!.toFixed(2)} × ${size[1]!.toFixed(2)} mm`
      : v.view === "right" ? `${size[1]!.toFixed(2)} × ${size[2]!.toFixed(2)} mm`
      : `${size[0]!.toFixed(2)} × ${size[2]!.toFixed(2)} mm`;
    parts.push(`<text x="${v.w / 2}" y="${dimY - 6}" text-anchor="middle" font-family="monospace" font-size="12" fill="#334155">${label}</text>`);
    void bounds;
    parts.push(`</g>`);
  }

  // Isometric thumbnail.
  const iso = hiddenLineEdges(bodies, "iso", 280, 240);
  parts.push(`<g transform="translate(700,510)">`);
  parts.push(`<rect width="280" height="240" fill="#fbfcfe" stroke="#e2e8f0"/>`);
  parts.push(`<text x="10" y="20" font-family="monospace" font-size="13" fill="#334155">ISOMETRIC</text>`);
  for (const [x0, y0, x1, y1] of iso.lines) {
    if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
    parts.push(`<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" stroke="#0f172a" stroke-width="1"/>`);
  }
  parts.push(`</g>`);

  // BOM / feature table.
  parts.push(`<g transform="translate(700,790)">`);
  parts.push(`<text x="0" y="0" font-family="monospace" font-size="15" fill="#0f172a">FEATURES (${snapshot.features.length})</text>`);
  const rows = snapshot.features.filter((f) => f.bodyTip).slice(0, 10);
  rows.forEach((f, i) => {
    parts.push(`<text x="0" y="${22 + i * 18}" font-family="monospace" font-size="11" fill="#475569">${esc(f.featureId)} · ${esc(f.type)}${f.volumeMm3 !== undefined ? ` · ${f.volumeMm3.toFixed(1)} mm³` : ""}</text>`);
  });
  parts.push(`</g>`);

  parts.push(`<text x="40" y="${sheetH - 30}" font-family="monospace" font-size="10" fill="#94a3b8">PROJECTION: ORTHOGRAPHIC · HIDDEN LINES: RASTER DEPTH-BUFFER (APPROXIMATE, NOT ANALYTIC HLR) · DIMENSIONS: BOUNDING BOX</text>`);
  parts.push(`<text x="${sheetW - 40}" y="${sheetH - 30}" text-anchor="end" font-family="monospace" font-size="10" fill="#94a3b8">SCALE FIT · DRAWN BY KREODA HEADLESS</text>`);
  parts.push(`</svg>`);
  return parts.join("\n");
}
