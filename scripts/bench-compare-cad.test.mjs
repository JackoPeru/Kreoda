import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rescoreReport, selectTasks } from "./bench-compare-cad.mjs";

const KREODA_EMPTY = JSON.stringify({ error: {
  code: "EXPORT_FAILED",
  message: "EXPORT_FAILED: nothing to export: the document has no solids",
} });
const FORMA_EMPTY = "ERR: scene has no parts to export";

function candidate({
  taskId = "empty", engine = "kreoda", attempt = 1, status = "iteration_limit", finalEmitted = false,
  verification = { status: "unverified", metrics: null, checks: [] },
  harnessExport = { status: "error", result: { isError: true, content: [KREODA_EMPTY] } },
  requirements = [{ name: "geometry", kind: "geometry", status: "unverified", reason: "No geometry metrics." }],
  scores = { geometry: "unmeasured", agentCompletion: "fail", fullRequirements: "unmeasured" },
} = {}) {
  return {
    schema: "paired-cad-result/v1", engine, taskId, attempt,
    agent: { status, finalEmitted }, independentGeometry: verification, harnessExport, requirements, scores,
  };
}

function report(results, taskIds = [...new Set(results.map((result) => result.taskId))], attempts = 1) {
  return {
    schema: "paired-cad-report/v1", status: "rate_limited", partial: true,
    config: { attempts, taskCount: taskIds.length, taskIds }, results, summary: { stale: true },
  };
}

function legacyEligibleAtK(results, taskIds, attempts, metric) {
  return taskIds.filter((taskId) => {
    const firstK = Array.from({ length: attempts }, (_, index) => results.find((result) => result.taskId === taskId && result.engine === "kreoda" && result.attempt === index + 1)?.scores?.[metric] ?? "unmeasured");
    return firstK.includes("pass") || firstK.every((state) => state === "pass" || state === "fail");
  }).length;
}

function verifyExactFailure(input, engine) {
  const rawBefore = structuredClone(input);
  const before = input.results[0].scores;
  assert.equal(before.geometry, "unmeasured");
  const after = rescoreReport(input);
  assert.notEqual(after, input);
  assert.notEqual(after.results, input.results);
  assert.deepEqual(input, rawBefore, "offline correction must not mutate source records");
  assert.equal(after.status, input.status);
  assert.equal(after.partial, input.partial);
  assert.deepEqual(after.config, input.config);
  assert.deepEqual(after.results[0].scores, { geometry: "fail", agentCompletion: "fail", fullRequirements: "fail" });
  assert.equal(after.results[0].requirements.find((item) => item.name === "geometry").status, "fail");
  assert.equal(after.results[0].engine, engine);
}

verifyExactFailure(report([candidate()]), "kreoda");
verifyExactFailure(report([candidate({ engine: "forma", harnessExport: {
  status: "error", result: { isError: true, content: [`  ${FORMA_EMPTY}  `] },
} })]), "forma");

for (const status of ["mcp_error", "provider_error"]) {
  const result = candidate({ status });
  const after = rescoreReport(report([result]));
  assert.deepEqual(after.results[0].scores, { geometry: "unmeasured", agentCompletion: "unmeasured", fullRequirements: "unmeasured" }, `${status} stays unmeasured`);
  assert.equal(after.results[0].requirements[0].status, "unverified", `${status} does not gain a geometry failure`);
}

const unsupportedOrMalformed = [
  candidate({ harnessExport: { status: "error", result: { isError: true, content: ["ERR: STEP export failed"] } } }),
  candidate({ harnessExport: { status: "error", result: { isError: true, content: ["{malformed JSON"] } } }),
  candidate({ harnessExport: { status: "error", result: { isError: true, content: [JSON.stringify({ error: { code: "EXPORT_FAILED", message: "EXPORT_FAILED: no solids" } })] } } }),
  candidate({ harnessExport: { status: "error", result: { isError: false, content: [KREODA_EMPTY] } } }),
  candidate({ harnessExport: { status: "requested", result: { isError: true, content: [KREODA_EMPTY] } } }),
  candidate({ engine: "forma", harnessExport: { status: "error", result: { isError: true, content: [KREODA_EMPTY] } } }),
  candidate({
    verification: { status: "unverified", reason: "FreeCAD oracle does not support this check.", metrics: null, checks: [] },
    harnessExport: { status: "error", result: { isError: true, content: ["ERR: exporter unavailable"] } },
  }),
];
for (const result of unsupportedOrMalformed) {
  const after = rescoreReport(report([result]));
  assert.equal(after.results[0].scores.geometry, "unmeasured");
  assert.equal(after.results[0].scores.fullRequirements, "unmeasured");
}

const measuredPass = candidate({
  status: "final", finalEmitted: true,
  verification: { status: "pass", metrics: { solidCount: 1 }, checks: [{ name: "geometry", kind: "geometry", status: "pass" }] },
  requirements: [{ name: "geometry", kind: "geometry", status: "pass" }, { name: "bbox", kind: "bbox", status: "pass" }],
  scores: { geometry: "pass", agentCompletion: "pass", fullRequirements: "pass" },
});
assert.deepEqual(rescoreReport(report([measuredPass])).results[0].scores,
  { geometry: "pass", agentCompletion: "pass", fullRequirements: "pass" }, "stored positive geometry metrics retain their pass");

const emptyAttempts = [1, 2, 3].map((attempt) => candidate({ attempt }));
const solidPass = candidate({
  taskId: "solid", status: "final", finalEmitted: true,
  verification: { status: "pass", metrics: { solidCount: 1 }, checks: [{ name: "geometry", kind: "geometry", status: "pass" }] },
  harnessExport: { status: "requested", result: { isError: false, content: [] } },
  requirements: [{ name: "geometry", kind: "geometry", status: "pass" }],
  scores: { geometry: "pass", agentCompletion: "pass", fullRequirements: "pass" },
});
const passKInput = report([...emptyAttempts, solidPass], ["empty", "solid", "unavailable"], 3);
assert.ok(passKInput.results.filter((result) => result.taskId === "empty").every((result) => result.scores.geometry === "unmeasured"));
const beforePassAt3Eligible = legacyEligibleAtK(passKInput.results, passKInput.config.taskIds, 3, "geometry");
assert.equal(beforePassAt3Eligible, 1, "legacy empty attempts were excluded while the recorded solid pass remained eligible");
const afterPassK = rescoreReport(passKInput);
const geometryPassAt3 = afterPassK.summary.kreoda.geometry.passAt3;
assert.deepEqual({ eligible: geometryPassAt3.eligible, passed: geometryPassAt3.passed }, { eligible: 2, passed: 1 });
assert.equal(geometryPassAt3.denominator, 2);
assert.equal(geometryPassAt3.totalTasks, 3);
assert.deepEqual(afterPassK.results.find((result) => result.taskId === "solid").scores, solidPass.scores, "other result remains unchanged");
assert.equal(afterPassK.summary.kreoda.geometry.passAt3.passRate, 0.5);

assert.throws(() => rescoreReport({ schema: "unknown", config: { taskIds: [] }, results: [] }), /paired-cad-report\/v1/);
const taskCatalog = [{ id: "A" }, { id: "B" }, { id: "C" }];
assert.deepEqual(selectTasks(taskCatalog, ["C", "A"]).map((task) => task.id), ["A", "C"], "selection follows catalog order");
assert.deepEqual(selectTasks(taskCatalog, []), taskCatalog, "empty selection keeps full suite");
assert.throws(() => selectTasks(taskCatalog, ["missing"]), { code: "ARGUMENTS", message: "unknown task id: missing" });
const emptyOnly = spawnSync(process.execPath, [fileURLToPath(new URL("./bench-compare-cad.mjs", import.meta.url)), "--only", ",, ,"], { encoding: "utf8" });
assert.equal(emptyOnly.status, 2);
assert.match(emptyOnly.stdout, /"event":"argument_error","code":"ARGUMENTS","message":"--only requires at least one task id"/);
process.stdout.write("PASS: exact engine empty-scene errors fail geometry/requirements; unavailable and unsupported outcomes stay unmeasured; measured positives and pass@k semantics preserved\n");
