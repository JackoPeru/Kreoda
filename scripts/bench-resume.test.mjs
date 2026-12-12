import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireRunLock, candidateAudit, configFingerprint, makeCandidateSlots, nextExecutionTry, readJson,
  markInterrupted, requestProviderJson, retryAfterMetadata, slotDisposition, slotKey, terminalResults,
  validateCheckpoint, writeJsonAtomic,
} from "./bench-resume.mjs";

const retrySeconds = retryAfterMetadata("2", 1000);
assert.deepEqual(retrySeconds, { value: "2", delayMs: 2000, retryAt: new Date(3000).toISOString() });
const retryDate = retryAfterMetadata(new Date(5000).toUTCString(), 1000);
assert.equal(retryDate.delayMs, 4000);

let requests = 0;
const server = createServer((_request, response) => {
  requests++;
  if (requests === 1) {
    response.writeHead(429, { "retry-after": "2", "content-type": "application/json" });
    response.end('{"error":"limited"}');
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"choices":[{"message":{"content":"healthy"}}]}');
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const provider = { baseUrl: `http://127.0.0.1:${server.address().port}`, model: "fake", apiKey: undefined };
  await assert.rejects(requestProviderJson(provider, { model: "fake" }, 1000), (error) => {
    assert.equal(error.code, "PROVIDER_RATE_LIMIT");
    assert.equal(error.retryAfter.value, "2");
    assert.equal(error.retryAfter.delayMs, 2000);
    return true;
  });
  assert.equal(requests, 1, "429 must not cause an automatic retry");
  const healthy = await requestProviderJson(provider, { model: "fake" }, 1000);
  assert.equal(healthy.choices[0].message.content, "healthy");
  assert.equal(requests, 2, "healthy response follows explicit second call");
} finally {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

const slots = makeCandidateSlots([{ id: "A" }, { id: "B" }], 1);
const [doneSlot, blockedSlot, interruptedSlot, failedSlot] = slots;
const events = [
  { type: "candidate_started", key: slotKey(doneSlot), ordinal: doneSlot.ordinal, executionTry: 1 },
  { type: "candidate_finished", key: slotKey(doneSlot), ordinal: doneSlot.ordinal, outcome: "completed", result: { taskId: doneSlot.taskId, attempt: doneSlot.attempt, engine: doneSlot.engine, scores: { geometry: "pass" } } },
  { type: "candidate_started", key: slotKey(blockedSlot), ordinal: blockedSlot.ordinal, executionTry: 1 },
  { type: "candidate_finished", key: slotKey(blockedSlot), ordinal: blockedSlot.ordinal, outcome: "provider_blocked", result: { taskId: blockedSlot.taskId, attempt: blockedSlot.attempt, engine: blockedSlot.engine, agent: { status: "provider_rate_limit" }, scores: { geometry: "unmeasured" } } },
  { type: "candidate_started", key: slotKey(interruptedSlot), ordinal: interruptedSlot.ordinal, executionTry: 1 },
  { type: "candidate_started", key: slotKey(failedSlot), ordinal: failedSlot.ordinal, executionTry: 1 },
  { type: "candidate_finished", key: slotKey(failedSlot), ordinal: failedSlot.ordinal, outcome: "error", result: { taskId: failedSlot.taskId, attempt: failedSlot.attempt, engine: failedSlot.engine, error: { code: "MCP_ERROR" } } },
];
assert.equal(slotDisposition(events, doneSlot), "complete");
assert.equal(slotDisposition(events, blockedSlot), "provider_blocked");
assert.equal(slotDisposition(events, interruptedSlot), "interrupted");
assert.equal(slotDisposition(events, failedSlot), "complete", "failed candidate is audited but not retried");
assert.equal(nextExecutionTry(events, blockedSlot), 2);
assert.equal(nextExecutionTry(events, interruptedSlot), 2);
assert.equal(markInterrupted(events).filter((event) => event.key === slotKey(interruptedSlot)).length, 1);
assert.deepEqual(terminalResults(events, slots).map((result) => result.taskId), [doneSlot.taskId, failedSlot.taskId], "blocked try stays out of aggregate scores while actual failures remain recorded");
assert.equal(candidateAudit(events).find((event) => event.outcome === "provider_blocked").candidateStatus, "provider_rate_limit", "blocked try remains auditable");
events.push({ type: "candidate_started", key: slotKey(blockedSlot), ordinal: blockedSlot.ordinal, executionTry: 2 });
events.push({ type: "candidate_finished", key: slotKey(blockedSlot), ordinal: blockedSlot.ordinal, outcome: "completed", result: { taskId: blockedSlot.taskId, attempt: blockedSlot.attempt, engine: blockedSlot.engine, executionTry: 2, scores: { geometry: "pass" } } });
events.push({ type: "candidate_interrupted", key: slotKey(interruptedSlot), ordinal: interruptedSlot.ordinal, executionTry: 1 });
events.push({ type: "candidate_started", key: slotKey(interruptedSlot), ordinal: interruptedSlot.ordinal, executionTry: 2 });
events.push({ type: "candidate_finished", key: slotKey(interruptedSlot), ordinal: interruptedSlot.ordinal, outcome: "completed", result: { taskId: interruptedSlot.taskId, attempt: interruptedSlot.attempt, engine: interruptedSlot.engine, executionTry: 2, scores: { geometry: "pass" } } });
assert.equal(slotDisposition(events, blockedSlot), "complete");
assert.equal(nextExecutionTry(events, blockedSlot), 3);
assert.equal(terminalResults(events, slots).filter((result) => result.taskId === blockedSlot.taskId && result.engine === blockedSlot.engine).length, 1, "resumed success appears once");
assert.equal(terminalResults(events, slots).filter((result) => result.taskId === interruptedSlot.taskId && result.engine === interruptedSlot.engine).length, 1, "interrupted retry appears once");

const testDir = await mkdtemp(join(fileURLToPath(new URL(".", import.meta.url)), "test-run-"));
try {
  const release = await acquireRunLock(testDir);
  try {
    await assert.rejects(acquireRunLock(testDir), { code: "RUN_LOCKED" });
  } finally {
    await release();
  }
  const reacquired = await acquireRunLock(testDir);
  await reacquired();
  const config = { model: "fake", taskIds: ["A"], attempts: 1, binaries: { runner: "sha256" } };
  const fingerprint = configFingerprint(config);
  const checkpoint = { schema: "paired-cad-resume/v1", runId: "test", configFingerprint: fingerprint, status: "rate_limited", events };
  const path = join(testDir, "resume.json");
  await writeJsonAtomic(path, checkpoint);
  await writeJsonAtomic(path, { ...checkpoint, status: "running" });
  validateCheckpoint(await readJson(path), "test", fingerprint);
  assert.throws(() => validateCheckpoint(checkpoint, "test", "different"), { code: "RESUME_MISMATCH" });
} finally {
  await unlink(join(testDir, "resume.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  await rmdir(testDir);
}

process.stdout.write("PASS: fake local provider 429→200; Retry-After; no auto-retry; candidate resume/audit; atomic checkpoint identity\n");
