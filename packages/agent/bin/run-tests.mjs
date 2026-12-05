import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const testDir = fileURLToPath(new URL("../dist/test/", import.meta.url));

function findTests(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? findTests(path)
      : entry.isFile() && entry.name.endsWith(".test.js")
        ? [path]
        : [];
  });
}

const tests = findTests(testDir).sort();
if (tests.length === 0) {
  console.error(`No compiled tests found under ${testDir}`);
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...tests], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
