// ---------------------------------------------------------------------------
// Media format checks shared by the upload helpers.
//
// Public media accepts JPEG, PNG, static WebP and GIF. iPhone photos are often
// HEIC or HEIF, which it does not accept: a HEIC file must be converted to JPEG
// before upload. These checks recognise a HEIC or HEIF file by its declared
// media type, by its file extension, or by the brand in its first bytes, so a
// file that arrives mislabelled (a HEIC photo named `.jpg`, or typed
// `application/octet-stream`) is still recognised.
//
// Pure and framework-free: no DOM, no React Native module.
// ---------------------------------------------------------------------------

/** The media types public media refuses as HEIC or HEIF. */
export const HEIC_MEDIA_TYPES: readonly string[] = ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'];

/** The media type a HEIC or HEIF photo is converted to before upload. */
export const MEDIA_CONVERT_TO = 'image/jpeg';

const HEIC_EXTENSIONS = ['heic', 'heif', 'heics', 'heifs', 'hif'];

// The ISO base media file format brands of HEIC and HEIF files. `mif1` and
// `msf1` are the generic HEIF image and sequence brands.
const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1'];

/** The media type in lower case, without parameters (`IMAGE/HEIC; x=1` reads as `image/heic`). */
export function normalizeMediaType(contentType: string | undefined | null): string {
  if (!contentType) return '';
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

function extensionOf(fileName: string | undefined | null): string {
  if (!fileName) return '';
  const clean = fileName.split(/[?#]/)[0] ?? '';
  const dot = clean.lastIndexOf('.');
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return dot > slash ? clean.slice(dot + 1).toLowerCase() : '';
}

interface FtypBox {
  readonly major: string;
  readonly compatibleFrom: number;
  readonly end: number;
}

// Reads an `ftyp` box at the start of the bytes. After the 8-byte box header (size, then `ftyp`), a size of 1 adds a 64-bit
// size, so the major brand is at byte 8, or at byte 16 for a size of 1. Four bytes of minor version follow it, then the
// compatible brands. A size of 0 (to the end of the file) or 1 reads the compatible brands up to the end of the bytes given.
function readFtyp(head: Uint8Array): FtypBox | null {
  if (head.length < 12) return null;
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (ascii(4, 8) !== 'ftyp') return null;
  const boxSize = (((head[0] ?? 0) << 24) | ((head[1] ?? 0) << 16) | ((head[2] ?? 0) << 8) | (head[3] ?? 0)) >>> 0;
  const brandAt = boxSize === 1 ? 16 : 8;
  if (head.length < brandAt + 4) return null;
  return {
    major: ascii(brandAt, brandAt + 4),
    compatibleFrom: brandAt + 8,
    end: boxSize <= 1 ? head.length : Math.min(head.length, boxSize),
  };
}

/**
 * True when the first bytes of a file carry a HEIC or HEIF brand: an `ftyp` box at offset 4 whose major brand is one of the
 * HEIC or HEIF brands. A file whose major brand is the generic `mif1` or `msf1` but whose compatible brands name AVIF is AVIF,
 * not HEIC.
 */
export function hasHeicBrand(head: Uint8Array | undefined | null): boolean {
  if (!head) return false;
  const box = readFtyp(head);
  if (!box || !HEIC_BRANDS.includes(box.major)) return false;
  if (box.major === 'mif1' || box.major === 'msf1') {
    for (let at = box.compatibleFrom; at + 4 <= box.end; at += 4) {
      const brand = String.fromCharCode(...head.subarray(at, at + 4));
      if (brand === 'avif' || brand === 'avis') return false;
    }
  }
  return true;
}

/**
 * The media type the first bytes of a file show: `image/jpeg`, `image/png`, `image/gif`, `image/webp`, `image/heic` for a
 * HEIC or HEIF file, `image/avif`, or `''` when the bytes are too short or show none of these.
 */
export function sniffMediaType(head: Uint8Array | undefined | null): string {
  if (!head || head.length < 3) return '';
  const at = (i: number) => head[i] ?? -1;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (head.length >= 8 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (head.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  const box = readFtyp(head);
  if (box) {
    if (hasHeicBrand(head)) return 'image/heic';
    if (box.major === 'avif' || box.major === 'avis' || box.major === 'mif1' || box.major === 'msf1') return 'image/avif';
  }
  return '';
}

/** The media type a file name's extension names, for the formats public media accepts; empty when it names none of them. */
export function mediaTypeFromFileName(fileName: string | undefined | null): string {
  const ext = extensionOf(fileName);
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return '';
}

/** What is known about a file before it is uploaded. Each part is optional; any one of them can identify a HEIC file. */
export interface MediaFileHint {
  /** The declared media type, for example `File.type` on the web or the picker's `mimeType`. */
  readonly contentType?: string | null | undefined;
  /** The file name or a file URI; only its extension is read. */
  readonly fileName?: string | null | undefined;
  /** The file's first bytes (12 are enough), when they are already in memory. */
  readonly head?: Uint8Array | null | undefined;
}

/**
 * True when the file is a HEIC or HEIF image. When its first bytes are given and show a known format, the bytes decide (a JPEG
 * that kept a `.heic` name is not HEIC; a HEIC labelled `image/jpeg` is). Otherwise the media type or the extension decides.
 */
export function isHeicMedia(hint: MediaFileHint): boolean {
  const sniffed = sniffMediaType(hint.head);
  if (sniffed !== '') return sniffed === 'image/heic';
  if (HEIC_MEDIA_TYPES.includes(normalizeMediaType(hint.contentType))) return true;
  return HEIC_EXTENSIONS.includes(extensionOf(hint.fileName));
}
