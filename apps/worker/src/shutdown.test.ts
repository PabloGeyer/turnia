import { describe, expect, it, vi } from "vitest";
import { crearShutdown } from "./shutdown.js";

function setup(close: () => Promise<void>, timeoutMs = 50) {
  const forceClose = vi.fn();
  const exit = vi.fn();
  const log = vi.fn();
  const shutdown = crearShutdown({ close, forceClose, exit, timeoutMs, log });
  return { shutdown, forceClose, exit };
}

describe("shutdown", () => {
  it("sale con 0 cuando el cierre termina", async () => {
    const { shutdown, forceClose, exit } = setup(async () => {});

    await shutdown("SIGTERM");

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(forceClose).not.toHaveBeenCalled();
  });

  it("fuerza el cierre y sale distinto de 0 si el cierre no termina a tiempo", async () => {
    const { shutdown, forceClose, exit } = setup(() => new Promise<void>(() => {}));

    await shutdown("SIGTERM");

    expect(forceClose).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
    expect(exit.mock.calls[0]?.[0]).not.toBe(0);
  });

  it("sale distinto de 0 si el cierre falla", async () => {
    const { shutdown, exit } = setup(async () => {
      throw new Error("boom");
    });

    await shutdown("SIGINT");

    expect(exit).toHaveBeenCalledOnce();
    expect(exit.mock.calls[0]?.[0]).not.toBe(0);
  });

  it("corre una sola vez con señales repetidas", async () => {
    const close = vi.fn(async () => {});
    const { shutdown, exit } = setup(close);

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });
});
