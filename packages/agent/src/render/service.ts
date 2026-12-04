import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { CoreSession } from "../core/session.js";
import { renderFourView, renderPng, type RenderBody, type RenderOptions, type Vec3 } from "./raster.js";
import { blueprintSvg } from "./blueprint.js";
import { displayedSolids } from "../geometry/display.js";

const PALETTE: [number, number, number][] = [
  [71, 128, 166],
  [126, 165, 132],
  [186, 145, 92],
  [147, 128, 176],
  [188, 106, 106],
  [94, 156, 160],
];

export interface LoadOptions {
  includeHidden?: boolean;
  explode?: number;
  triangleColors?: Map<string, Uint8Array>;
}

export async function loadRenderBodies(session: CoreSession, opts: LoadOptions = {}): Promise<RenderBody[]> {
  const snap = await session.snapshot();
  const tips = displayedSolids(snap);
  const bodies: RenderBody[] = [];
  let index = 0;
  for (const tip of tips) {
    try {
      const mesh = await session.mesh(tip.featureId, 2);
      if (mesh.indices.length === 0) continue;
      const explode: Vec3 = opts.explode ? [index * opts.explode, index * opts.explode * 0.35, 0] : [0, 0, 0];
      bodies.push({
        id: tip.bodyId ?? tip.featureId,
        name: tip.featureId,
        mesh,
        color: PALETTE[index % PALETTE.length]!,
        visible: true,
        exploded: explode,
        triangleColors: opts.triangleColors?.get(tip.featureId) ?? null,
      });
      index++;
    } catch {
      // A broken body must not hide the rest of the model; callers that need
      // strictness validate first.
    }
  }
  return bodies;
}

export interface RenderRequestOptions extends RenderOptions {
  views?: Array<"iso" | "front" | "right" | "top" | "back" | "left" | "bottom">;
  combine?: boolean;
  format?: "png" | "svg";
  explodeMm?: number;
  blueprint?: boolean;
}

export interface RenderArtifacts {
  files: { path: string; kind: string; bytes: number }[];
  warnings: string[];
}

export async function renderToFiles(
  session: CoreSession,
  outPath: string,
  opts: RenderRequestOptions = {},
  triangleColors?: Map<string, Uint8Array>,
): Promise<RenderArtifacts> {
  const bodies = await loadRenderBodies(session, { explode: opts.explodeMm, triangleColors });
  if (bodies.length === 0) throw new Error("render: the document has no visible solid bodies");
  await mkdir(dirname(outPath), { recursive: true });
  const files: RenderArtifacts["files"] = [];
  const warnings: string[] = [];
  if (opts.blueprint) {
    const svg = blueprintSvg(bodies, await session.snapshot());
    await writeFile(outPath, svg, "utf8");
    files.push({ path: outPath, kind: "blueprint-svg", bytes: Buffer.byteLength(svg) });
    return { files, warnings };
  }
  if (opts.combine) {
    const png = renderFourView(bodies, opts);
    await writeFile(outPath, png);
    files.push({ path: outPath, kind: "four-view-png", bytes: png.length });
    return { files, warnings };
  }
  const views = opts.views ?? ["iso"];
  if (views.length === 1) {
    const png = renderPng(bodies, { view: views[0]! }, { ...opts, label: (opts.label ?? views[0]!.toUpperCase()) });
    await writeFile(outPath, png);
    files.push({ path: outPath, kind: "png", bytes: png.length });
    return { files, warnings };
  }
  for (const view of views) {
    const target = outPath.replace(/\.png$/i, "") + `-${view}.png`;
    const png = renderPng(bodies, { view }, { ...opts, label: view.toUpperCase() });
    await writeFile(target, png);
    files.push({ path: target, kind: "png", bytes: png.length });
  }
  return { files, warnings };
}
