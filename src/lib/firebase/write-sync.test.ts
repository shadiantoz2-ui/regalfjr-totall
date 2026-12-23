// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { commitLocalFirstWrite } from "./write-sync";

describe("commitLocalFirstWrite", () => {
  it("resolves synchronously when the server ack arrives within the grace window", async () => {
    const onDeferredSuccess = vi.fn();
    const onDeferredError = vi.fn();

    const outcome = await commitLocalFirstWrite(async () => "ok", {
      graceMs: 100,
      onDeferredSuccess,
      onDeferredError,
    });

    expect(outcome).toEqual({ settled: true, value: "ok" });
    await new Promise((r) => setTimeout(r, 20));
    expect(onDeferredSuccess).not.toHaveBeenCalled();
    expect(onDeferredError).not.toHaveBeenCalled();
  });

  it("throws synchronously when the write fails within the grace window", async () => {
    const onDeferredError = vi.fn();
    await expect(
      commitLocalFirstWrite(
        async () => {
          throw new Error("permission-denied");
        },
        {
          graceMs: 100,
          onDeferredError,
        },
      ),
    ).rejects.toThrow("permission-denied");

    expect(onDeferredError).not.toHaveBeenCalled();
  });

  it("returns settled: false on slow writes and triggers onDeferredSuccess when finished", async () => {
    const onDeferredSuccess = vi.fn();
    const onDeferredError = vi.fn();

    const outcome = await commitLocalFirstWrite(
      () => new Promise<string>((resolve) => setTimeout(() => resolve("synced"), 60)),
      {
        graceMs: 15,
        onDeferredSuccess,
        onDeferredError,
      },
    );

    expect(outcome).toEqual({ settled: false });
    expect(onDeferredSuccess).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 80));
    expect(onDeferredSuccess).toHaveBeenCalledWith("synced");
    expect(onDeferredError).not.toHaveBeenCalled();
  });

  it("triggers onDeferredError cleanly when a slow write fails in the background", async () => {
    const onDeferredError = vi.fn();

    const outcome = await commitLocalFirstWrite(
      () =>
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error("late-failure")), 60)),
      {
        graceMs: 15,
        onDeferredError,
      },
    );

    expect(outcome).toEqual({ settled: false });
    await new Promise((r) => setTimeout(r, 80));
    expect(onDeferredError).toHaveBeenCalledTimes(1);
    expect((onDeferredError.mock.calls[0]?.[0] as Error).message).toBe("late-failure");
  });
});
