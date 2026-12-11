import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type WorkspacePathErrorCode = "PATH_OUTSIDE_WORKSPACE" | "BAD_PATH";

export class WorkspacePathError extends Error {
  constructor(readonly code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

/**
 * Check current filesystem state only; a local process can still swap links
 * after this returns. Actual I/O needs a rooted directory handle with no-follow
 * semantics, or validation of the opened handle at use time.
 */
export function resolveWorkspacePath(workDir: string, raw: string, allowOutside = false): string {
  if (typeof workDir !== "string" || typeof raw !== "string" || raw.includes("\0")) {
    throw new WorkspacePathError("BAD_PATH", "workspace path is invalid");
  }

  let base: string;
  let target: string;
  try {
    base = resolve(workDir);
    target = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
  } catch {
    throw new WorkspacePathError("BAD_PATH", "workspace path is invalid");
  }
  if (allowOutside) return target;

  if (process.platform === "win32") validateWindowsPath(raw);
  const canonicalRoot = realpathWithMissingTail(base);
  const canonicalTarget = realpathWithMissingTail(target);
  if (!isWithin(canonicalRoot, canonicalTarget)) {
    throw new WorkspacePathError("PATH_OUTSIDE_WORKSPACE", `path escapes the workspace: ${raw}`);
  }
  return canonicalTarget;
}

function realpathWithMissingTail(path: string): string {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new WorkspacePathError("BAD_PATH", `cannot resolve workspace path: ${path}`);
      }
      const parent = dirname(current);
      if (parent === current) throw new WorkspacePathError("BAD_PATH", `cannot resolve workspace path: ${path}`);
      tail.push(basename(current));
      current = parent;
      continue;
    }

    try {
      return resolve(realpathSync.native(current), ...tail.reverse());
    } catch {
      // Includes dangling links and reparse points whose target cannot resolve.
      throw new WorkspacePathError("BAD_PATH", `cannot resolve workspace path: ${path}`);
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateWindowsPath(raw: string): void {
  const path = raw.replace(/\//g, "\\");
  if (
    path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\") ||
    path.startsWith("\\??\\") || path.startsWith("\\Device\\") ||
    path.startsWith("\\GLOBAL??\\") || path.startsWith("\\DosDevices\\")
  ) {
    throw new WorkspacePathError("BAD_PATH", "Windows device namespace paths are not allowed");
  }
  if (/^[a-z]:(?![\\/])/i.test(path)) {
    throw new WorkspacePathError("BAD_PATH", "drive-relative paths are not allowed");
  }

  const parts = path.split(/\\+/).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    if (index === 0 && /^[a-z]:$/i.test(part)) continue;
    if (part.includes(":")) throw new WorkspacePathError("BAD_PATH", "NTFS alternate data streams are not allowed");
    if (part !== "." && part !== ".." && /[ .]$/.test(part)) {
      throw new WorkspacePathError("BAD_PATH", "Windows path aliases are not allowed");
    }
    const stem = part.replace(/[ .]+$/g, "").split(".", 1)[0]!.replace(/[ .]+$/g, "").toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/.test(stem)) {
      throw new WorkspacePathError("BAD_PATH", "Windows device names are not allowed");
    }
  }
}
