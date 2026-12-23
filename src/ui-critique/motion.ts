import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandRunner, runCommand } from "./driver.js";
import { decodePng, imageDifference, type RgbaImage } from "./png.js";

export interface TimedFrame {
  readonly atMs: number;
  readonly image: RgbaImage;
}

export interface MotionAnalysis {
  readonly changed: boolean;
  /** Time from just before the first changed frame to the last changed frame. */
  readonly durationMs: number;
  readonly changedFrames: number;
  /** False when pixels were still changing at the end of the recording. */
  readonly settled: boolean;
  /** Frames across the change, with times relative to the last still frame before it. */
  readonly frames: readonly TimedFrame[];
}

const CHANGE_THRESHOLD = 0.0005;
const MAX_FRAMES = 12;
/** Stillness this long at the end means the motion finished. */
const SETTLED_MS = 150;
const VIDEO_FPS = 30;
const MAX_FRAME_GAP_MS = 1000 / VIDEO_FPS;

export function analyzeMotion(input: readonly TimedFrame[]): MotionAnalysis {
  const steps: number[] = [];
  // Compare with the last frame that differed, so the small steps of a slow fade add up.
  let reference = input[0];
  for (const [index, frame] of input.entries()) {
    if (reference === undefined) break;
    if (imageDifference(reference.image, frame.image) <= CHANGE_THRESHOLD) continue;
    steps.push(index);
    reference = frame;
  }
  const first = steps[0];
  const last = steps.at(-1);
  if (first === undefined || last === undefined) {
    return { changed: false, durationMs: 0, changedFrames: 0, settled: true, frames: [] };
  }
  const span = input.slice(first - 1, last + 1);
  // Browsers send no frames while idle, so the still frame before the change can be old.
  const start = Math.max(span[0]?.atMs ?? 0, (span[1]?.atMs ?? 0) - MAX_FRAME_GAP_MS);
  const count = Math.min(MAX_FRAMES, span.length);
  const frames = Array.from({ length: count }, (_, index) => {
    const position = count === 1 ? 0 : Math.round((index * (span.length - 1)) / (count - 1));
    const chosen = span[position];
    if (chosen === undefined) throw new Error("Motion frame selection invariant failed");
    return { atMs: Math.max(0, Math.round(chosen.atMs - start)), image: chosen.image };
  });
  return {
    changed: true,
    durationMs: Math.round((span.at(-1)?.atMs ?? start) - start),
    changedFrames: steps.length,
    settled: (input.at(-1)?.atMs ?? 0) - (input[last]?.atMs ?? 0) >= SETTLED_MS,
    frames,
  };
}

/** Splits a device recording into evenly spaced frames. */
export async function framesFromVideo(
  video: string,
  run: CommandRunner = runCommand,
): Promise<readonly TimedFrame[]> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pioneer-motion-"));
  try {
    await run("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-i",
      video,
      "-t",
      "12",
      "-vf",
      `fps=${VIDEO_FPS},scale=270:-2`,
      path.join(directory, "%04d.png"),
    ]);
    const names = (await readdir(directory)).filter((name) => name.endsWith(".png")).sort();
    const frames: TimedFrame[] = [];
    for (const [index, name] of names.entries()) {
      frames.push({
        atMs: (index * 1000) / VIDEO_FPS,
        image: decodePng(await readFile(path.join(directory, name))),
      });
    }
    return frames;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function ffmpegAvailable(run: CommandRunner = runCommand): Promise<boolean> {
  return await run("ffmpeg", ["-version"]).then(
    () => true,
    () => false,
  );
}
