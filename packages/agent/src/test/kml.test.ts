import { test } from "node:test";
import assert from "node:assert/strict";
import { parseKml, compileKml } from "../kml/index.js";

test("parses the documented pipeline, units and labels", () => {
  const src = `kml 1
units(mm)
w = 100
body = box(w, 60, 30)
  |> fillet(edges.vertical, r=3)
  |> shell(t=2, open=faces.top)
  |> holes(d=4, at=[(-40,-20),(40,20)]) @holes
assert valid(body)
assert diameter(holes) == 4mm
`;
  const program = parseKml(src);
  assert.equal(program.statements.length, 6);
  const compile = compileKml(src);
  assert.equal(compile.ok, true, JSON.stringify(compile.diagnostics));
  assert.deepEqual(compile.symbols, ["w", "body"]);
  assert.ok(compile.plan.some((p) => p.operation === "shell"));
  assert.ok(compile.plan.some((p) => p.operation === "holes" && p.label === "holes"));
});

test("reports stable syntax diagnostics with locations", () => {
  const r = compileKml("kml 1\nbody = box(1,2\n");
  assert.equal(r.ok, false);
  assert.equal(r.diagnostics[0]?.code, "KML_PARSE");
  assert.ok((r.diagnostics[0]?.line ?? 0) >= 2);
});

test("supports functions, loops and tuple points", () => {
  const src = `kml 1
fn plate(w, d=20, t=3) {
  p = box(w, d, t)
  return p
}
a = plate(40, 20, 3)
for i in 0..2 {
  print(i)
}
assert valid(a)
`;
  const r = compileKml(src);
  assert.equal(r.ok, true, JSON.stringify(r.diagnostics));
});

test("edit-only scripts resolve state labels", () => {
  const r = compileKml("set h1.diameter = 10\nassert diameter(h1) == 10mm\n");
  assert.equal(r.ok, true, JSON.stringify(r.diagnostics));
  assert.ok(r.diagnostics.some((d) => d.code === "KML_SET_STATE"));
});
