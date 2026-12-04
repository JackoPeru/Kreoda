#!/usr/bin/env node
// Kreoda headless CLI entry. No Electron, no display server, no GPU.
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
try {
  await import(pathToFileURL(join(here, "..", "dist", "cli.js")).href);
} catch (error) {
  if (error && error.code === "ERR_MODULE_NOT_FOUND") {
    console.error("Kreoda headless is not built. Run: node ../../node_modules/typescript/bin/tsc -p tsconfig.json");
    process.exit(70);
  }
  throw error;
}
