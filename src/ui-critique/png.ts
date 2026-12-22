import { crc32, deflateSync, inflateSync } from "node:zlib";

/** Eight-bit RGBA pixels in row order. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Fits an 8K capture while refusing decompression bombs. */
const MAX_PIXELS = 40_000_000;
const CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);

function invalid(reason: string): Error {
  return new Error(`[UI_CRITIQUE_IMAGE_INVALID] ${reason}`);
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  return distanceUp <= distanceUpLeft ? up : upLeft;
}

function unfilter(raw: Buffer, height: number, stride: number, pixelBytes: number): Buffer {
  const out = Buffer.alloc(height * stride);
  for (let row = 0; row < height; row += 1) {
    const source = row * (stride + 1);
    const filter = raw[source] ?? 0;
    if (filter > 4) throw invalid("unknown row filter");
    const target = row * stride;
    for (let index = 0; index < stride; index += 1) {
      const value = raw[source + 1 + index] ?? 0;
      const left = index >= pixelBytes ? (out[target + index - pixelBytes] ?? 0) : 0;
      const up = row > 0 ? (out[target + index - stride] ?? 0) : 0;
      const upLeft =
        row > 0 && index >= pixelBytes ? (out[target + index - stride - pixelBytes] ?? 0) : 0;
      const prediction =
        filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? (left + up) >> 1
                : paeth(left, up, upLeft);
      out[target + index] = (value + prediction) & 0xff;
    }
  }
  return out;
}

/** Decodes the non-interlaced PNGs that device tools and browsers produce. */
export function decodePng(png: Buffer): RgbaImage {
  if (png.length < 57 || !png.subarray(0, 8).equals(SIGNATURE)) throw invalid("not a PNG");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const depth = png[24] ?? 0;
  const colorType = png[25] ?? 0;
  const channels = CHANNELS.get(colorType);
  if (width < 1 || height < 1 || width * height > MAX_PIXELS) throw invalid("unsupported size");
  if (channels === undefined || (depth !== 8 && depth !== 16) || png[28] !== 0) {
    throw invalid("unsupported pixel format");
  }
  const compressed: Buffer[] = [];
  let palette: Buffer | undefined;
  let ended = false;
  for (let offset = 8; offset + 12 <= png.length; ) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    if (offset + 12 + length > png.length) throw invalid("truncated chunk");
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") compressed.push(body);
    if (type === "PLTE") palette = body;
    if (type === "IEND") {
      ended = true;
      break;
    }
    offset += 12 + length;
  }
  if (!ended) throw invalid("truncated file");
  const sampleBytes = depth / 8;
  const pixelBytes = channels * sampleBytes;
  const stride = width * pixelBytes;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected });
  } catch {
    throw invalid("corrupt pixel data");
  }
  if (raw.length !== expected) throw invalid("pixel data does not match the header");
  const samples = unfilter(raw, height, stride, pixelBytes);
  const data = Buffer.alloc(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const source = pixel * pixelBytes;
    const target = pixel * 4;
    const sample = (channel: number): number => samples[source + channel * sampleBytes] ?? 0;
    if (colorType === 3) {
      if (palette === undefined) throw invalid("missing palette");
      const entry = sample(0) * 3;
      data[target] = palette[entry] ?? 0;
      data[target + 1] = palette[entry + 1] ?? 0;
      data[target + 2] = palette[entry + 2] ?? 0;
      data[target + 3] = 255;
      continue;
    }
    const gray = channels < 3;
    data[target] = sample(0);
    data[target + 1] = gray ? sample(0) : sample(1);
    data[target + 2] = gray ? sample(0) : sample(2);
    data[target + 3] = channels === 4 ? sample(3) : channels === 2 ? sample(1) : 255;
  }
  return { width, height, data };
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

/** Encodes opaque RGB. Screen captures carry no useful transparency. */
export function encodePng(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  const previous = Buffer.alloc(stride);
  const current = Buffer.alloc(stride);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const source = (row * width + column) * 4;
      current[column * 3] = data[source] ?? 0;
      current[column * 3 + 1] = data[source + 1] ?? 0;
      current[column * 3 + 2] = data[source + 2] ?? 0;
    }
    // Flat UI repeats rows, which the Up filter reduces to zeros.
    const target = row * (stride + 1);
    raw[target] = 2;
    for (let index = 0; index < stride; index += 1) {
      raw[target + 1 + index] = ((current[index] ?? 0) - (previous[index] ?? 0)) & 0xff;
    }
    current.copy(previous);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Area-averages an image until its long edge fits. Smaller images are returned unchanged. */
export function fitImage(image: RgbaImage, longEdge: number): RgbaImage {
  const scale = longEdge / Math.max(image.width, image.height);
  if (scale >= 1) return image;
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const top = Math.floor((y * image.height) / height);
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x += 1) {
      const left = Math.floor((x * image.width) / width);
      const right = Math.max(left + 1, Math.floor(((x + 1) * image.width) / width));
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let row = top; row < bottom; row += 1) {
        for (let column = left; column < right; column += 1) {
          const source = (row * image.width + column) * 4;
          red += image.data[source] ?? 0;
          green += image.data[source + 1] ?? 0;
          blue += image.data[source + 2] ?? 0;
        }
      }
      const count = (bottom - top) * (right - left);
      const target = (y * width + x) * 4;
      data[target] = Math.round(red / count);
      data[target + 1] = Math.round(green / count);
      data[target + 2] = Math.round(blue / count);
      data[target + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Copies the part of a rectangle that lies inside the image. */
export function cropImage(
  image: RgbaImage,
  area: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): RgbaImage {
  const left = Math.min(image.width - 1, Math.max(0, Math.floor(area.x)));
  const top = Math.min(image.height - 1, Math.max(0, Math.floor(area.y)));
  const width = Math.max(1, Math.min(image.width - left, Math.ceil(area.width)));
  const height = Math.max(1, Math.min(image.height - top, Math.ceil(area.height)));
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const start = ((top + row) * image.width + left) * 4;
    image.data.copy(data, row * width * 4, start, start + width * 4);
  }
  return { width, height, data };
}

/** Fraction of pixels whose color visibly changed. Different sizes count as fully changed. */
export function imageDifference(left: RgbaImage, right: RgbaImage): number {
  if (left.width !== right.width || left.height !== right.height) return 1;
  let changed = 0;
  const pixels = left.width * left.height;
  for (let offset = 0; offset < pixels * 4; offset += 4) {
    if (
      Math.abs((left.data[offset] ?? 0) - (right.data[offset] ?? 0)) > 12 ||
      Math.abs((left.data[offset + 1] ?? 0) - (right.data[offset + 1] ?? 0)) > 12 ||
      Math.abs((left.data[offset + 2] ?? 0) - (right.data[offset + 2] ?? 0)) > 12
    ) {
      changed += 1;
    }
  }
  return changed / pixels;
}

export function contactSheet(frames: readonly RgbaImage[], columns: number, gap = 6): RgbaImage {
  const cellWidth = Math.max(...frames.map((frame) => frame.width));
  const cellHeight = Math.max(...frames.map((frame) => frame.height));
  const usedColumns = Math.min(columns, frames.length);
  const rows = Math.ceil(frames.length / usedColumns);
  const width = usedColumns * cellWidth + (usedColumns - 1) * gap;
  const height = rows * cellHeight + (rows - 1) * gap;
  const data = Buffer.alloc(width * height * 4, 0x80);
  frames.forEach((frame, index) => {
    const left = (index % usedColumns) * (cellWidth + gap);
    const top = Math.floor(index / usedColumns) * (cellHeight + gap);
    for (let row = 0; row < frame.height; row += 1) {
      frame.data.copy(
        data,
        ((top + row) * width + left) * 4,
        row * frame.width * 4,
        (row + 1) * frame.width * 4,
      );
    }
  });
  return { width, height, data };
}
