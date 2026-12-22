import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  contactSheet,
  decodePng,
  encodePng,
  fitImage,
  imageDifference,
  type RgbaImage,
} from "./png.js";

function solid(width: number, height: number, rgb: readonly [number, number, number]): RgbaImage {
  const data = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([...rgb, 255], index * 4);
  }
  return { width, height, data };
}

describe("PNG codec", () => {
  it("round-trips pixels", () => {
    const image = solid(5, 3, [10, 200, 30]);
    image.data.set([1, 2, 3, 255], 4 * 7);
    const decoded = decodePng(encodePng(image));
    expect(decoded.width).toBe(5);
    expect(decoded.height).toBe(3);
    expect(decoded.data.equals(image.data)).toBe(true);
  });

  it("rejects non-PNG, truncated and oversized input", () => {
    expect(() => decodePng(Buffer.from("not a png"))).toThrow(/UI_CRITIQUE_IMAGE_INVALID/);
    const png = encodePng(solid(4, 4, [0, 0, 0]));
    expect(() => decodePng(png.subarray(0, 40))).toThrow(/UI_CRITIQUE_IMAGE_INVALID/);
    const huge = Buffer.from(png);
    huge.writeUInt32BE(100_000, 16);
    huge.writeUInt32BE(100_000, 20);
    expect(() => decodePng(huge)).toThrow(/UI_CRITIQUE_IMAGE_INVALID/);
  });

  it("rejects pixel data that does not match the header", () => {
    const png = encodePng(solid(4, 4, [0, 0, 0]));
    const short = deflateSync(Buffer.alloc(3));
    const chunk = Buffer.alloc(short.length + 12);
    chunk.writeUInt32BE(short.length, 0);
    chunk.write("IDAT", 4, "latin1");
    short.copy(chunk, 8);
    const end = png.subarray(png.length - 12);
    expect(() => decodePng(Buffer.concat([png.subarray(0, 33), chunk, end]))).toThrow(
      /UI_CRITIQUE_IMAGE_INVALID/,
    );
  });
});

describe("image helpers", () => {
  it("fits the long edge and never enlarges", () => {
    const fitted = fitImage(solid(1000, 2000, [9, 9, 9]), 500);
    expect([fitted.width, fitted.height]).toEqual([250, 500]);
    expect([...fitted.data.subarray(0, 4)]).toEqual([9, 9, 9, 255]);
    expect(fitImage(solid(10, 20, [0, 0, 0]), 500).width).toBe(10);
  });

  it("measures changed pixels", () => {
    const before = solid(10, 10, [0, 0, 0]);
    const after = solid(10, 10, [0, 0, 0]);
    for (let index = 0; index < 50; index += 1) after.data.set([255, 255, 255, 255], index * 4);
    expect(imageDifference(before, before)).toBe(0);
    expect(imageDifference(before, after)).toBeCloseTo(0.5);
    expect(imageDifference(before, solid(9, 10, [0, 0, 0]))).toBe(1);
  });

  it("lays frames out in reading order", () => {
    const sheet = contactSheet([solid(4, 4, [255, 0, 0]), solid(4, 4, [0, 0, 255])], 2, 2);
    expect([sheet.width, sheet.height]).toEqual([10, 4]);
    expect([...sheet.data.subarray(0, 3)]).toEqual([255, 0, 0]);
    expect([...sheet.data.subarray(6 * 4, 6 * 4 + 3)]).toEqual([0, 0, 255]);
  });
});
