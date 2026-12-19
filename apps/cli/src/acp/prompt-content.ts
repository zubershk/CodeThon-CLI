import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_TURN,
  MAX_TOTAL_IMAGE_BYTES,
  base64DecodedBytes,
  imageDegradationNote,
  type MessageImagePart,
} from '../llm/providers/index';
import { truncateText } from '../ui/terminal-text';

/**
 * ACP prompt content parsing (ADR 0007): text and image blocks from an
 * editor prompt into the pieces the session prompt needs. Pure helpers
 * moved out of AcpServer -- no server state is involved.
 */

function isRecord(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function extractPromptText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource') {
      const text = isRecord(block.resource) && typeof block.resource.text === 'string' ? block.resource.text : null;
      if (text) parts.push(text);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(resourceLinkText(block.uri));
    }
    // Image blocks are handled by extractPromptImages (#168), not as
    // text; audio blocks are ignored by design.
  }
  return parts.join('\n');
}

/**
 * Image-block extraction (#168): validates base64 data and data-URI
 * forms, enforces per-image/total/count caps (oversize is a clear
 * prompt rejection, never truncation), passes http(s) URIs through
 * as remote parts, and turns every other shape into an explicit
 * omission note. Support gating by model happens in the caller.
 */
export function extractPromptImages(blocks: unknown): {
  parts: MessageImagePart[];
  notes: string[];
  error?: string;
} {
  const parts: MessageImagePart[] = [];
  const notes: string[] = [];
  if (!Array.isArray(blocks)) return { parts, notes };
  let imageBlocks = 0;
  let totalBytes = 0;
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'image') continue;
    imageBlocks++;
    if (imageBlocks > MAX_IMAGES_PER_TURN) {
      return { parts, notes, error: `too many images in one prompt (max ${MAX_IMAGES_PER_TURN} per turn)` };
    }
    const parsed = parseImageBlock(block);
    if (parsed.note) notes.push(parsed.note);
    if (parsed.part) {
      if (parsed.part.data) {
        const bytes = base64DecodedBytes(parsed.part.data);
        if (bytes > MAX_IMAGE_BYTES) {
          return {
            parts,
            notes,
            error: `image exceeds the ${MAX_IMAGE_BYTES} byte per-image limit (${bytes} bytes decoded)`,
          };
        }
        totalBytes += bytes;
        if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
          return {
            parts,
            notes,
            error: `images exceed the ${MAX_TOTAL_IMAGE_BYTES} byte total limit for one prompt`,
          };
        }
      }
      parts.push(parsed.part);
    }
  }
  return { parts, notes };
}

function parseImageBlock(block: Record<string, any>): { part?: MessageImagePart; note?: string } {
  const mimeRaw = typeof block.mimeType === 'string' ? block.mimeType.trim().toLowerCase() : undefined;
  const validMime = (mime: string | undefined): boolean => mime === undefined || mime.startsWith('image/');

  if (typeof block.data === 'string' && block.data.trim()) {
    if (!validMime(mimeRaw)) {
      return {
        note: imageDegradationNote([{ mediaType: mimeRaw }], `invalid mimeType "${mimeRaw}"`),
      };
    }
    const cleaned = block.data.replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
      return { note: imageDegradationNote([{ mediaType: mimeRaw }], 'malformed base64 image data') };
    }
    return { part: { mediaType: mimeRaw ?? 'image/png', data: cleaned } };
  }

  if (typeof block.uri === 'string' && block.uri.trim()) {
    const uri = block.uri.trim();
    const dataUri = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(uri);
    if (dataUri) {
      const mime = dataUri[1] ? dataUri[1].toLowerCase() : mimeRaw;
      if (!dataUri[2]) {
        return { note: imageDegradationNote([{ url: uri }], 'non-base64 data URI images are not supported') };
      }
      if (!validMime(mime)) {
        return { note: imageDegradationNote([{ url: uri }], 'data URI is not an image') };
      }
      const cleaned = dataUri[3].replace(/\s/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        return { note: imageDegradationNote([{ url: uri }], 'malformed base64 image data') };
      }
      return { part: { mediaType: mime ?? 'image/png', data: cleaned } };
    }
    if (/^https?:\/\//i.test(uri)) {
      if (!validMime(mimeRaw)) {
        return { note: imageDegradationNote([{ url: uri }], `invalid mimeType "${mimeRaw}"`) };
      }
      return { part: { url: uri, ...(mimeRaw ? { mediaType: mimeRaw } : {}) } };
    }
    return {
      note: imageDegradationNote([{ url: uri }], 'unsupported image URI scheme (send base64 data or an http(s) URL)'),
    };
  }

  return { note: imageDegradationNote([{}], 'malformed image block (no data or uri)') };
}

function resourceLinkText(uri: string): string {
  if (uri.startsWith('file:')) {
    try {
      const filePath = fileURLToPath(uri);
      const content = fs.readFileSync(filePath, 'utf-8');
      return truncateText(content, 20_000);
    } catch {
      return `[linked file unavailable: ${uri}]`;
    }
  }
  return `[link: ${uri}]`;
}
