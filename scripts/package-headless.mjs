#!/usr/bin/env node
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const executable = process.platform === "win32" ? "kreoda-core.exe" : "kreoda-core";

async function assemble(agent, core, destination) {
  if (basename(core).toLowerCase() !== executable || !(await stat(core)).isFile()) {
    throw new Error(`expected the compiled ${executable}`);
  }
  for (const file of ["bin/kreoda.mjs", "dist/cli.js"]) {
    if (!(await stat(join(agent, file))).isFile()) throw new Error(`missing ${file} in the agent build`);
  }

  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  // Reserve the requested name so an existing destination is never replaced.
  await mkdir(destination);
  const marker = await lstat(destination);
  let staging;
  try {
    staging = await mkdtemp(join(parent, ".kreoda-headless-"));
    await mkdir(join(staging, "bin"));
    await mkdir(join(staging, "native"));
    await mkdir(join(staging, "grammar"));
    await copyFile(join(agent, "bin", "kreoda.mjs"), join(staging, "bin", "kreoda.mjs"));
    const dist = join(agent, "dist");
    const tests = `test${sep}`;
    await cp(dist, join(staging, "dist"), {
      recursive: true,
      filter: (source) => {
        const path = relative(dist, source);
        return path !== "test" && !path.startsWith(tests) && !path.endsWith(".map");
      },
    });
    await chmod(join(staging, "bin", "kreoda.mjs"), 0o755);
    await copyFile(core, join(staging, "native", executable));
    if (process.platform === "win32") {
      for (const file of await readdir(dirname(core), { withFileTypes: true })) {
        if (file.isFile() && extname(file.name).toLowerCase() === ".dll") {
          await copyFile(join(dirname(core), file.name), join(staging, "native", file.name));
        }
      }
    } else {
      await chmod(join(staging, "native", executable), 0o755);
    }

    await writeFile(join(staging, "package.json"), '{"type":"module","private":true}\n', "utf8");
    await copyFile(join(root, "docs", "headless-install.md"), join(staging, "INSTALL.md"));
    await copyFile(join(root, "THIRD-PARTY-NOTICES.md"), join(staging, "THIRD-PARTY-NOTICES.md"));
    for (const name of ["kml.ebnf", "kml.gbnf"]) {
      await copyFile(join(root, "docs", "grammar", name), join(staging, "grammar", name));
    }
    // Both paths are siblings on the same filesystem. Only our empty
    // reservation is removed, with no recursive operation on the destination.
    const current = await lstat(destination);
    if (!current.isDirectory() || current.ino !== marker.ino || current.dev !== marker.dev) {
      throw new Error("bundle destination changed during packaging");
    }
    await rmdir(destination);
    await rename(staging, destination);
    staging = undefined;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv.length !== 5) {
  process.stderr.write("Usage: node scripts/package-headless.mjs <built-agent-dir> <native-core> <new-output-dir>\n");
  process.exitCode = 2;
} else {
  try {
    await assemble(...process.argv.slice(2).map((path) => resolve(path)));
    process.stdout.write("Kreoda headless bundle ready\n");
  } catch (error) {
    process.stderr.write(`Kreoda headless bundle failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
