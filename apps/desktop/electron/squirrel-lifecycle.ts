import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";

export type SquirrelSpawn = typeof nodeSpawn;

type SquirrelLifecycleOptions = {
  platform: string;
  isPackaged: boolean;
  argv: readonly string[];
  executablePath: string;
  setAppUserModelId?: (id: string) => void;
  spawn?: SquirrelSpawn;
  exit?: (code: number) => void;
};

const appUserModelId = "com.squirrel.kreoda.Kreoda";
const events = ["--squirrel-install", "--squirrel-updated", "--squirrel-uninstall", "--squirrel-obsolete"] as const;

export function handleSquirrelLifecycle(options: SquirrelLifecycleOptions): boolean {
  if (options.platform !== "win32" || !options.isPackaged) return false;
  options.setAppUserModelId?.(appUserModelId);

  const event = events.find((candidate) => options.argv.includes(candidate));
  if (!event) return false;

  const exit = options.exit ?? ((code: number) => process.exit(code));
  if (event === "--squirrel-obsolete") {
    exit(0);
    return true;
  }

  const updateExe = path.win32.resolve(
    path.win32.dirname(path.win32.dirname(options.executablePath)),
    "Update.exe",
  );
  const args = [event === "--squirrel-uninstall" ? "--removeShortcut" : "--createShortcut", path.win32.basename(options.executablePath)];
  const spawn = options.spawn ?? nodeSpawn;
  let exited = false;
  const finish = (code: number): void => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  try {
    const child: ChildProcess = spawn(updateExe, args, {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", () => finish(1));
    child.once("close", (code) => finish(code ?? 1));
  } catch {
    finish(1);
  }
  return true;
}
