import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {basename, extname, join} from 'node:path';

import type {AttachmentReader} from '@n8n-werk/core';
import type {Attachment} from '@n8n-werk/protocol';
import {
  type AttachmentInput,
  MAX_ATTACHMENT_BYTES,
} from '@n8n-werk/protocol/host-api/inputs';
import {fileView} from '@n8n-werk/protocol/host-api/preview';

import type {DesktopShell, ImageCodec} from '../env';

/** Longest image edge sent to the model; larger images cost more tokens without helping it. */
const MAX_IMAGE_EDGE = 1568;
/**
 * Heaviest image stored for the model: at this weight the 50 images one request carries by default stay within its
 * 20 MB of images (see `DEFAULT_IMAGE_BYTES` in the core). A screenshot is well under it as a PNG.
 */
const MAX_IMAGE_BYTES = 400 * 1024;
const PREVIEW_EDGE = 320;

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.txt': 'text/plain',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

/** Text files bigger than this aren't shown in the app; they open in their own app instead. */
const MAX_VIEWED_TEXT = 5 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
};

function mediaTypeOf(name: string): string {
  return MEDIA_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/** An attachment read and downscaled, ready to be written into a folder with `writeAttachment`. */
export interface PreparedAttachment {
  name: string;
  mediaType: string;
  bytes: Buffer;
  path?: string;
}

/**
 * Reads an attachment and fits images to what the model takes. The only part that waits (on the image codec), so callers
 * do it before anything that must happen in one go.
 */
export async function prepareAttachment(
  input: AttachmentInput,
  images: ImageCodec,
  allowLocalPaths = true,
): Promise<PreparedAttachment> {
  let name: string;
  let mediaType: string;
  let bytes: Buffer;

  if ('path' in input) {
    if (!allowLocalPaths)
      throw new Error('Send file contents instead of a local path.');
    const info = statSync(input.path, {throwIfNoEntry: false});
    if (!info) throw new Error(`${basename(input.path)} no longer exists.`);
    if (info.isDirectory())
      throw new Error(
        "Folders can't be attached. Add them to the project instead.",
      );
    if (info.size > MAX_ATTACHMENT_BYTES)
      throw new Error(`${basename(input.path)} is over 20 MB.`);
    name = basename(input.path);
    mediaType = mediaTypeOf(name);
    bytes = readFileSync(input.path);
  } else {
    name = input.name || 'pasted';
    mediaType = input.mediaType || mediaTypeOf(name);
    bytes = Buffer.from(input.data);
  }

  if (mediaType === 'image/png' || mediaType === 'image/jpeg')
    ({bytes, mediaType} = await images.downscale(bytes, mediaType, {
      edge: MAX_IMAGE_EDGE,
      maxBytes: MAX_IMAGE_BYTES,
    }));

  return {
    name,
    mediaType,
    bytes,
    ...('path' in input ? {path: input.path} : {}),
  };
}

/** Writes a prepared attachment into a thread's (or automation's) folder under a new id. */
export function writeAttachment(
  dir: string,
  {name, mediaType, bytes, path}: PreparedAttachment,
): Attachment {
  // The stored file's extension follows its type, which differs from the name's when an image was made a JPEG.
  const ext =
    mediaTypeOf(name) === mediaType || !EXTENSIONS[mediaType]
      ? extname(name).toLowerCase()
      : EXTENSIONS[mediaType];

  const id = `${randomUUID()}${/^\.\w{1,10}$/.test(ext) ? ext : ''}`;
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, id), bytes, {mode: 0o600});

  return {
    id,
    name,
    mediaType,
    size: bytes.length,
    ...(path !== undefined ? {path} : {}),
  };
}

/** Copies an attachment into a thread's folder, so the thread keeps it if the original moves. */
export async function saveAttachment(
  dir: string,
  input: AttachmentInput,
  images: ImageCodec,
): Promise<Attachment> {
  return writeAttachment(dir, await prepareAttachment(input, images));
}

export function attachmentReader(dir: string): AttachmentReader {
  return id => readFile(storedFile(dir, id));
}

export function attachmentPreview(
  dir: string,
  id: string,
  images: ImageCodec,
): Promise<string | null> {
  return images.dataUrl(storedFile(dir, id), PREVIEW_EDGE);
}

/** The stored image at full size, keeping its format (so GIFs stay animated). */
export async function attachmentImage(
  dir: string,
  id: string,
  images: ImageCodec,
): Promise<string | null> {
  const file = storedFile(dir, id);
  const mediaType = mediaTypeOf(id);

  if (mediaType.startsWith('image/')) {
    const bytes = await readFile(file).catch(() => null);

    return bytes && `data:${mediaType};base64,${bytes.toString('base64')}`;
  }

  // Pasted images may be stored without an extension; let the codec sniff them.
  return images.dataUrl(file);
}

/** A stored text, Markdown, CSV or JSON file's contents, or null when it isn't one, is too big, or isn't UTF-8. */
export async function attachmentText(
  dir: string,
  id: string,
): Promise<string | null> {
  if (fileView(id)?.kind !== 'text') return null;
  const file = storedFile(dir, id);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size > MAX_VIEWED_TEXT) return null;
  const bytes = await readFile(file);
  if (bytes.subarray(0, 8192).includes(0)) return null;

  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Opens the thread's copy of an attachment in its default app. Only types the app knows (images, PDFs, text, HTML) open:
 * anything else could be an app or a script.
 */
export async function openAttachment(
  dir: string,
  id: string,
  desktop: DesktopShell,
): Promise<void> {
  if (!MEDIA_TYPES[extname(id).toLowerCase()])
    throw new Error("This kind of file can't be opened from here.");
  const error = await desktop.openPath(storedFile(dir, id));
  if (error) throw new Error(error);
}

/**
 * Asks where to save an image the user is viewing, starting in their Downloads folder under `name`, and writes it
 * there. Null when they cancel.
 */
export async function saveImage(
  name: string,
  bytes: Uint8Array,
  homeDir: string,
  desktop: DesktopShell,
): Promise<string | null> {
  if (!desktop.pickSaveFile)
    throw new Error('Saving files needs the desktop app.');
  const file = safeFileName(name) || 'image.png';
  const ext = extname(file).slice(1).toLowerCase();
  const path = await desktop.pickSaveFile(
    join(homeDir, 'Downloads', file),
    {name: 'Image', extensions: ext ? [ext] : ['png']},
    'Save image',
  );

  if (!path) return null;
  await writeFile(path, bytes);

  return path;
}

/** Only a file name: no folders, and nothing Finder or Explorer refuse. Empty when nothing is left. */
export function safeFileName(name: string): string {
  return [...basename(name)]
    .map(c => (c.charCodeAt(0) < 32 || '/\\:*?"<>|'.includes(c) ? ' ' : c))
    .join('')
    .trim();
}

function storedFile(dir: string, id: string): string {
  if (basename(id) !== id) throw new Error('Invalid attachment.');

  return join(dir, id);
}
