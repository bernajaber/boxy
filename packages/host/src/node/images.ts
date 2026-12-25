import {readFile} from 'node:fs/promises';

import type {Sharp} from 'sharp';

import type {ImageCodec} from '../env';

/**
 * How far below the edge an image still too heavy is shrunk: one step of 3/4 (1568 to 1176). Models still read 11px text
 * at 1176 and lose it at 882, so past this an image is sent over its weight rather than unreadable; the request's own
 * image budget still holds.
 */
const SHRINK = 0.75;

/** The image upright and within `edge` on its longest side (never enlarged), as a sharp pipeline to encode. */
const fit = (image: Sharp, edge: number) =>
  image.autoOrient().resize({
    width: edge,
    height: edge,
    fit: 'inside',
    withoutEnlargement: true,
  });

/** The size of the image, or null when sharp can't read it. */
async function sizeOf(
  image: Sharp,
): Promise<{width: number; height: number} | null> {
  try {
    const {width, height} = await image.metadata();

    return width && height ? {width, height} : null;
  } catch {
    return null;
  }
}

/**
 * Attachments' images resized with sharp: turned upright and fitted to the edge in the same format, then as JPEGs of
 * falling quality and one step smaller until light enough. Data URLs are PNGs.
 */
export const sharpImages: ImageCodec = {
  async downscale(bytes, mediaType, {edge, maxBytes}) {
    const {default: sharp} = await import('sharp');
    if (!bytes.length) return {bytes, mediaType};
    const size = await sizeOf(sharp(bytes));
    if (!size) return {bytes, mediaType};
    const longest = Math.max(size.width, size.height);
    if (longest <= edge && bytes.length <= maxBytes) return {bytes, mediaType};

    try {
      const small = fit(sharp(bytes), edge);
      const same =
        mediaType === 'image/png'
          ? await small.png().toBuffer()
          : await small.jpeg({quality: 85}).toBuffer();

      if (same.length <= maxBytes) return {bytes: same, mediaType};

      // Too heavy in its own format: a photo or noise saved as PNG. As a JPEG, at lower quality, then one step smaller,
      // until it fits; the last try, the lightest, when nothing does.
      let jpeg = same;
      const floor = Math.min(Math.round(edge * SHRINK), longest);

      for (
        let e = Math.min(edge, longest);
        e >= floor;
        e = Math.round(e * SHRINK)
      )
        for (const quality of [80, 65, 50]) {
          jpeg = await fit(sharp(bytes), e).jpeg({quality}).toBuffer();
          if (jpeg.length <= maxBytes)
            return {bytes: jpeg, mediaType: 'image/jpeg'};
        }

      return {bytes: jpeg, mediaType: 'image/jpeg'};
    } catch {
      // A file cut short, say: its header reads, its pixels don't.
      return {bytes, mediaType};
    }
  },

  async dataUrl(file, edge) {
    const bytes = await readFile(file).catch(() => null);
    if (!bytes?.length) return null;
    const {default: sharp} = await import('sharp');
    if (!(await sizeOf(sharp(bytes)))) return null;

    try {
      const png = await (
        edge ? fit(sharp(bytes), edge) : sharp(bytes).autoOrient()
      )
        .png()
        .toBuffer();

      return `data:image/png;base64,${png.toString('base64')}`;
    } catch {
      return null;
    }
  },
};
