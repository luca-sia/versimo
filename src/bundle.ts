import { VersimoError } from './types.js';

export type BundlePlatform = 'ios' | 'android';

export interface BundleFile {
  /** Base64URL SHA-256 of the bytes, the expo-updates asset hash. */
  hash: string;
  key: string;
  contentType: string;
  fileExtension?: string;
}

export interface ExportFile extends BundleFile {
  bytes: Uint8Array<ArrayBuffer>;
}

export interface ExportBundle {
  launchAsset: ExportFile;
  assets: ExportFile[];
}

interface ExportMetadata {
  fileMetadata?: Record<string, { bundle?: string; assets?: Array<{ path?: string; ext?: string }> }>;
}

const CONTENT_TYPES: Record<string, string> = {
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  json: 'application/json',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
};

export const contentTypeFor = (ext: string): string => CONTENT_TYPES[ext.toLowerCase()] ?? 'application/octet-stream';

export async function hashBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const refuse = (message: string) => new VersimoError('INVALID_INPUT', message);

function inside(dir: string, path: unknown): string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.split('/').some((s) => s === '..' || s === '')) {
    throw refuse(`The export names a file outside its folder: ${String(path)}`);
  }
  return `${dir.replace(/\/+$/, '')}/${path}`;
}

const keyOf = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '') || path;

/** Reads one platform of an `npx expo export` folder: its launch bundle and its assets, hashed. */
export async function readExport(
  readBytes: (path: string) => Promise<Uint8Array<ArrayBuffer>>,
  dir: string,
  platform: BundlePlatform,
): Promise<ExportBundle> {
  let meta: ExportMetadata;
  try {
    meta = JSON.parse(new TextDecoder().decode(await readBytes(inside(dir, 'metadata.json')))) as ExportMetadata;
  } catch {
    throw refuse(`No readable metadata.json in ${dir}: run npx expo export first`);
  }
  const files = meta.fileMetadata?.[platform];
  if (!files?.bundle) throw refuse(`The export in ${dir} has no ${platform} bundle`);
  const bundleBytes = await readBytes(inside(dir, files.bundle));
  const launchAsset: ExportFile = {
    hash: await hashBytes(bundleBytes),
    key: keyOf(files.bundle),
    contentType: 'application/javascript',
    bytes: bundleBytes,
  };
  const assets: ExportFile[] = [];
  for (const a of files.assets ?? []) {
    const ext = typeof a.ext === 'string' && /^[A-Za-z0-9]{1,16}$/.test(a.ext) ? a.ext : null;
    if (!ext) throw refuse(`An asset in the export has no usable ext: ${String(a.path)}`);
    const bytes = await readBytes(inside(dir, a.path));
    assets.push({ hash: await hashBytes(bytes), key: keyOf(a.path!), contentType: contentTypeFor(ext), fileExtension: `.${ext}`, bytes });
  }
  return { launchAsset, assets };
}
