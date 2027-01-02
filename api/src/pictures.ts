import { isSemver } from '../../src/index.js';
import { HttpError, json } from './http.js';
import type { StoredModule } from './store.js';
import { listAll, projectPrefix, readCapped, type UpdatesBucket } from './updates.js';

/** A module's picture for one version, sent by the release job and shown on the visual board. */
export interface PictureInfo {
  module: string;
  version: string;
  /** When it was last sent. Changes when a version's picture is replaced. */
  at: string;
}

export const MAX_PICTURE_BYTES = 512 * 1024;
/** Most pictures one project keeps: last, current and next of 200 modules. */
export const MAX_PICTURES = 600;

const TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

/** The image type the bytes start with. The sender's content type is not trusted, and SVG can hold script, so it is never taken. */
export function imageType(bytes: Uint8Array): (typeof TYPES)[number] | null {
  const starts = (at: number, ...want: number[]) => want.every((b, i) => bytes[at + i] === b);
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

const picturesPrefix = (projectId: string) => `${projectPrefix(projectId)}pictures/`;
const pictureKey = (projectId: string, module: string, version: string) =>
  `${picturesPrefix(projectId)}${module}/${encodeURIComponent(version)}`;

const slots = (m: StoredModule) => [m.last, m.current, m.next];

function versionIn(segment: string): string {
  let version = segment;
  try {
    version = decodeURIComponent(segment);
  } catch {
    // Refused below.
  }
  if (!isSemver(version)) throw new HttpError(400, 'version must be a semver string');
  return version;
}

export function createPictures(deps: { bucket?: UpdatesBucket }) {
  function bucket(): UpdatesBucket {
    if (!deps.bucket) throw new HttpError(503, 'Pictures are not set up');
    return deps.bucket;
  }

  async function stored(projectId: string): Promise<(PictureInfo & { key: string })[]> {
    const prefix = picturesPrefix(projectId);
    return (await listAll(bucket(), prefix)).map((o) => {
      const [module = '', version = ''] = o.key.slice(prefix.length).split('/');
      return { key: o.key, module, version: decodeURIComponent(version), at: o.uploaded.toISOString() };
    });
  }

  /**
   * Saves or replaces the picture of a version that is last, current or next, then drops this module's
   * pictures of versions that are none of them any more.
   */
  async function put(projectId: string, listModules: () => Promise<StoredModule[]>, module: string, segment: string, request: Request) {
    const b = bucket();
    const version = versionIn(segment);
    const find = async () => (await listModules()).find((m) => m.module === module);
    const before = await find();
    if (!before) throw new HttpError(404, `No module called ${module}`);
    if (!slots(before).includes(version)) {
      throw new HttpError(409, `${version} is not last, current or next of ${module}. Draft it first, then send its picture`);
    }
    const bytes = await readCapped(request, MAX_PICTURE_BYTES, 'A picture');
    const type = imageType(bytes);
    if (!type) throw new HttpError(415, 'A picture is a PNG, JPEG or WebP file');
    const key = pictureKey(projectId, module, version);
    const kept = await stored(projectId);
    const current = await find();
    const keepNow = current ? slots(current) : [];
    const retired = kept.filter((p) => p.module === module && !keepNow.includes(p.version));
    if (kept.length - retired.length >= MAX_PICTURES && !kept.some((p) => p.key === key)) {
      throw new HttpError(413, `This project already keeps ${MAX_PICTURES} pictures`);
    }
    await b.put(key, bytes.buffer, { httpMetadata: { contentType: type } });
    // Read again, so a version drafted while this one was sent keeps its picture.
    const after = await find();
    const keep = after ? slots(after) : [];
    await Promise.all(kept.filter((p) => p.module === module && !keep.includes(p.version)).map((p) => b.delete(p.key)));
    return json({ picture: { module, version } }, 201);
  }

  /** The pictures of versions that are last, current or next now. */
  async function list(projectId: string, modules: StoredModule[]): Promise<Response> {
    const pictures: PictureInfo[] = (await stored(projectId))
      .filter((p) => modules.some((m) => m.module === p.module && slots(m).includes(p.version)))
      .map(({ module, version, at }) => ({ module, version, at }));
    return json({ pictures });
  }

  async function get(projectId: string, modules: StoredModule[], module: string, segment: string): Promise<Response> {
    const b = bucket();
    const version = versionIn(segment);
    const inUse = modules.some((m) => m.module === module && slots(m).includes(version));
    if (!inUse) throw new HttpError(404, 'No such picture');
    const found = await b.get(pictureKey(projectId, module, version));
    const type = TYPES.find((t) => t === found?.httpMetadata?.contentType);
    if (!found || !type) throw new HttpError(404, 'No such picture');
    return new Response(found.body, {
      headers: {
        'content-type': type,
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
      },
    });
  }

  return { put, list, get };
}
