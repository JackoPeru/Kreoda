import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsDialog } from "../src/components/SettingsDialog";
import { setLocale } from "../src/i18n";

let previousKreoda: PropertyDescriptor | undefined;

beforeEach(() => {
  previousKreoda = Object.getOwnPropertyDescriptor(window, "kreoda");
});

afterEach(() => {
  cleanup();
  setLocale("en");
  if (previousKreoda) Object.defineProperty(window, "kreoda", previousKreoda);
  else Reflect.deleteProperty(window, "kreoda");
});

describe("Settings update control", () => {
  it("disables during the request and shows its localized result", async () => {
    let resolveRequest!: (result: { status: "current" }) => void;
    const requestUpdate = vi.fn(
      () => new Promise<{ status: "current" }>((resolve) => {
        resolveRequest = resolve;
      }),
    );
    Object.defineProperty(window, "kreoda", {
      configurable: true,
      value: { requestUpdate },
    });
    render(<SettingsDialog onClose={() => {}} />);

    const button = screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(requestUpdate).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Checking for updates…");

    await act(async () => resolveRequest({ status: "current" }));
    expect(button.disabled).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("Kreoda is up to date.");

    act(() => setLocale("it"));
    expect(screen.getByRole("button", { name: "Controlla aggiornamenti" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Kreoda è aggiornata.");
  });
});
