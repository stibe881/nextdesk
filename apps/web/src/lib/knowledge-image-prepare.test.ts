import { describe, expect, it } from "vitest";
import { sniffImageType } from "./knowledge-image-prepare";

describe("sniffImageType", () => {
  it("reads the type from the content, not the name", () => {
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(
      sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
    ).toBe("image/png");
    expect(
      sniffImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")),
    ).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("GIF89a"))).toBe(
      "image/gif",
    );
    expect(sniffImageType(new Uint8Array([0x42, 0x4d, 0, 0]))).toBeNull();
  });
});
