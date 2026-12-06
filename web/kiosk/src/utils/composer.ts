import { getSlotPhotoIndex } from '../../../shared/format';
import type { FrameItem } from '../../../shared/types';

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${src.slice(0, 60)}`));
    img.src = src;
  });
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
) {
  const srcRatio = img.naturalWidth / img.naturalHeight;
  const dstRatio = dw / dh;
  let sx = 0;
  let sy = 0;
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;

  if (srcRatio > dstRatio) {
    sw = img.naturalHeight * dstRatio;
    sx = (img.naturalWidth - sw) / 2;
  } else {
    sh = img.naturalWidth / dstRatio;
    sy = (img.naturalHeight - sh) / 2;
  }
  ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
}

export function formatFilmDateStamp(now = new Date()): string {
  const bkk = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const y = bkk.getUTCFullYear();
  const m = String(bkk.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bkk.getUTCDate()).padStart(2, '0');
  return `${y}.${m}.${d}`;
}

export async function renderCompositeDataUrl({
  frame,
  photos,
  filterCss = 'none',
  backgroundColor = '#ffffff',
  dateStamp = '',
}: {
  frame: FrameItem;
  photos: string[];
  filterCss?: string;
  backgroundColor?: string;
  dateStamp?: string;
}): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = frame.canvasWidth;
  canvas.height = frame.canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas_2d_unavailable');

  ctx.fillStyle = backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const imageCache = new Map<string, HTMLImageElement>();

  for (let i = 0; i < frame.slots.length; i += 1) {
    const slot = frame.slots[i];
    const photoIdx = getSlotPhotoIndex(slot, i);
    const photoSrc = photos[photoIdx];
    if (!photoSrc) continue;
    let img = imageCache.get(photoSrc);
    if (!img) {
      img = await loadImage(photoSrc);
      imageCache.set(photoSrc, img);
    }

    ctx.save();
    if (slot.rotation) {
      const cx = slot.x + slot.width / 2;
      const cy = slot.y + slot.height / 2;
      ctx.translate(cx, cy);
      ctx.rotate((slot.rotation * Math.PI) / 180);
      ctx.translate(-cx, -cy);
    }
    ctx.beginPath();
    ctx.rect(slot.x, slot.y, slot.width, slot.height);
    ctx.clip();
    ctx.filter = filterCss || 'none';
    drawCoverImage(ctx, img, slot.x, slot.y, slot.width, slot.height);
    ctx.restore();
  }

  if (frame.overlayUrl) {
    try {
      const overlay = await loadImage(frame.overlayUrl);
      ctx.filter = 'none';
      ctx.drawImage(overlay, 0, 0, canvas.width, canvas.height);
    } catch {
      // Render cleanly even if optional overlay fails to load
    }
  }

  if (dateStamp && frame.slots.length > 0) {
    // Imprint authentic retro film date stamp on the bottom-most photo slot(s)
    const maxY = Math.max(...frame.slots.map((s) => s.y + s.height));
    const targetSlots = frame.slots.filter((s) => Math.abs(s.y + s.height - maxY) <= 40);
    for (const slot of targetSlots) {
      ctx.save();
      const fontSize = Math.max(14, Math.min(28, Math.round(slot.width * 0.048)));
      ctx.font = `700 ${fontSize}px ui-monospace, "SF Mono", Menlo, monospace`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
      ctx.shadowBlur = 6;
      ctx.fillStyle = '#ffb347';
      ctx.fillText(
        dateStamp,
        slot.x + slot.width - Math.round(fontSize * 0.7),
        slot.y + slot.height - Math.round(fontSize * 0.55),
      );
      ctx.restore();
    }
  }

  return canvas.toDataURL('image/png');
}

// --- Lightweight pure-TypeScript GIF89a encoder (6x6x6 uniform 216-color palette + LZW) ---
function buildPalette666(): Uint8Array {
  const palette = new Uint8Array(256 * 3);
  let idx = 0;
  const levels = [0, 51, 102, 153, 204, 255];
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) {
        palette[idx++] = r;
        palette[idx++] = g;
        palette[idx++] = b;
      }
    }
  }
  return palette;
}

function quantizeFrameRgba(rgba: Uint8ClampedArray): Uint8Array {
  const pixels = rgba.length / 4;
  const out = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    const r = Math.round((rgba[i * 4] / 255) * 5);
    const g = Math.round((rgba[i * 4 + 1] / 255) * 5);
    const b = Math.round((rgba[i * 4 + 2] / 255) * 5);
    out[i] = r * 36 + g * 6 + b;
  }
  return out;
}

function lzwEncode(indices: Uint8Array, minCodeSize = 8): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;

  const bytes: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;

  const emit = (code: number) => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      bytes.push(bitBuffer & 0xff);
      bitBuffer >>= 8;
      bitCount -= 8;
    }
  };

  let dict = new Map<number, number>();
  emit(clearCode);

  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const found = dict.get(key);
      if (found !== undefined) {
        prefix = found;
      } else {
        emit(prefix);
        if (nextCode < 4096) {
          dict.set(key, nextCode++);
          if (nextCode > 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
        } else {
          emit(clearCode);
          dict = new Map<number, number>();
          codeSize = minCodeSize + 1;
          nextCode = eoiCode + 1;
        }
        prefix = k;
      }
    }
    emit(prefix);
  }

  emit(eoiCode);
  if (bitCount > 0) bytes.push(bitBuffer & 0xff);

  // Pack into GIF sub-blocks (max 255 bytes each)
  const out: number[] = [minCodeSize];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return new Uint8Array(out);
}

export async function createAnimatedGifDataUrl(
  photoDataUrls: string[],
  { width = 480, height = 360, delayCs = 55, filterCss = 'none' } = {},
): Promise<string | null> {
  if (photoDataUrls.length < 2) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const chunks: Uint8Array[] = [];
  const palette = buildPalette666();

  // Header + Logical Screen Descriptor (256-color Global Color Table)
  const header = new Uint8Array(13);
  header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // GIF89a
  header[6] = width & 0xff;
  header[7] = (width >> 8) & 0xff;
  header[8] = height & 0xff;
  header[9] = (height >> 8) & 0xff;
  header[10] = 0xf7; // Global color table flag, 8-bit color resolution, 256 entries
  header[11] = 0;
  header[12] = 0;
  chunks.push(header, palette);

  // NETSCAPE2.0 Infinite Loop Application Extension
  chunks.push(
    new Uint8Array([
      0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01, 0x00,
      0x00, 0x00,
    ]),
  );

  for (const src of photoDataUrls) {
    const img = await loadImage(src);
    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.filter = filterCss || 'none';
    drawCoverImage(ctx, img, 0, 0, width, height);
    ctx.restore();

    const rgba = ctx.getImageData(0, 0, width, height).data;
    const indices = quantizeFrameRgba(rgba);
    const lzw = lzwEncode(indices, 8);

    // Graphic Control Extension
    chunks.push(new Uint8Array([0x21, 0xf9, 0x04, 0x04, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00]));

    // Image Descriptor
    chunks.push(
      new Uint8Array([
        0x2c,
        0x00,
        0x00,
        0x00,
        0x00,
        width & 0xff,
        (width >> 8) & 0xff,
        height & 0xff,
        (height >> 8) & 0xff,
        0x00,
      ]),
    );
    chunks.push(lzw);
  }

  chunks.push(new Uint8Array([0x3b])); // Trailer

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const full = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    full.set(c, offset);
    offset += c.length;
  }

  let binary = '';
  for (let i = 0; i < full.length; i += 8192) {
    binary += String.fromCharCode(...full.subarray(i, i + 8192));
  }
  return `data:image/gif;base64,${btoa(binary)}`;
}
