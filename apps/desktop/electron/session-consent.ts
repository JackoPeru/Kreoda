import type { BrowserWindow, MessageBoxOptions } from "electron";

type ShowMessageBox = (window: BrowserWindow, options: MessageBoxOptions) => Promise<{ response: number }>;

export function createSessionConsentHandler(
  getMainWindow: () => BrowserWindow | null,
  showMessageBox: ShowMessageBox,
): (name: string, requestSignal?: AbortSignal) => Promise<boolean> {
  return async (name, requestSignal) => {
    if (requestSignal?.aborted) return false;
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const safeName = name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64);
    const controller = new AbortController();
    const signal = requestSignal ? AbortSignal.any([requestSignal, controller.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const result = await showMessageBox(mainWindow, {
        type: "question", title: "Kreoda device pairing",
        message: `Allow "${safeName}" to connect to this PC?`,
        detail: "The device is on your local network. Approve only if you started pairing it now.",
        buttons: ["Deny", "Allow"], defaultId: 0, cancelId: 0, noLink: true,
        signal,
      });
      return !signal.aborted && result.response === 1;
    } catch (error) {
      if (signal.aborted && error && typeof error === "object" && "name" in error && error.name === "AbortError") return false;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
}
