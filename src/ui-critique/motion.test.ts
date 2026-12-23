import { describe, expect, it } from "vitest";
import { analyzeMotion } from "./motion.js";
import type { RgbaImage } from "./png.js";

function frame(shade: number): RgbaImage {
  return { width: 8, height: 8, data: Buffer.alloc(8 * 8 * 4, shade) };
}

describe("analyzeMotion", () => {
  it("measures the span in which pixels change and trims idle frames", () => {
    const shades = [0, 0, 0, 60, 120, 180, 180, 180, 180, 180, 180];
    const result = analyzeMotion(
      shades.map((shade, index) => ({ atMs: index * 50, image: frame(shade) })),
    );
    expect(result.changed).toBe(true);
    expect(result.durationMs).toBe(133);
    expect(result.frames.map((entry) => entry.atMs)).toEqual([0, 33, 83, 133]);
    expect(result.settled).toBe(true);
  });

  it("does not count the idle gap before a browser's first new frame", () => {
    const times = [0, 500, 516, 533, 550, 1900];
    const shades = [0, 60, 120, 180, 240, 240];
    const result = analyzeMotion(
      times.map((atMs, index) => ({ atMs, image: frame(shades[index] ?? 0) })),
    );
    expect(result.durationMs).toBeLessThanOrEqual(84);
    expect(result.durationMs).toBeGreaterThanOrEqual(50);
    expect(result.frames[0]?.atMs).toBe(0);
    expect(result.frames[1]?.atMs).toBeLessThanOrEqual(34);
  });

  it("detects a fade that is too gradual to show between neighbouring frames", () => {
    const fade = Array.from({ length: 60 }, (_, index) => ({
      atMs: index * 33,
      image: frame(Math.min(240, Math.max(0, index - 10) * 8)),
    }));
    const result = analyzeMotion(fade);
    expect(result.changed).toBe(true);
    expect(result.durationMs).toBeGreaterThan(850);
    expect(result.durationMs).toBeLessThan(1100);
    expect(result.settled).toBe(true);
    expect(analyzeMotion(fade.slice(0, 35)).settled).toBe(false);
  });

  it("reports an instant change as one step", () => {
    const result = analyzeMotion([
      { atMs: 0, image: frame(0) },
      { atMs: 50, image: frame(200) },
      { atMs: 100, image: frame(200) },
    ]);
    expect(result.changedFrames).toBe(1);
  });

  it("reports no change and still-running motion", () => {
    expect(analyzeMotion([0, 1, 2].map((i) => ({ atMs: i, image: frame(5) }))).changed).toBe(false);
    const running = analyzeMotion([0, 60, 120].map((s, i) => ({ atMs: i * 50, image: frame(s) })));
    expect(running.settled).toBe(false);
  });

  it("caps the frames it keeps and retains both ends", () => {
    const result = analyzeMotion(
      Array.from({ length: 60 }, (_, i) => ({ atMs: i * 10, image: frame((i * 40) % 250) })),
    );
    expect(result.frames.length).toBeLessThanOrEqual(12);
    expect(result.frames[0]?.atMs).toBe(0);
  });
});
