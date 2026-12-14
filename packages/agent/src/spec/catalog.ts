// Compact, progressive specification used by MCP `spec` and the CLI.
export const TOKENIZER_ID = "kreoda-proxy-v1 (UTF-8 bytes + identifier/punctuation split; not a BPE model tokenizer)";

export const CORE_SPEC = `KREODA MODELING LANGUAGE 1 (KML)
MCP model analyze:true returns analysis.ok/findings and per-body id, valid, volume, bboxMm=[minX,minY,minZ,maxX,maxY,maxZ], dimensionsMm=[X,Y,Z] in mm.
Units are mm; numbers accept mm cm m in deg rad. Bare numbers use the document unit (default mm).
Assignment:  body = box(w,d,h) |> fillet(edges.vertical, r=2) |> shell(t=2, open=faces.top) |> holes(d=4, at=[(-40,-20),(40,20)])
Pipeline operations create parametric B-Rep features in the authoritative OCCT core; each keeps history.
Constructors: box(width,depth,height) (Z-up), cylinder(r,h), sphere(r), polygon(points,plane=xy)
Operations: extrude(d), revolve(angle), union(shape), subtract(shape), intersect(shape), fillet(edges,r), chamfer(edges,d), shell(t,open=faces), hole(d,at=(x,y),face=faces.top,through=true,depth=), holes(...), mirror(axis.x|y|z), linear(count,spacing,axis), circular(count,angle,axis), translate(x,y,z), rotate(x,y,z)
Surface ops: profile |> surface_extrude(d=), surface_revolve(angle=), surface_loft(profile2,...), surface_sweep(path), surface_offset(d=), surface_sew(other,...), surface_trim(tool=,keep=faces.all,uv=[u,v]), surface_extend(edge=edges.top,d=), surface_thicken(t=)
Thread: cylinder(minorDiameter/2,length) |> thread(major=10,pitch=1.5,length=6) - native swept helical B-Rep with ISO metric basic-profile geometry and ISO-derived flats and depths; threaded_rod/threaded_hole are square-thread approximations.
Sketch placement: polygon(points,plane=xy,offset=20) and polyline(points,plane,offset=) create a datum-offset sketch; offset follows the plane normal (XY:+Z, XZ:-Y, YZ:+X).
Selectors: faces.top|bottom|side|planar|cylindrical(d=)|parallel_to(axis.z); edges.vertical|horizontal|outer|circular|top|bottom|parallel_to(axis.z); holes(d=)
Use assert before each mandatory check. A failed assertion rolls back the transaction. Checks: valid(s), volume(s), width/height/depth(s), bbox(s), thickness(s), diameter(sel), hole_count(s), distance(a,b), clearance(a,b), no_interference(a,b), symmetry(s,axis.x), near(a,b,tol), mass(s,density)
Edit one parameter without rebuilding: set body.width = 120   |   set h1.diameter = 5
Labels: ... |> hole(d=4) @h1
Exports: export(body,"part.step") (icad step stl 3mf obj gltf glb)
Render: render(body,path="preview.png",views=["iso","front","top","right"],width=1200,height=800)
Functions: fn plate(w,d,t=3) { p = box(w,d,t) return p }
Repeats: for i in 0..3 { ... }
Comments: # or //. Optional header on its own line: \`kml 1\`.`;

export const TOPICS: Record<string, string> = {
  overview: CORE_SPEC,
  kml: CORE_SPEC,
  assertions: [
    "KML ASSERTIONS",
    "Use assert followed by a Boolean expression. Measurement calls alone perform no assertion.",
    "Set explicit tolerances with near(actual, expected, tolerance). A failed mandatory assert rolls back its transaction.",
    "```kml",
    "kml 1",
    "units(mm)",
    "body = box(100, 50, 20)",
    "assert valid(body)",
    "assert near(width(body), 100, 0.01)",
    "assert near(depth(body), 50, 0.01)",
    "assert near(height(body), 20, 0.01)",
    "assert near(volume(body), 100000, 0.1)",
    "```",
  ].join("\n"),
  selectors: `SEMANTIC SELECTORS (resolved through persistent topology, never array indices)
faces.top|bottom: plane normal +Z/-Z, highest/lowest centroid
faces.side: vertical planar faces; faces.planar|cylindrical|spherical|conical|toric
faces.parallel_to(axis.z) / faces.perpendicular_to(axis.z)
faces.cylindrical(radius=5) or (diameter=10)
edges.vertical|horizontal: straight edges parallel/perpendicular to Z
edges.outer: edges touching the body bounding-box boundary; combine edges.vertical.outer
edges.circular; edges.top|bottom: highest/lowest boundary loop by bbox centre; holes(d=6)
Ambiguity returns SELECTOR_AMBIGUOUS with candidate persistent IDs; empty returns SELECTOR_EMPTY.`,
  inspect: `INSPECT (headless, deterministic)
summary/features/body/faces/edges/volume/area/bbox/mass/distance/angle/thickness/interference/validate/radius/diameter/manipulators/topology/select.
All measurements come from OCCT B-Rep or the derived tessellation; bases are labelled exact|heuristic|estimate.
Volumes mm3, areas mm2, lengths mm. Selected scope uses featureId/bodyId/referenceId.
Feature rows include kmlLabels when persisted KML refs match the current snapshot; use a label shown on the target row. If a row lists h1: model({incremental:true, script:"set h1.diameter = 10"}).`,
  print: `KREODA PRINT (FDM)
Profiles: bambu-x1c, bambu-p1s, bambu-a1, prusa-mk4, generic-fdm. Materials: pla/petg/abs per profile.
Exact: bed fit, B-Rep sampled minimum thickness, B-Rep volume, export round-trip.
Heuristic: overhang area, bridge candidates, multiple shells, small details, stability/tipping.
Estimate: mass (solid, no infill; density from profile). Not a slicer; never a structural safety claim.
Visual map colours: green=ok, yellow=bridge, orange/red=overhang conditions; use inspect/print output for non-multimodal agents.`,
  render: `HEADLESS RENDER (CPU software rasterizer, no GPU/Electron)
Views: iso, front, back, left, right, top, bottom; four-view composite; wireframe; x-ray; section (axis+offset); exploded; highlighted faces.
PNG raster + SVG dimensioned blueprint. The SVG uses raster hidden-line removal (approximate, declared) and bounding-box dimensions.`,
  errors: `ERROR ENVELOPE
Every failure returns a stable code, message and, when available, feature/entity, measured and required values, and suggestions.
KML codes: KML_PARSE, KML_TYPE, KML_UNDEFINED, KML_SELECTOR_EMPTY, KML_SELECTOR_AMBIGUOUS, KML_REBUILD_REQUIRED, KML_ASSERT_FAILED, KML_PATH.
Quality codes: GEOM_BREP_INVALID, GEOM_MESH_NON_MANIFOLD, GEOM_INTERFERENCE, GEOM_WALL_TOO_THIN, PRINT_BED_EXCEEDED, PRINT_OVERHANG, PRINT_WALL_TOO_THIN, PRINT_UNSTABLE, EXPORT_*.
A failed mandatory assertion rolls the whole call back.`,
  components: `PARAMETRIC GENERATORS (composed from typed B-Rep operations)
gear(module,teeth,thickness,bore=0,pressureAngle=20): spur gear with a centred bore and pressure-angle-dependent straight tooth segments at nominal root, pitch and tip radii.
bearing_seat(od,id,width,plate=,thickness=): cylindrical pocket + through bore (nominal fit).
dovetail(width,height,depth,neck=): block with trapezoidal cutter.
snap_hook(length,base=,height=,hook=,thickness=): cantilever profile; no strain simulation.
hinge(length=,width=,plate=,barrel=,pin=): knuckle leaf with pin bore; pair with a mirrored leaf.
threaded_rod(diameter,pitch,length,...) and threaded_hole(diameter,pitch,depth,block=,...) are external/internal square-thread approximations built from real B-Rep ribs (stepped flanks, not ISO V-threads).`,
  workflow: `AGENT WORKFLOW
1 model: send one KML program with all operations, asserts, and optional render/export. Atomic.
2 inspect: query only the scope you need (summary, faces, thickness, interference). Prefer semantic selectors.
3 Fix with a small KML edit (set body.width=... or set h1.diameter=...) using the same project.
4 Re-run mandatory assertions; only a committed revision is success.
5 export with verification; render only when a human or multimodal model needs it.`,
  limits: `HONEST LIMITS
- Native thread uses the ISO metric basic profile. Square-thread generators use stepped flanks. Gear flanks use a trapezoidal approximation.
- Hidden-line removal in blueprints is raster-approximate.
- Overhang/bridge/stability checks are heuristics; the slicer remains authoritative.
- Standalone MCP owns one headless document; live Desktop/Quest co-editing uses the existing authenticated session bridge, not this process.
- Linux build must be produced from source with OCCT; Windows binaries are not portable.`,
  primitives: [
    "KML PRIMITIVES",
    "box(w,d,h) is X×Y×Z; cylinder(r,h) uses radius then height along +Z; sphere(r) uses radius.",
    "```kml",
    "box_part = box(20, 10, 4)",
    "cylinder_part = cylinder(5, 12)",
    "sphere_part = sphere(6)",
    "assert valid(box_part)",
    "assert valid(cylinder_part)",
    "assert valid(sphere_part)",
    "```",
  ].join("\n"),
  boolean: [
    "BOOLEAN PIPELINES",
    "Use subtract(tool) or union(tool) in a shape pipeline.",
    "```kml",
    "base = box(20, 20, 10)",
    "bore = cylinder(4, 12) |> translate(10, 10, -1)",
    "cut = base |> subtract(bore)",
    "left = box(10, 10, 5)",
    "right = box(4, 4, 6) |> translate(8, 3, 0)",
    "joined = left |> union(right)",
    "assert valid(cut)",
    "assert valid(joined)",
    "```",
  ].join("\n"),
  loops: [
    "KML LOOPS",
    "The loop visits both endpoints.",
    "```kml",
    "for i in 0..2 {",
    "  print(i)",
    "}",
    "```",
  ].join("\n"),
  edge_treatments: [
    "FILLET, CHAMFER, SHELL",
    "Use semantic edge/face selectors in the pipeline; fillet takes r, chamfer takes d, shell takes t and open.",
    "```kml",
    "rounded = box(40, 30, 20) |> fillet(edges.vertical, r=2)",
    "beveled = box(40, 30, 20) |> chamfer(edges.vertical, d=1)",
    "hollow = box(40, 30, 20) |> shell(t=2, open=faces.top)",
    "assert valid(rounded)",
    "assert valid(beveled)",
    "assert valid(hollow)",
    "```",
  ].join("\n"),
  parametric_edits: [
    "PARAMETRIC EDITS",
    "Label operation with `@h1`. Call `inspect(method:\"features\")`; use matching row's `kmlLabels` value in `model({incremental:true, script:\"set h1.diameter = 10\"})`.",
    "```kml",
    "body = box(50, 30, 10) |> hole(d=8, at=(0,0)) @h1",
    "assert valid(body)",
    "assert diameter(h1) == 8mm",
    "```",
    "```kml",
    "set h1.diameter = 10",
    "assert diameter(h1) == 10mm",
    "```",
    "Body parameter form: `set body.width = 120`.",
  ].join("\n"),
};

const TOPIC_ALIASES = new Map([
  ["cylinder", "primitives"],
  ["gear", "components"],
  ["box", "primitives"],
  ["kml primitives", "primitives"],
  ["primitives cylinder", "primitives"],
  ["primitives box cylinder", "primitives"],
  ["basics", "overview"],
  ["modeling basics", "overview"],
  ["kml basics", "overview"],
  ["kml syntax basics", "overview"],
  ["syntax", "overview"],
  ["booleans", "boolean"],
  ["boolean operations", "boolean"],
  ["boolean subtract", "boolean"],
  ["primitives boolean", "boolean"],
  ["primitives and boolean operations", "boolean"],
  ["modeling primitives and boolean operations", "boolean"],
  ["fillet", "edge_treatments"],
  ["chamfer", "edge_treatments"],
  ["shell", "edge_treatments"],
  ["fillet edges selection", "edge_treatments"],
  ["chamfer fillet edge selection", "edge_treatments"],
  ["chamfers and fillets", "edge_treatments"],
  ["shell / hollow", "edge_treatments"],
  ["edit feature parameters", "parametric_edits"],
  ["edit feature parameters box", "parametric_edits"],
  ["hole feature parameters edit", "parametric_edits"],
  ["edits", "parametric_edits"],
]);

export const MCP_TOOLS = [
  {
    name: "model",
    description: "Run atomic KML with asserts; analyze:true returns per-body dimensionsMm and valid. Reuse if conclusive. Example: `body = box(10,10,10)`.",
    inputSchema: {
      type: "object",
      properties: {
        script: { type: "string" },
        project: { type: "string" },
        incremental: { type: "boolean" },
        strict: { type: "boolean" },
        save: { type: "boolean" },
        analyze: { type: "boolean" },
      },
      required: ["script"],
    },
  },
  {
    name: "inspect",
    description: "Per-feature inspect: pass params.featureId.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", description: "summary|features|body|faces|edges|volume|area|bbox|mass|distance|angle|thickness|interference|validate|radius|diameter|manipulators|topology|select" },
        params: { type: "object" },
        project: { type: "string" },
      },
      required: ["method"],
    },
  },
  {
    name: "transaction",
    description: "Atomicity and history.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "begin|commit|rollback|undo|redo|checkpoint|restore|status" },
        label: { type: "string" },
        path: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "export",
    description: "Verified export and CPU render/blueprint.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", description: "step|stl|3mf|obj|gltf|glb|icad" },
        path: { type: "string" },
        verify: { type: "boolean" },
        render: { type: "string" },
        views: { type: "array", items: { type: "string" } },
        blueprint: { type: "string" },
        width: { type: "number" },
        height: { type: "number" },
        section: { type: "object" },
        explodeMm: { type: "number" },
        mode: { type: "string", enum: ["shaded", "wireframe", "xray"] },
      },
    },
  },
  {
    name: "spec",
    description: "Progressive docs.",
    inputSchema: {
      type: "object",
      properties: { topic: { type: "string" } },
    },
  },
] as const;

/** Deterministic proxy token count: bytes + identifier/punctuation splitting.
 * Reported explicitly instead of pretending to be a BPE tokenizer. */
export function proxyTokens(text: string): number {
  const chunks = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) ?? [];
  return chunks.length + Math.ceil(text.replace(/[A-Za-z0-9_\s]/g, "").length / 2);
}

export function toolSchemaProxyTokens(): number {
  return proxyTokens(JSON.stringify(MCP_TOOLS));
}

export function specText(topic?: string): string {
  if (!topic) {
    return [
      CORE_SPEC.split("\n").slice(0, 14).join("\n"),
      "",
      `TOPICS: ${Object.keys(TOPICS).join(", ")}`,
      `MCP tools: ${MCP_TOOLS.map((t) => t.name).join(", ")}`,
      `tokenizer: ${TOKENIZER_ID}`,
      `tool schema proxy tokens: ${toolSchemaProxyTokens()}`,
      `topic byte sizes: ${Object.entries(TOPICS).map(([k, v]) => `${k}=${Buffer.byteLength(v)}B`).join(", ")}`,
    ].join("\n");
  }
  const normalized = topic.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(TOPICS, normalized)) return TOPICS[normalized]!;
  const alias = TOPIC_ALIASES.get(normalized);
  if (alias !== undefined) return TOPICS[alias]!;
  return `unknown topic ${topic}; available: ${Object.keys(TOPICS).join(", ")}`;
}
