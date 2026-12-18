// Authed binary loader. <img>/<video> can't send an Authorization header,
// so we fetch the bytes with Bearer auth and hand back a blob: object URL.
//
// Object URLs hold the blob in memory until revoked. TVs have little RAM, so
// thumbnails go through a bounded LRU cache that revokes the least-recently
// used URL once the cap is exceeded. Full-size images / videos are one-off
// loads the caller is responsible for revoking (revoke()).

import { authedBlobUrl } from './internal-fetch';
import { thumbnailUrl, personThumbnailUrl } from './client';

// Does the browser rotate an <img> to match its EXIF orientation tag?
//
// Chromium only started doing that by default in 81, which is also the version
// that shipped the `image-orientation` property — so supporting the property is
// a reliable proxy for the behaviour. webOS 4.x TVs run Chromium 53 and do
// neither, which is why an original with an orientation tag renders as stored:
// a portrait shot appears landscape, or upside down for orientation 3.
//
// Immich's re-encoded preview has the rotation baked into the pixels, so it is
// always displayed correctly. Callers use this to decide when that trade
// (correct but softer) is worth making.
export const appliesExifOrientation: boolean = (() => {
  try {
    return typeof CSS !== 'undefined' && !!CSS.supports && CSS.supports('image-orientation', 'from-image');
  } catch {
    return false;
  }
})();

// Sized to cover the ~6-page retention window (keepObserver) both directions so
// scrolling back over recently-seen thumbs is a cache hit, never a refetch. Blobs
// are small webp (~tens of KB); decoded bitmaps are freed when a Thumb drops its
// <img>, so this bounds byte cost, not decode memory. Raised from 300 with the
// wider retention band (TV heap has headroom).
const MAX_THUMBS = 800;
const cache = new Map<string, string>(); // assetId -> object URL (insertion order = LRU)
const inflight = new Map<string, Promise<string>>();

// Thumbnail fetch concurrency gate. A fast scroll marks hundreds of thumbnails
// "near" at once; firing all those fetches together saturates the TV's wifi and
// floods the main thread with blob decodes, which is felt as scroll jank. Cap
// the number of in-flight network fetches and queue the rest. The cache /
// inflight dedup above means we never queue the same asset twice.
const MAX_CONCURRENT = 6;
let active = 0;
const queue: Array<() => void> = [];

function runNext(): void {
  if (active >= MAX_CONCURRENT) return;
  const job = queue.shift();
  if (!job) return;
  active++;
  job();
}

// Core cached loader: dedups, LRU-caches, and rate-limits any authed image URL.
// `key` namespaces the cache so an asset thumb and a person thumb never collide.
async function loadCached(key: string, url: string): Promise<string> {
  const hit = cache.get(key);
  if (hit) {
    // refresh LRU position
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const p = new Promise<string>((resolve, reject) => {
    queue.push(() => {
      authedBlobUrl(url)
        .then((u) => {
          cache.set(key, u);
          evict();
          resolve(u);
        })
        .catch(reject)
        .finally(() => {
          inflight.delete(key);
          active--;
          runNext();
        });
    });
    runNext();
  });
  inflight.set(key, p);
  return p;
}

export async function loadThumb(id: string): Promise<string> {
  return loadCached(id, thumbnailUrl(id, 'thumbnail'));
}

// Face-cluster thumbnail for the search People row.
export async function loadPersonThumb(id: string): Promise<string> {
  return loadCached('person:' + id, personThumbnailUrl(id));
}

function evict(): void {
  while (cache.size > MAX_THUMBS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    const url = cache.get(oldest)!;
    cache.delete(oldest);
    URL.revokeObjectURL(url);
  }
}

// One-off loaders for fullscreen image / video. Caller must revoke().
// Overlapping calls for the same URL share one fetch and one object URL: the
// wallpaper player can ask for a frame twice (a prefetch still in flight when
// the show advances onto it), and re-downloading a slow original doubles the
// wait. The entry is dropped as soon as the fetch settles, so a later load
// always gets its own URL.
const blobInFlight = new Map<string, Promise<string>>();

export async function loadBlobUrl(url: string): Promise<string> {
  const pending = blobInFlight.get(url);
  if (pending) return pending;
  const p = authedBlobUrl(url).then(
    (u) => {
      blobInFlight.delete(url);
      return u;
    },
    (e) => {
      blobInFlight.delete(url);
      throw e;
    },
  );
  blobInFlight.set(url, p);
  return p;
}

export function revoke(objectUrl: string): void {
  if (objectUrl && objectUrl.startsWith('blob:')) URL.revokeObjectURL(objectUrl);
}
