import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";

export function retryAfterMetadata(raw, now = Date.now()) {
  const value = String(raw ?? "").trim().slice(0, 128);
  let delayMs = null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (Number.isSafeInteger(seconds) && Number.isFinite(now + seconds * 1000) && Math.abs(now + seconds * 1000) <= 8.64e15) delayMs = seconds * 1000;
  }
  else {
    const date = Date.parse(value);
    if (Number.isFinite(date)) delayMs = Math.max(0, date - now);
  }
  const retryAt = delayMs === null || Math.abs(now + delayMs) > 8.64e15 ? null : new Date(now + delayMs).toISOString();
  return { value: value || null, delayMs: retryAt === null ? null : delayMs, retryAt };
}

export async function requestProviderJson(provider, payload, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}) },
      body: JSON.stringify(payload), signal: controller.signal,
    });
    if (!response.ok) {
      const raw = response.headers.get("retry-after");
      throw Object.assign(new Error(`provider returned HTTP ${response.status}`), {
        code: response.status === 429 ? "PROVIDER_RATE_LIMIT" : "PROVIDER_HTTP",
        ...(raw === null ? {} : { retryAfter: retryAfterMetadata(raw) }),
      });
    }
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw Object.assign(new Error(`provider turn timed out after ${timeoutMs} ms`), { code: "TIMEOUT" });
    if (error?.code) throw error;
    throw Object.assign(new Error("provider request failed"), { code: "PROVIDER_REQUEST" });
  } finally { clearTimeout(timer); }
}

export function configFingerprint(config) {
  const { runId, resumeFingerprint, ...stable } = config;
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

export async function acquireRunLock(runRoot) {
  if (process.platform !== "win32" && process.platform !== "linux") {
    throw Object.assign(new Error("benchmark run locks are supported on Windows and Linux"), { code: "RUN_LOCK_PLATFORM" });
  }
  if (process.platform === "linux" && Number(process.versions.node.split(".")[0]) < 22) {
    throw Object.assign(new Error("Linux benchmark run locks require Node.js 22 or newer"), { code: "RUN_LOCK_NODE_VERSION" });
  }
  const identity = resolve(runRoot);
  const stableIdentity = process.platform === "win32" ? identity.toLowerCase() : identity;
  const name = `kreoda-paired-${createHash("sha256").update(stableIdentity).digest("hex")}`;
  const address = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : `\0${name}`;
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolveListen, rejectListen) => {
    const onListening = () => {
      server.removeListener("error", onError);
      resolveListen();
    };
    const onError = (error) => {
      server.removeListener("listening", onListening);
      rejectListen(error.code === "EADDRINUSE"
        ? Object.assign(new Error("benchmark run is already active in another process"), { code: "RUN_LOCKED" })
        : error);
    };
    server.once("listening", onListening);
    server.once("error", onError);
    server.listen(address);
  });
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await new Promise((resolveClose) => server.close(resolveClose));
  };
}

export function makeCandidateSlots(tasks, attempts) {
  const slots = [];
  for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const order = attempt % 2 ? ["kreoda", "forma"] : ["forma", "kreoda"];
      for (let engineIndex = 0; engineIndex < order.length; engineIndex++) {
        slots.push({ ordinal: slots.length + 1, taskIndex, taskId: tasks[taskIndex].id, attempt, engineIndex, engine: order[engineIndex] });
      }
    }
  }
  return slots;
}

export function slotKey(slot) { return `${slot.taskId}\0${slot.attempt}\0${slot.engine}`; }

function latestCandidateEvents(events) {
  const latest = new Map();
  for (const event of events) if (event.key) latest.set(event.key, event);
  return latest;
}

export function slotDisposition(events, slot) {
  const last = latestCandidateEvents(events).get(slotKey(slot));
  if (!last) return "pending";
  if (last.type === "candidate_finished" && last.outcome !== "provider_blocked") return "complete";
  if (last.type === "candidate_finished") return "provider_blocked";
  return "interrupted";
}

export function nextExecutionTry(events, slot) {
  const key = slotKey(slot);
  return 1 + events.filter((event) => event.type === "candidate_started" && event.key === key).length;
}

export function markInterrupted(events) {
  const latest = latestCandidateEvents(events);
  const active = [...latest.values()].filter((event) => event.type === "candidate_started");
  return active.map((event) => ({ type: "candidate_interrupted", key: event.key, ordinal: event.ordinal,
    taskIndex: event.taskIndex, taskId: event.taskId, attempt: event.attempt, engineIndex: event.engineIndex,
    engine: event.engine, executionTry: event.executionTry, artifactDirectory: event.artifactDirectory,
    interruptedAt: new Date().toISOString() }));
}

export function terminalResults(events, slots) {
  const latest = latestCandidateEvents(events);
  return slots.flatMap((slot) => {
    const event = latest.get(slotKey(slot));
    return event?.type === "candidate_finished" && event.outcome !== "provider_blocked" && event.result ? [event.result] : [];
  });
}

export function candidateAudit(events) {
  return events.map(({ result, ...event }) => ({ ...event,
    candidateStatus: result?.agent?.status ?? null,
    error: result?.agent?.error ?? result?.error ?? null,
    scores: result?.scores ?? null,
  }));
}

export async function writeJsonAtomic(path, value) {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  const file = await open(temp, "wx");
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await file.sync();
    await file.close();
    await rename(temp, path);
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }

export function validateCheckpoint(checkpoint, runId, fingerprint) {
  if (checkpoint?.schema !== "paired-cad-resume/v1" || checkpoint.runId !== runId || checkpoint.configFingerprint !== fingerprint) {
    throw Object.assign(new Error("resume checkpoint does not match model, suite, knobs, scripts, or binary identities"), { code: "RESUME_MISMATCH" });
  }
}
