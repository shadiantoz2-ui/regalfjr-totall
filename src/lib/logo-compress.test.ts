import { describe, expect, it } from "vitest";
import {
  MOSQUE_LOGO_COMPRESSED_MAX_LENGTH,
  MOSQUE_LOGO_COMPRESSION_STEPS,
  MOSQUE_LOGO_TARGET_MAX_LENGTH,
  estimateDataUrlBytes,
  formatDataUrlSizeKb,
  shouldCompressLogoDataUrl,
} from "./logo-compress";

describe("logo-compress", () => {
  it("calculates decoded byte size accurately", () => {
    // "hello" -> aGVsbG8= (5 bytes)
    expect(estimateDataUrlBytes("data:image/webp;base64,aGVsbG8=")).toBe(5);
    expect(estimateDataUrlBytes("https://example.com/logo.png")).toBe(0);
    expect(estimateDataUrlBytes("")).toBe(0);
  });

  it("formats tiny and larger sizes clearly", () => {
    const small = `data:image/webp;base64,${"A".repeat(200)}`; // 150 bytes
    expect(formatDataUrlSizeKb(small)).toBe("أقل من 1 ك.ب");
    const tenKb = `data:image/webp;base64,${"A".repeat(13_656)}`; // ~10.0 KiB
    expect(formatDataUrlSizeKb(tenKb)).toBe("10 ك.ب");
  });

  it("flags only oversized base64 images for compression", () => {
    const tiny = `data:image/webp;base64,${"A".repeat(4_000)}`;
    const huge = `data:image/png;base64,${"A".repeat(MOSQUE_LOGO_COMPRESSED_MAX_LENGTH + 100)}`;
    expect(shouldCompressLogoDataUrl(tiny)).toBe(false);
    expect(shouldCompressLogoDataUrl(huge)).toBe(true);
    expect(shouldCompressLogoDataUrl("https://example.com/very-long")).toBe(false);
    expect(shouldCompressLogoDataUrl("")).toBe(false);
  });

  it("uses a descending compression ladder targeting tiny documents <= 24KB", () => {
    expect(MOSQUE_LOGO_TARGET_MAX_LENGTH).toBeLessThanOrEqual(MOSQUE_LOGO_COMPRESSED_MAX_LENGTH);
    expect(MOSQUE_LOGO_COMPRESSION_STEPS.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < MOSQUE_LOGO_COMPRESSION_STEPS.length; i++) {
      expect(MOSQUE_LOGO_COMPRESSION_STEPS[i]!.maxSide).toBeLessThan(
        MOSQUE_LOGO_COMPRESSION_STEPS[i - 1]!.maxSide,
      );
    }
  });
});
