import { test } from "node:test";
import assert from "node:assert/strict";
import { compileKml } from "../kml/index.js";
import { MCP_TOOLS, specText } from "../spec/catalog.js";

test("model tool example compiles and KML header is explicitly optional", () => {
  const description = MCP_TOOLS.find((tool) => tool.name === "model")?.description;
  const example = description?.match(/Example: `([^`]+)`/)?.[1];
  assert.ok(example, "model tool must include a one-line KML example");
  const compiled = compileKml(example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  assert.match(specText("kml"), /Optional header on its own line: `kml 1`\./);
});
