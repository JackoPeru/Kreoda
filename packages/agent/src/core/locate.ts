import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Locates the authoritative native core. KREODA_CORE wins when set. */
export function findCoreBinary(start = process.cwd()): string {
  const env = process.env["KREODA_CORE"];
  if (env) {
    const p = resolve(env);
    if (existsSync(p) && statSync(p).isFile()) return p;
    throw new Error(`KREODA_CORE does not point to a file: ${p}`);
  }
  const names =
    process.platform === "win32"
      ? ["kreoda-core.exe"]
      : ["kreoda-core"];
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const name of names) {
    const bundled = join(packageRoot, "native", name);
    if (existsSync(bundled) && statSync(bundled).isFile()) return bundled;
  }
  const roots = [resolve(start), resolve(process.cwd())];
  try {
    roots.push(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
  } catch {
    /* import.meta unavailable in some bundlers */
  }
  for (const root of roots) {
    const found = searchUp(root, names);
    if (found) return found;
  }
  throw new Error(
    "kreoda-core not found. Set KREODA_CORE to the native sidecar, or build it: " +
      "cmake -S native/kreoda-core -B native/kreoda-core/build -DCMAKE_BUILD_TYPE=Release && " +
      "cmake --build native/kreoda-core/build --config Release",
  );
}

function searchUp(start: string, names: string[]): string | null {
  let dir = start;
  for (let depth = 0; depth < 8; depth++) {
    for (const name of names) {
      const candidates = [
        join(dir, "native", "kreoda-core", "build", "Release", name),
        join(dir, "native", "kreoda-core", "build", name),
        join(dir, "build", "Release", name),
        join(dir, "build", name),
        join(dir, name),
      ];
      for (const c of candidates) if (existsSync(c)) return c;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function repoRootOf(coreBinary: string): string {
  const marker = `${process.platform === "win32" ? "\\" : "/"}native${process.platform === "win32" ? "\\" : "/"}kreoda-core`;
  const i = coreBinary.indexOf(marker);
  if (i >= 0) return coreBinary.slice(0, i);
  return dirname(coreBinary);
}
