import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { handleSquirrelLifecycle, type SquirrelSpawn } from "../electron/squirrel-lifecycle";

const executablePath = String.raw`C:\Users\matte\AppData\Local\Kreoda\app-0.1.2\Kreoda.exe`;
const updateExe = String.raw`C:\Users\matte\AppData\Local\Kreoda\Update.exe`;

function run(argv: string[], overrides: Partial<Parameters<typeof handleSquirrelLifecycle>[0]> = {}) {
  const child = new EventEmitter();
  const spawn = vi.fn(() => child) as unknown as SquirrelSpawn;
  const exit = vi.fn();
  const setAppUserModelId = vi.fn();
  const handled = handleSquirrelLifecycle({
    platform: "win32",
    isPackaged: true,
    argv,
    executablePath,
    setAppUserModelId,
    spawn,
    exit,
    ...overrides,
  });
  return { child, spawn, exit, setAppUserModelId, handled };
}

describe("Squirrel lifecycle", () => {
  it.each(["--squirrel-install", "--squirrel-updated"])("creates shortcut on %s and waits for Update.exe", (event) => {
    const result = run(["Kreoda.exe", event, "0.1.2"]);

    expect(result.handled).toBe(true);
    expect(result.setAppUserModelId).toHaveBeenCalledWith("com.squirrel.kreoda.Kreoda");
    expect(result.spawn).toHaveBeenCalledWith(updateExe, ["--createShortcut", "Kreoda.exe"], {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    expect(result.exit).not.toHaveBeenCalled();

    result.child.emit("close", 0);
    expect(result.exit).toHaveBeenCalledOnce();
    expect(result.exit).toHaveBeenCalledWith(0);
  });

  it("removes shortcut on uninstall", () => {
    const result = run(["Kreoda.exe", "--squirrel-uninstall", "0.1.2"]);

    expect(result.handled).toBe(true);
    expect(result.spawn).toHaveBeenCalledWith(updateExe, ["--removeShortcut", "Kreoda.exe"], expect.any(Object));
    result.child.emit("close", 0);
    expect(result.exit).toHaveBeenCalledWith(0);
  });

  it("exits obsolete immediately without launching Update.exe", () => {
    const result = run(["Kreoda.exe", "--squirrel-obsolete", "0.1.1"]);

    expect(result.handled).toBe(true);
    expect(result.spawn).not.toHaveBeenCalled();
    expect(result.exit).toHaveBeenCalledWith(0);
  });

  it("treats first-run as normal startup and ignores dev or non-Windows runs", () => {
    expect(run(["Kreoda.exe", "--squirrel-firstrun"]).handled).toBe(false);
    expect(run(["Kreoda.exe", "--squirrel-install"], { isPackaged: false }).handled).toBe(false);
    expect(run(["Kreoda.exe", "--squirrel-install"], { platform: "linux" }).handled).toBe(false);
  });

  it("handles missing Update.exe as a failed lifecycle event without normal-startup fallback", () => {
    const result = run(["Kreoda.exe", "--squirrel-install"]);

    result.child.emit("error", new Error("spawn Update.exe ENOENT"));
    expect(result.handled).toBe(true);
    expect(result.exit).toHaveBeenCalledOnce();
    expect(result.exit).toHaveBeenCalledWith(1);
    result.child.emit("close", null);
    expect(result.exit).toHaveBeenCalledOnce();
  });
});
