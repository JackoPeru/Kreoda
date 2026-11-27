import type { BrowserWindow, MessageBoxOptions } from "electron";

type ShowMessageBox = (window: BrowserWindow, options: MessageBoxOptions) => Promise<{ response: number }>;

export function createSessionConsentHandler(
  getMainWindow: () => BrowserWindow | null,
  showMessageBox: ShowMessageBox,
): (name: string) => Promise<boolean> {
  return async (name) => {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const safeName = name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64);
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);
    try {
      const result = await showMessageBox(mainWindow, {
        type: "question", title: "Kreoda device pairing",
        message: `Allow "${safeName}" to connect to this PC?`,
        detail: "The device is on your local network. Approve only if you started pairing it now.",
        buttons: ["Deny", "Allow"], defaultId: 0, cancelId: 0, noLink: true,
        signal: controller.signal,
      });
      return !timedOut && result.response === 1;
    } catch (error) {
      if (timedOut && error && typeof error === "object" && "name" in error && error.name === "AbortError") return false;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
}
