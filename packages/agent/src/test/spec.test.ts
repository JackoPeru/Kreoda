import { test } from "node:test";
import assert from "node:assert/strict";
import { compileKml } from "../kml/index.js";
import { MCP_TOOLS, specText, TOPICS } from "../spec/catalog.js";

test("model tool example compiles and KML header is explicitly optional", () => {
  const description = MCP_TOOLS.find((tool) => tool.name === "model")?.description;
  const example = description?.match(/Example: `([^`]+)`/)?.[1];
  assert.ok(example, "model tool must include a one-line KML example");
  const compiled = compileKml(example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  assert.match(specText("kml"), /Optional header on its own line: `kml 1`\./);
});

test("spec topics give exact aliases and runnable KML for common requests", () => {
  assert.equal(specText("cylinder"), specText("primitives"));
  assert.equal(specText("gear"), specText("components"));
  assert.match(specText("primitives"), /cylinder_part = cylinder\(5, 12\)/);
  assert.match(specText("boolean"), /subtract\(bore\)/);
  assert.match(specText("boolean"), /union\(right\)/);
  assert.match(specText("loops"), /for i in 0\.\.2/);

  for (const topic of ["primitives", "boolean", "loops"]) {
    const sample = specText(topic).match(/```kml\s*\n([\s\S]*?)\n```/);
    assert.ok(sample, `${topic} must include a KML example`);
    const compiled = compileKml(sample[1]!);
    assert.equal(compiled.ok, true, `${topic}: ${JSON.stringify(compiled.diagnostics)}`);
  }
});

test("spec keeps legacy topics and rejects unknown or inherited names", () => {
  assert.match(specText("overview"), /^KREODA MODELING LANGUAGE 1 \(KML\)/);
  assert.match(specText("components"), /^PARAMETRIC GENERATORS/);
  assert.match(specText("selectors"), /^SEMANTIC SELECTORS/);
  assert.deepEqual(Object.keys(TOPICS).slice(0, 11), [
    "overview", "kml", "assertions", "selectors", "inspect", "print", "render", "errors", "components", "workflow", "limits",
  ]);

  const available = Object.keys(TOPICS).join(", ");
  for (const topic of ["not-a-topic", "constructor", "__proto__", "toString"]) {
    assert.equal(specText(topic), `unknown topic ${topic}; available: ${available}`);
  }
});
