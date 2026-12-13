import { test } from "node:test";
import assert from "node:assert/strict";
import { compileKml } from "../kml/index.js";
import { MCP_TOOLS, specText, toolSchemaProxyTokens, TOPICS } from "../spec/catalog.js";

test("model tool example compiles and KML header is explicitly optional", () => {
  const description = MCP_TOOLS.find((tool) => tool.name === "model")?.description;
  const example = description?.match(/Example: `([^`]+)`/)?.[1];
  assert.ok(example, "model tool must include a one-line KML example");
  const compiled = compileKml(example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  assert.match(specText("kml"), /Optional header on its own line: `kml 1`\./);
});

test("spec topics resolve exact common aliases and runnable KML", () => {
  const aliases: Array<[string, string]> = [
    ["cylinder", "primitives"],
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
    ["gear", "components"],
  ];
  for (const [alias, topic] of aliases) assert.equal(specText(alias), specText(topic), alias);
  assert.equal(specText("  KML Primitives  "), specText("primitives"));
  assert.equal(specText("  FILLET  "), specText("edge_treatments"));
  assert.match(specText("primitives"), /cylinder_part = cylinder\(5, 12\)/);
  assert.match(specText("boolean"), /subtract\(bore\)/);
  assert.match(specText("boolean"), /union\(right\)/);
  assert.match(specText("loops"), /for i in 0\.\.2/);
  assert.match(specText("edge_treatments"), /chamfer\(edges\.vertical, d=1\)/);
  assert.match(specText("parametric_edits"), /kmlLabels/);
  assert.match(specText("parametric_edits"), /model\(\{incremental:true, script:/);
  assert.match(specText("parametric_edits"), /set h1\.diameter = 10/);
  assert.match(specText("parametric_edits"), /set body\.width = 120/);
  assert.equal(toolSchemaProxyTokens(), 999);

  for (const topic of ["primitives", "boolean", "loops", "edge_treatments", "parametric_edits"]) {
    const samples = [...specText(topic).matchAll(/```kml\s*\n([\s\S]*?)\n```/g)];
    assert.ok(samples.length > 0, `${topic} must include a KML example`);
    for (const sample of samples) {
      const compiled = compileKml(sample[1]!);
      assert.equal(compiled.ok, true, `${topic}: ${JSON.stringify(compiled.diagnostics)}`);
    }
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
