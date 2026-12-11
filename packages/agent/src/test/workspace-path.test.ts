import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { resolveWorkspacePath } from "../api/workspace-path.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kreoda-workspace-path-"));
  const workDir = join(dir, "workspace");
  const outside = join(dir, "outside");
  mkdirSync(workDir);
  mkdirSync(outside);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, workDir, outside };
}

test("allows workspace root, relative/absolute paths, and new nested directories", (t) => {
  const { workDir } = fixture(t);
  const canonical = realpathSync.native(workDir);
  assert.equal(resolveWorkspacePath(workDir, "."), canonical);
  assert.equal(resolveWorkspacePath(workDir, join("new", "nested", "model.icad")), join(canonical, "new", "nested", "model.icad"));
  assert.equal(resolveWorkspacePath(workDir, join(workDir, "absolute", "render.png")), join(canonical, "absolute", "render.png"));
});

test("rejects lexical traversal outside the workspace", (t) => {
  const { workDir } = fixture(t);
  assert.throws(() => resolveWorkspacePath(workDir, join("..", "outside", "secret.txt")), { code: "PATH_OUTSIDE_WORKSPACE" });
});

test("allowOutside permits an absolute path outside the workspace", (t) => {
  const { workDir, outside } = fixture(t);
  assert.equal(resolveWorkspacePath(workDir, join(outside, "artifact.step"), true), resolve(outside, "artifact.step"));
});

test("rejects an escaping directory junction", { skip: process.platform !== "win32" }, (t) => {
  const { workDir, outside } = fixture(t);
  symlinkSync(outside, join(workDir, "escape"), "junction");
  assert.throws(() => resolveWorkspacePath(workDir, "escape\\artifact.step"), { code: "PATH_OUTSIDE_WORKSPACE" });
});

test("accepts an in-workspace junction and returns its resolved target", { skip: process.platform !== "win32" }, (t) => {
  const { workDir } = fixture(t);
  const target = join(workDir, "real");
  mkdirSync(target);
  symlinkSync(target, join(workDir, "alias"), "junction");
  assert.equal(resolveWorkspacePath(workDir, "alias\\new\\artifact.step"), join(realpathSync.native(target), "new", "artifact.step"));
});

test("rejects a dangling directory junction", { skip: process.platform !== "win32" }, (t) => {
  const { workDir, outside } = fixture(t);
  const target = join(outside, "removed");
  mkdirSync(target);
  symlinkSync(target, join(workDir, "dangling"), "junction");
  rmSync(target, { recursive: true, force: true });
  assert.throws(() => resolveWorkspacePath(workDir, "dangling\\artifact.step"), { code: "BAD_PATH" });
});

test("rejects NTFS streams, DOS devices, and Win32 device namespaces", { skip: process.platform !== "win32" }, (t) => {
  const { workDir } = fixture(t);
  for (const raw of ["artifact.step:secret", "NUL.txt", "CON", "COM1.csv", "LPT¹.bin", "CONOUT$"]) {
    assert.throws(() => resolveWorkspacePath(workDir, raw), { code: "BAD_PATH" }, raw);
  }
  assert.throws(() => resolveWorkspacePath(workDir, "\\\\.\\NUL"), { code: "BAD_PATH" });
  assert.throws(() => resolveWorkspacePath(workDir, "\\\\?\\C:\\workspace\\artifact.step"), { code: "BAD_PATH" });
  assert.throws(() => resolveWorkspacePath(workDir, "\\Device\\HarddiskVolume1\\artifact.step"), { code: "BAD_PATH" });
  assert.throws(() => resolveWorkspacePath(workDir, "\\GLOBAL??\\C:\\workspace\\artifact.step"), { code: "BAD_PATH" });
});
