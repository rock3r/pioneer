import { execFile } from "node:child_process";
import path from "node:path";
import type { TimedFrame } from "./motion.js";

export type UiPlatform = "android" | "ios" | "web" | "macos" | "windows" | "gnome" | "kde";
export const VIEWPORTS = ["compact", "medium", "expanded"] as const;
export type Viewport = (typeof VIEWPORTS)[number];

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Logical units: dp on Android, points on Apple platforms, CSS pixels on the web. */
export interface Bounds extends Point {
  readonly width: number;
  readonly height: number;
}

export interface UiElement {
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly bounds: Bounds;
  readonly interactive: boolean;
  readonly states: readonly string[];
  /** Measured presentation, where the platform exposes it. */
  readonly style?: string;
  /** Driver-private address. Never sent to a reviewer. */
  readonly handle?: string;
}

export interface UiCapture {
  readonly png: Buffer;
  readonly size: { readonly width: number; readonly height: number };
  readonly elements: readonly UiElement[];
  readonly notes: readonly string[];
  /** Another app is in front, so its pixels must not reach a model. */
  readonly outsideApp?: boolean;
}

export interface UiTarget {
  readonly point: Point;
  readonly element?: UiElement;
}

export interface UiEnvironment {
  readonly appearance?: "light" | "dark";
  readonly textScale?: 1 | 1.3 | 2;
  readonly viewport?: Viewport | "default";
  readonly reducedMotion?: boolean;
}

export interface UiCapabilities {
  readonly appearance: boolean;
  readonly textScale: boolean;
  readonly viewports: readonly Viewport[];
  readonly reducedMotion: boolean;
  readonly back: boolean;
  readonly motion: boolean;
}

export interface UiDevice {
  readonly id: string;
  readonly platform: UiPlatform;
  readonly description: string;
  readonly capabilities: UiCapabilities;
}

export interface UiStart {
  /** Start a seat or a situation from scratch instead of relaunching within it. */
  readonly fresh?: boolean;
  /** Extra launch arguments that put the app into a situation. */
  readonly arguments?: readonly string[];
}

/**
 * One running app that reviewers can operate. The controller owns every driver; review actors
 * reach it only through the authenticated device gateway.
 */
export interface UiDriver {
  readonly platform: UiPlatform;
  readonly description: string;
  readonly capabilities: UiCapabilities;
  /** Present when the run covers two devices. */
  readonly devices?: readonly UiDevice[];
  /** The device that calls go to now. */
  readonly device?: string;
  /** Sends the following calls to another device. */
  use?(device: string): void;
  /** Brings the app to its launch state. Its data stays unless the operator asked for a reset. */
  launch(start?: UiStart): Promise<void>;
  capture(): Promise<UiCapture>;
  tap(target: UiTarget, holdMs?: number): Promise<void>;
  type(text: string): Promise<void>;
  key(key: string): Promise<void>;
  /** Reveals content in the given direction. Distances are logical units. */
  scroll(target: UiTarget, delta: Point): Promise<void>;
  swipe(from: Point, to: Point, durationMs: number): Promise<void>;
  back(): Promise<void>;
  configure(environment: UiEnvironment): Promise<void>;
  record(action: () => Promise<void>): Promise<readonly TimedFrame[]>;
  /** Restores every setting the driver changed and releases the target. */
  close(): Promise<void>;
}

export interface UiDriverSource {
  /** True when each reviewer can have an independent instance at the same time. */
  readonly concurrent: boolean;
  /** Tells targets apart exactly. It can hold secrets, so it is only ever stored as a hash. */
  readonly identity?: string;
  open(): Promise<UiDriver>;
}

export type CommandRunner = (
  executable: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) => Promise<Buffer>;

export class UiDriverError extends Error {
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = "UiDriverError";
  }
}

const MAX_COMMAND_OUTPUT = 64 * 1024 * 1024;

export const runCommand: CommandRunner = async (executable, args, options = {}) =>
  await new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        encoding: "buffer",
        maxBuffer: MAX_COMMAND_OUTPUT,
        shell: false,
        timeout: options.timeoutMs ?? 30_000,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        const detail = stderr.toString("utf8").trim().split("\n").at(-1)?.slice(0, 300) ?? "";
        reject(
          new UiDriverError(
            missing ? "UI_CRITIQUE_TOOL_MISSING" : "UI_CRITIQUE_TOOL_FAILED",
            missing
              ? `${executable} is not installed or not on PATH`
              : `${path.basename(executable)} ${args[0] ?? ""} failed${detail ? `: ${detail}` : ""}`,
          ),
        );
      },
    );
  });

export const pause = async (milliseconds: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Waits for a promise for a limited time, without leaving a timer behind. */
export async function settledWithin(
  promise: Promise<unknown>,
  milliseconds: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), milliseconds);
  });
  try {
    return await Promise.race([promise.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function center(bounds: Bounds): Point {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}
