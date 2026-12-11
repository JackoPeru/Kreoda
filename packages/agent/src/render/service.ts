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

type RenderOutput = { path: string; kind: string; data: Buffer | string; encoding?: BufferEncoding };
type RenderView = NonNullable<RenderRequestOptions["views"]>[number];
const RENDER_VIEWS = new Set<RenderView>(["iso", "front", "right", "top", "back", "left", "bottom"]);

export async function renderToFiles(
  session: CoreSession,
  outPath: string,
  opts: RenderRequestOptions = {},
  triangleColors?: Map<string, Uint8Array>,
  authorizePath?: (path: string) => string,
): Promise<RenderArtifacts> {
  const bodies = await loadRenderBodies(session, { explode: opts.explodeMm, triangleColors });
  if (bodies.length === 0) throw new Error("render: the document has no visible solid bodies");
  const outputs: RenderOutput[] = [];
  const warnings: string[] = [];
  if (opts.blueprint) {
    const svg = blueprintSvg(bodies, await session.snapshot());
    outputs.push({ path: outPath, kind: "blueprint-svg", data: svg, encoding: "utf8" });
  } else if (opts.combine) {
    const png = renderFourView(bodies, opts);
    outputs.push({ path: outPath, kind: "four-view-png", data: png });
  } else {
    const rawViews: unknown = opts.views ?? ["iso"];
    if (!Array.isArray(rawViews)) throw new Error("render: views must be an array");
    for (const view of rawViews) {
      if (typeof view !== "string" || !RENDER_VIEWS.has(view as RenderView)) {
        throw new Error(`render: unsupported view ${typeof view === "string" ? view : typeof view}`);
      }
    }
    const views = rawViews as RenderView[];
    if (views.length === 1) {
      const view = views[0]!;
      const png = renderPng(bodies, { view }, { ...opts, label: (opts.label ?? view.toUpperCase()) });
      outputs.push({ path: outPath, kind: "png", data: png });
    } else {
      for (const view of views) {
        const target = outPath.replace(/\.png$/i, "") + `-${view}.png`;
        const png = renderPng(bodies, { view }, { ...opts, label: view.toUpperCase() });
        outputs.push({ path: target, kind: "png", data: png });
      }
    }
  }

  // Authorize every effective output before any directory or file is created.
  const approved = outputs.map((output) => ({
    ...output,
    path: authorizePath ? authorizePath(output.path) : output.path,
  }));
  for (const output of approved) await mkdir(dirname(output.path), { recursive: true });

  const files: RenderArtifacts["files"] = [];
  for (const output of approved) {
    const path = authorizePath ? authorizePath(output.path) : output.path;
    await writeFile(path, output.data, output.encoding);
    files.push({ path, kind: output.kind, bytes: typeof output.data === "string" ? Buffer.byteLength(output.data) : output.data.length });
  }
  return { files, warnings };
}
