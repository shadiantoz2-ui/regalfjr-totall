import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyMediaError, MicAccessError, recordWav } from "@/lib/record-wav";

describe("recordWav & classifyMediaError", () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalAudioContext = window.AudioContext;
  const originalMediaRecorder = window.MediaRecorder;

  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: originalMediaDevices,
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: originalAudioContext,
    });
    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      value: originalMediaRecorder,
    });
  });

  it("classifies NotAllowedError accurately when permission state is already granted", () => {
    const err = classifyMediaError(new DOMException("Blocked by OS", "NotAllowedError"), "granted");
    expect(err).toBeInstanceOf(MicAccessError);
    expect(err.code).toBe("permission-denied");
    expect(err.message).toContain("إذن الميكروفون مسموح للموقع");
    expect(err.message).not.toContain("اسمح للموقع باستخدامه");
  });

  it("classifies hardware-busy and not-found errors distinctly", () => {
    const busy = classifyMediaError(new DOMException("In use", "NotReadableError"));
    expect(busy.code).toBe("hardware-busy");
    expect(busy.message).toContain("مشغول");

    const notFound = classifyMediaError(new DOMException("None", "NotFoundError"));
    expect(notFound.code).toBe("not-found");
    expect(notFound.message).toContain("لم يتم العثور على ميكروفون");
  });

  it("retries getUserMedia with { audio: true } when constraints throw OverconstrainedError", async () => {
    const mockTrack = { readyState: "live", stop: vi.fn() };
    const mockStream = { getAudioTracks: () => [mockTrack], getTracks: () => [mockTrack] };
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Constraint failed", "OverconstrainedError"))
      .mockResolvedValueOnce(mockStream);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeMediaRecorder {
      static isTypeSupported = () => false;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: BlobEvent) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(window, "AudioContext", { configurable: true, value: undefined });

    const rec = await recordWav();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: true });
    rec.cancel();
    expect(mockTrack.stop).toHaveBeenCalled();
  });

  it("succeeds recording with MediaRecorder even when AudioContext throws", async () => {
    const mockTrack = { readyState: "live", stop: vi.fn() };
    const mockStream = { getAudioTracks: () => [mockTrack], getTracks: () => [mockTrack] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(mockStream) },
    });

    class BrokenAudioContext {
      constructor() {
        throw new DOMException("Gesture expired", "NotAllowedError");
      }
    }
    class FakeMediaRecorder {
      static isTypeSupported = () => false;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: BlobEvent) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }

    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: BrokenAudioContext,
    });
    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      value: FakeMediaRecorder,
    });

    const rec = await recordWav();
    expect(rec.level()).toBe(0);
    rec.cancel();
    expect(mockTrack.stop).toHaveBeenCalled();
  });
});
