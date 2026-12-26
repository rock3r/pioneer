const MIB_BYTES = 1024 * 1024;
export const MIN_RPC_OUTPUT_BYTES = 1 * MIB_BYTES;
export const DEFAULT_RPC_OUTPUT_BYTES = 20 * MIB_BYTES;
export const MAX_RPC_OUTPUT_BYTES = 64 * MIB_BYTES;
const MIN_RPC_OUTPUT_MIB = MIN_RPC_OUTPUT_BYTES / MIB_BYTES;
const MAX_RPC_OUTPUT_MIB = MAX_RPC_OUTPUT_BYTES / MIB_BYTES;

export function validateRpcOutputLimitMiB(maxRpcOutputMiB: number | undefined): number {
  if (maxRpcOutputMiB === undefined) return DEFAULT_RPC_OUTPUT_BYTES;
  if (
    !Number.isSafeInteger(maxRpcOutputMiB) ||
    maxRpcOutputMiB < MIN_RPC_OUTPUT_MIB ||
    maxRpcOutputMiB > MAX_RPC_OUTPUT_MIB
  ) {
    throw new Error(
      `RPC output limit must be an integral value from ${MIN_RPC_OUTPUT_MIB} through ${MAX_RPC_OUTPUT_MIB} MiB`,
    );
  }
  return maxRpcOutputMiB * MIB_BYTES;
}

export function validateRpcOutputBytes(maxRpcOutputBytes: number | undefined): number {
  // The API accepts integral bytes, but deliberately keeps a 1 MiB floor like the CLI.
  if (maxRpcOutputBytes === undefined) return DEFAULT_RPC_OUTPUT_BYTES;
  if (
    !Number.isSafeInteger(maxRpcOutputBytes) ||
    maxRpcOutputBytes < MIN_RPC_OUTPUT_BYTES ||
    maxRpcOutputBytes > MAX_RPC_OUTPUT_BYTES
  ) {
    throw new Error(
      `RPC output byte limit must be an integral value from ${MIN_RPC_OUTPUT_BYTES} through ${MAX_RPC_OUTPUT_BYTES} bytes`,
    );
  }
  return maxRpcOutputBytes;
}

/** Backstops for output that does not count towards the limit because it repeats input images. */
export const MAX_RPC_IMAGE_LINE_CHARACTERS = 256 * MIB_BYTES;
export const MAX_RPC_RAW_BYTES = 2048 * MIB_BYTES;

/** Pi repeats each image that the model reads several times. That is input, not model output. */
export function rpcImageBytes(value: unknown, depth = 0): number {
  if (typeof value !== "object" || value === null || depth > 12) return 0;
  if (Array.isArray(value)) {
    return value.reduce<number>((total, item) => total + rpcImageBytes(item, depth + 1), 0);
  }
  const record = value as Record<string, unknown>;
  if (record.type === "image" && typeof record.data === "string") return record.data.length;
  return Object.values(record).reduce<number>(
    (total, item) => total + rpcImageBytes(item, depth + 1),
    0,
  );
}

export function rpcOutputLimitDiagnostic(limitBytes: number): string {
  const limitMiB = limitBytes / MIB_BYTES;
  const limit = Number.isInteger(limitMiB) ? `${limitMiB} MiB` : `${limitBytes} bytes`;
  return `[REVIEW_RPC_OUTPUT_LIMIT] Pi RPC output exceeded the ${limit} limit`;
}
