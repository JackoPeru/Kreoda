import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, MessageBoxOptions } from "electron";
import { createSessionConsentHandler } from "../electron/session-consent";

describe("Quest pairing consent", () => {
  afterEach(() => vi.useRealTimers());

  it("aborts timed out native prompt, denies late approval, and waits for its close", async () => {
    vi.useFakeTimers();
    const window = { isDestroyed: () => false } as BrowserWindow;
    let options: MessageBoxOptions | undefined;
    let resolveDialog!: (value: { response: number }) => void;
    const showMessageBox = vi.fn((_window: BrowserWindow, value: MessageBoxOptions) => {
      options = value;
      return new Promise<{ response: number }>(resolve => { resolveDialog = resolve; });
    });
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);
    let decision: boolean | undefined;
    const pending = authorizePair("Qu\u0000est 3").then(value => { decision = value; });

    expect(showMessageBox).toHaveBeenCalledOnce();
    expect(options).toMatchObject({
      title: "Kreoda device pairing",
      message: 'Allow "Quest 3" to connect to this PC?',
      buttons: ["Deny", "Allow"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(options?.signal?.aborted).toBe(true);
    expect(decision).toBeUndefined();

    resolveDialog({ response: 1 });
    await pending;
    expect(decision).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a canceled native prompt and denies a late approval", async () => {
    const window = { isDestroyed: () => false } as BrowserWindow;
    let options: MessageBoxOptions | undefined;
    let resolveDialog!: (value: { response: number }) => void;
    const showMessageBox = vi.fn((_window: BrowserWindow, value: MessageBoxOptions) => {
      options = value;
      return new Promise<{ response: number }>(resolve => { resolveDialog = resolve; });
    });
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);
    const request = new AbortController();
    const pending = authorizePair("Quest", request.signal);

    request.abort();
    resolveDialog({ response: 1 });
    const approved = await pending;

    expect(options?.signal?.aborted).toBe(true);
    expect(approved).toBe(false);
  });

  it("does not open a native prompt for an already canceled request", async () => {
    const window = { isDestroyed: () => false } as BrowserWindow;
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);
    const request = new AbortController();
    request.abort();

    await expect(authorizePair("Quest", request.signal)).resolves.toBe(false);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it.each([[1, true], [0, false]])("returns fast response %i and clears timeout", async (response, expected) => {
    vi.useFakeTimers();
    const window = { isDestroyed: () => false } as BrowserWindow;
    const showMessageBox = vi.fn(async () => ({ response }));
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);

    await expect(authorizePair("Quest")).resolves.toBe(expected);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("maps timeout AbortError to denial after native dialog closes", async () => {
    vi.useFakeTimers();
    const window = { isDestroyed: () => false } as BrowserWindow;
    const showMessageBox = vi.fn((_window: BrowserWindow, options: MessageBoxOptions) =>
      new Promise<{ response: number }>((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("dialog aborted"), { name: "AbortError" }));
        }, { once: true });
      }));
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);
    const pending = authorizePair("Quest");

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves synchronous native errors and clears timeout", async () => {
    vi.useFakeTimers();
    const window = { isDestroyed: () => false } as BrowserWindow;
    const error = new Error("native dialog failed");
    const showMessageBox = vi.fn(() => { throw error; });
    const authorizePair = createSessionConsentHandler(() => window, showMessageBox);

    await expect(authorizePair("Quest")).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([null, { isDestroyed: () => true }])("denies when app window is unavailable or destroyed", async mainWindow => {
    const showMessageBox = vi.fn();
    const authorizePair = createSessionConsentHandler(() => mainWindow as BrowserWindow | null, showMessageBox);

    await expect(authorizePair("Quest")).resolves.toBe(false);
    expect(showMessageBox).not.toHaveBeenCalled();
  });
});
