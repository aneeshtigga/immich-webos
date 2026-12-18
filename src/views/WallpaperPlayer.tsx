import { useEffect, useState, useRef, useCallback, useMemo } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { Asset } from '../api/assets';
import { loadBlobUrl, revoke, appliesExifOrientation } from '../api/media';
import { thumbnailUrl, videoStreamUrl, originalUrl, getAssetLocation, getAssetOrientation } from '../api/client';
import { Key, isBack, dirFromKey } from '../nav/keys';
import { fetchStations, Station } from '../api/radio';
import { keepAwake } from '../api/screensaver';
import { Icon } from '../components/Icon';
import { aimAtFaces } from './faceCrop';

interface Props {
  assets: Asset[];
  // 'photos': muted stills slideshow with the dwell-speed + background-music
  // controls. 'videos': clips play with their ORIGINAL audio, and the speed +
  // music controls are hidden (webOS has one hardware media pipeline — a
  // radio stream and a video can't decode at the same time, the video plane
  // just goes black).
  mode: 'photos' | 'videos';
  onExit: () => void;
  // called when nearing the end of the loaded list so more buckets can load
  onNearEnd?: () => void;
  // called when the user toggles shuffle. The feed randomizes its remaining
  // bucket order so shuffle spans the whole library, not just the loaded page.
  onShuffleChange?: (on: boolean) => void;
}

const HIDE_MS = 3000;
const BAR_IDLE_MS = 8000; // hide the focused bar after this long with no input
const CAPTION_DELAY_MS = 1000; // location/date animate in this long after a transition
const SPEEDS = [
  { label: '10s', ms: 10000 },
  { label: '30s', ms: 30000 },
  { label: '5m', ms: 300000 },
  { label: '10m', ms: 600000 },
];
const DEFAULT_MS = SPEEDS[1].ms; // dwell per still (30s)
const GENRES = [
  { label: 'Ambient', tag: 'ambient' },
  { label: 'Lofi', tag: 'lofi' },
  { label: 'Jazz', tag: 'jazz' },
  { label: 'Classical', tag: 'classical' },
];
const WINDOW = 3; // stills prefetched ahead at original quality (TV bandwidth/RAM)
const VIDEO_STALL_MS = 8000; // skip a video whose playback has frozen for this long
const VIDEO_FIRST_FRAME_MS = 20000; // ...but a clip still fetching frame one gets longer

interface Cached {
  src: string; // an object URL that must be revoked
  img: HTMLImageElement; // the fully-decoded, reusable <img> element
}

interface Frame {
  key: number;
  asset: Asset;
  img?: HTMLImageElement; // still: the decoded element reparented into the layer
}

// Fullscreen auto-advancing wallpaper slideshow. Stills crossfade every 8s at
// original quality; videos play to their end, then advance. Navigation (auto or
// d-pad) only moves onto a still once it is decoded — never onto a black/unready
// frame. Loops forever. Owns its own key listener; the shell disables its
// remote handler while this is up.
export function WallpaperPlayer({ assets: assetsProp, mode, onExit, onNearEnd, onShuffleChange }: Props) {
  const [i, setI] = useState(0);
  // Play order: `order` is a permutation of indices into assetsProp; `assets`
  // (used everywhere below) is the sequenced list the show walks. Sequential
  // by default (identity order); shuffle rebuilds it as a random permutation.
  // Keeping playback consecutive over `assets` preserves the prefetch window,
  // eviction, and near-end paging unchanged — only the mapping changes.
  const [shuffle, setShuffle] = useState(false);
  const shuffleRef = useRef(false);
  shuffleRef.current = shuffle;
  const [order, setOrder] = useState<number[]>(() => assetsProp.map((_, k) => k));
  const assets = useMemo(() => order.map((k) => assetsProp[k]).filter(Boolean), [order, assetsProp]);
  // Two persistent crossfade layers (A/B), long-lived DOM nodes that media
  // elements are reparented into (never recreated, so no re-decode). Showing a
  // frame drops it into the currently-hidden layer and flips `showA`; the new
  // current layer snaps opaque UNDERNEATH while the outgoing layer fades OUT on
  // top (see the render map for why fade-out, not fade-in, on webOS Cr79).
  const [layers, setLayers] = useState<{ a: Frame | null; b: Frame | null }>({ a: null, b: null });
  const [showA, setShowA] = useState(true);
  const showARef = useRef(true);
  // false = the outgoing layer still COVERS (opaque, no transition); true = its
  // 1->0 fade is running (see startFade).
  const [fading, setFading] = useState(false);
  const fadeRaf = useRef(0);
  const [paused, setPaused] = useState(false);
  const [overlay, setOverlay] = useState(true);
  // when true, d-pad drives the options bar (left/right between buttons, Enter
  // activates) instead of the photo track. Entered with Up, left with Down/Back.
  const [focusBar, setFocusBar] = useState(false);
  const focusBarRef = useRef(false);
  focusBarRef.current = focusBar;
  const barRef = useRef<HTMLDivElement>(null);
  // true while d-pad focus sits on the music button or one of its genre pills;
  // gates the genre popover so it only shows when the music control is focused
  const [musicFocus, setMusicFocus] = useState(false);
  // transient play/pause feedback pill, shown briefly on each toggle
  const [pill, setPill] = useState<'none' | 'paused' | 'playing'>('none');
  const pillTimer = useRef<number | undefined>(undefined);
  // caption (place + date) committed together so a switch animates it ONCE.
  // Date is on the asset immediately but the place is reverse-geocoded async;
  // setting them separately re-keyed the caption twice (date now, place later)
  // and it animated in twice. Commit both once the lookup resolves.
  const [meta, setMeta] = useState<{ loc: string | null; date: string }>({ loc: null, date: '' });
  const metaRef = useRef<{ loc: string | null; date: string }>({ loc: null, date: '' });
  metaRef.current = meta;
  // pre-geocoded results keyed by asset id so transitions can compare old vs new
  // meta before the new image shows, clearing the caption only when it changes.
  const geoCache = useRef(new Map<string, { loc: string | null; date: string }>());
  // the asset of the frame currently ON SCREEN (in the visible layer). The caption
  // keys off THIS, not the target index, so it only appears once the image has
  // actually loaded and been revealed — never over a still-loading frame.
  const [shownAsset, setShownAsset] = useState<Asset | null>(null);
  // slideshow speed for stills (videos advance on their own end)
  const [intervalMs, setIntervalMs] = useState(DEFAULT_MS);
  const intervalRef = useRef(DEFAULT_MS);
  intervalRef.current = intervalMs;
  // background music (Radio Browser internet-radio streams)
  const [musicOn, setMusicOn] = useState(false);
  const [genre, setGenre] = useState(GENRES[0].tag);
  const [stations, setStations] = useState<Station[]>([]);
  const [stIdx, setStIdx] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const musicOnRef = useRef(false);
  musicOnRef.current = musicOn;

  // hold off the TV screen saver for as long as the player is open (no-op off
  // webOS); cleanup releases it so the saver resumes on the timeline
  useEffect(() => keepAwake(), []);

  const keyRef = useRef(0);
  // off-screen full-screen container used to lay out + raster a decoded still at
  // display size BEFORE it's shown, so the transition never hitches on a
  // first-composite resize (see fitOnStage / loadInto).
  const stageRef = useRef<HTMLDivElement>(null);
  const advanceTimer = useRef<number | undefined>(undefined);
  const hideTimer = useRef<number | undefined>(undefined);
  const iRef = useRef(0);
  iRef.current = i;
  const commitI = useCallback((next: number) => {
    iRef.current = next; // sync, so back-to-back presses before commit see the new index
    setI(next);
  }, []);
  const pausedRef = useRef(false);
  pausedRef.current = paused;
  // latest "advance forward" fn, so video element listeners never go stale
  const advanceRef = useRef<() => void>(() => {});

  // play() with an autoplay-policy fallback: an UNMUTED play can be rejected
  // (desktop dev without a fresh gesture) — degrade that clip to muted rather
  // than letting it sit black until the stall watchdog skips it.
  const playEl = useCallback((el: HTMLVideoElement) => {
    void el.play().catch(() => {
      if (!el.muted) {
        el.muted = true;
        void el.play().catch(() => {});
      }
    });
  }, []);

  const asset = assets[i];
  const assetsRef = useRef(assets);
  assetsRef.current = assets;

  // Prefetch cache: index -> decoded still. Kept to a small sliding window so
  // only a handful of full-res stills live in TV memory at once.
  const cache = useRef<Map<number, Cached>>(new Map());
  // Elements dropped from the cache while still mounted in a crossfade layer
  // (visible, or outgoing mid-fade) are retired rather than destroyed: the fade
  // keeps painting them until the next frame has replaced them.
  const retiredRef = useRef<Cached[]>([]);
  const retireTimerRef = useRef<number | undefined>(undefined);
  const lastShowAtRef = useRef(0);
  const layersRef = useRef(layers);
  layersRef.current = layers;

  // tear down a cached still (release the blob, drop the DOM node)
  const teardown = useCallback((e: Cached) => {
    revoke(e.src);
    e.img.remove(); // pull the still off the stage / frame layer
  }, []);

  const isMountedInLayers = useCallback((e: Cached): boolean => {
    return e.img === layersRef.current.a?.img || e.img === layersRef.current.b?.img;
  }, []);

  const flushRetired = useCallback(() => {
    if (!retiredRef.current.length) return;
    const vis = showARef.current ? layersRef.current.a : layersRef.current.b;
    const visEl = vis ? vis.img : null;
    const fadeDone = Date.now() - lastShowAtRef.current >= 950;
    const keep: Cached[] = [];
    for (const e of retiredRef.current) {
      const el = e.img;
      if ((visEl && el === visEl) || (!fadeDone && isMountedInLayers(e))) {
        keep.push(e);
      } else {
        teardown(e);
      }
    }
    retiredRef.current = keep;
    if (keep.length) {
      window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = window.setTimeout(flushRetired, 1000);
    }
  }, [isMountedInLayers, teardown]);

  // The one <video>. webOS Starfish decodes on a single hardware plane: a clip
  // that was load()ed while detached (0x0 geometry), or that shares the plane
  // with a second live <video>, renders black. So exactly one exists at a time,
  // rendered in the DOM by its frame layer (never pre-created or detached), and
  // released before another one mounts.
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  // id of the clip that has started advancing; the spinner shows until then
  const [videoReadyId, setVideoReadyId] = useState<string | null>(null);
  const videoReadyRef = useRef(false);

  const releaseVideo = useCallback(() => {
    const el = videoElRef.current;
    if (!el) return;
    videoElRef.current = null;
    el.pause();
    el.removeAttribute('src');
    el.load();
  }, []);

  // A stable ref: Preact re-applies an inline one on every render, which would
  // hand the ref back to a released element still sitting in the outgoing layer.
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    if (el) videoElRef.current = el;
  }, []);

  // Start the outgoing layer's 1->0 fade two painted frames from now, so the
  // incoming frame's raster stall happens while it is still covered — starting
  // the fade in the same commit let a long raster (big 4K originals) eat the
  // whole 0.9s transition window (transitions are timestamp-based) and pop.
  const startFade = useCallback(() => {
    window.cancelAnimationFrame(fadeRaf.current);
    fadeRaf.current = requestAnimationFrame(() => {
      fadeRaf.current = requestAnimationFrame(() => setFading(true));
    });
  }, []);

  // Reveal a frame: put it in the hidden layer and flip which layer is shown, so
  // the incoming layer sits underneath and the outgoing one fades out. A clip
  // passes hold=true — its fade waits until the clip advances (markVideoReady).
  const showFrame = useCallback((f: Frame, hold = false) => {
    // GUARD: never re-show a still that's already in the VISIBLE layer. Each
    // <img> exists once and is reparented with appendChild, so putting the same
    // element into the hidden layer would STEAL it from the visible one — the
    // screen goes black while the incoming layer fades up.
    const visible = showARef.current ? layersRef.current.a : layersRef.current.b;
    if (f.img && visible && visible.img === f.img) return;
    // free the hardware video pipeline before the incoming clip mounts
    if (f.asset.isVideo) releaseVideo();
    const toA = !showARef.current;
    // Update refs synchronously so back-to-back calls before commit never see
    // a stale layer/visibility pair or steal an element across layers.
    const nextLayers = toA
      ? { a: f, b: layersRef.current.b }
      : { a: layersRef.current.a, b: f };
    layersRef.current = nextLayers;
    showARef.current = toA;
    lastShowAtRef.current = Date.now();
    // Flip commit: the incoming layer snaps visible underneath while the outgoing
    // layer stays OPAQUE on top, covering the incoming frame's first layout/raster.
    setLayers(nextLayers);
    setShowA(toA);
    setFading(false);
    window.cancelAnimationFrame(fadeRaf.current);
    if (!hold) startFade();
    if (retiredRef.current.length) {
      window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = window.setTimeout(flushRetired, 1000);
    }
  }, [flushRetired, releaseVideo, startFade]);

  // A clip is revealed only once frames actually advance on the hardware plane:
  // webOS fires loadeddata/canplay/playing a beat before Starfish outputs a
  // frame, so fading the outgoing layer then punches a black frame mid-fade.
  // Only then does the outgoing frame stop covering the clip and the spinner go.
  const markVideoReady = useCallback((id: string) => {
    if (videoReadyRef.current) return;
    videoReadyRef.current = true;
    setVideoReadyId(id);
    startFade();
  }, [startFade]);

  // Mount a decoded <img> into the off-screen full-screen stage so the browser
  // lays it out and RASTERS it at display size, then resolves after two frames
  // (one to lay out, one to paint). The element is later reparented into the
  // visible layer already fitted — the transition can't hitch on a resize. If
  // the stage isn't mounted yet (first render), resolve immediately.
  const fitOnStage = useCallback((img: HTMLImageElement): Promise<void> => {
    return new Promise((res) => {
      const stage = stageRef.current;
      if (!stage) return res();
      img.style.width = '100%';
      img.style.height = '100%';
      img.style.objectFit = 'cover';
      if (img.parentElement !== stage) stage.appendChild(img);
      void img.offsetWidth; // force synchronous layout at full-screen size
      requestAnimationFrame(() => requestAnimationFrame(() => res()));
    });
  }, []);

  // Load a still into the cache: fetch the original (HEIC/RAW fall back to the
  // preview JPEG) and decode it off-screen. Videos are never cached — each one
  // is mounted in the DOM on its turn (see the frame layers).
  const loadInto = useCallback(
    async (idx: number): Promise<Cached | null> => {
      const hit = cache.current.get(idx);
      if (hit) return hit;
      const a = assetsRef.current[idx];
      if (!a) return null;

      try {
        // On sets that don't auto-apply EXIF orientation (Chromium < 81, i.e.
        // webOS 4.x), an original carrying an orientation tag paints rotated.
        // Only those assets fall back to the preview, which Immich re-encodes
        // upright — everything else keeps full original resolution. The lookup
        // is free: /assets/{id} is already fetched and cached for the caption.
        let bakeRotation = false;
        if (!appliesExifOrientation) {
          bakeRotation = await getAssetOrientation(a.id)
            .then((o) => o !== 1)
            .catch(() => false); // unreachable info: keep today's behaviour
        }
        const src = await loadBlobUrl(
          bakeRotation ? thumbnailUrl(a.id, 'preview') : originalUrl(a.id),
        );
        // Build and fully DECODE the actual <img> element before caching, then
        // reuse THAT element on screen (mounted via ref, like videos). A still
        // is "loaded" only once its real element can paint instantly. Decoding a
        // throwaway Image wasn't enough: the rendered element re-decoded async
        // and the fade reached full opacity over a still-blank layer = black pop.
        let img: HTMLImageElement;
        try {
          img = await decodeStill(src);
        } catch (decodeErr) {
          revoke(src); // undecodable original (e.g. HEIC/RAW) — drop it, try preview
          throw decodeErr;
        }
        await aimAtFaces(img, a.id); // aim the cover crop BEFORE the stage raster
        await fitOnStage(img); // lay out + raster at full-screen before it's eligible
        const e: Cached = { src, img };
        cache.current.set(idx, e);
        return e;
      } catch {
        try {
          const src = await loadBlobUrl(thumbnailUrl(a.id, 'preview'));
          const img = await decodeStill(src); // preview is always a browser-decodable JPEG
          await aimAtFaces(img, a.id);
          await fitOnStage(img);
          const e: Cached = { src, img };
          cache.current.set(idx, e);
          return e;
        } catch {
          return null;
        }
      }
    },
    [fitOnStage],
  );

  // Drop cached items outside the [i-2, i+WINDOW] window. Two behind (not one)
  // so a couple of Left presses land instantly instead of re-fetching originals.
  // Elements still mounted in either crossfade layer are retired until the next
  // frame has replaced them, so rapid switching never tears down a layer
  // mid-fade.
  const evict = useCallback((center: number) => {
    let retiredAny = false;
    for (const [idx, e] of cache.current) {
      if (idx < center - 2 || idx > center + WINDOW) {
        cache.current.delete(idx);
        if (isMountedInLayers(e)) {
          retiredRef.current.push(e);
          retiredAny = true;
        } else {
          teardown(e);
        }
      }
    }
    if (retiredAny) {
      window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = window.setTimeout(flushRetired, 1000);
    }
  }, [flushRetired, isMountedInLayers, teardown]);

  // drop every cached element (used when the play order is rebuilt — cache is
  // keyed by position in `assets`, which the reorder invalidates). Anything
  // still mounted in the crossfade layers is retired instead, so toggling
  // shuffle never blacks out the frame on screen.
  const clearCache = useCallback(() => {
    for (const [, e] of cache.current) {
      if (isMountedInLayers(e)) {
        retiredRef.current.push(e);
      } else {
        teardown(e);
      }
    }
    cache.current.clear();
  }, [isMountedInLayers, teardown]);

  // Keep `order` covering every asset. onNearEnd appends to the live list, so
  // when it grows, tack the new indices on the end (shuffled among themselves
  // when shuffle is on). Existing positions keep their mapping — the cache and
  // current index stay valid, no reload.
  useEffect(() => {
    setOrder((prev) => {
      if (prev.length >= assetsProp.length) return prev;
      const added: number[] = [];
      for (let k = prev.length; k < assetsProp.length; k++) added.push(k);
      if (shuffleRef.current) weightedShuffle(added, (k) => (assetsProp[k]?.isFavorite ? FAV_WEIGHT : 1));
      return [...prev, ...added];
    });
  }, [assetsProp.length]);

  // Toggle shuffle: rebuild the whole order, reset the cache, restart at 0.
  const toggleShuffle = useCallback(() => {
    const next = !shuffleRef.current;
    const ids = assetsProp.map((_, k) => k);
    if (next) weightedShuffle(ids, (k) => (assetsProp[k]?.isFavorite ? FAV_WEIGHT : 1));
    clearCache();
    setShuffle(next);
    setOrder(ids);
    commitI(0);
    onShuffleChange?.(next); // widen the bound: feed randomizes remaining buckets
  }, [assetsProp, clearCache, commitI, onShuffleChange]);

  // An index is navigable only once its media can be shown: a still once its
  // blob is decoded; a video at once — it mounts in the DOM and buffers under
  // the outgoing frame, so there is nothing to wait for.
  const isLoaded = useCallback((idx: number) => {
    const a = assetsRef.current[idx];
    if (!a) return false;
    return a.isVideo || cache.current.has(idx);
  }, []);

  const targetIndex = useCallback((delta: number) => {
    const len = assetsRef.current.length;
    if (len <= 0) return 0;
    const n = iRef.current + delta;
    if (n < 0) return len - 1; // wrap to last
    if (n >= len) return 0; // wrap to first
    return n;
  }, []);

  // Move by delta, but ONLY onto a loaded frame (never a black/unready one).
  // Auto-advance (manual=false): if the target isn't loaded, kick its load and
  // report false so the caller's retry loop polls again. Manual d-pad presses
  // (manual=true) FOLLOW THROUGH instead: remember the intent, show the
  // spinner, and jump as soon as the load lands — a press is never silently
  // dropped (that read as a dead remote on the TV, where an original takes
  // seconds to fetch + decode). A newer press supersedes a pending one.
  const navToken = useRef(0);
  const [navPending, setNavPending] = useState(false);
  const advance = useCallback(
    (delta: number, manual = false) => {
      if (assetsRef.current.length === 0) return false;
      const n = targetIndex(delta);
      navToken.current++; // supersede any pending manual nav
      if (isLoaded(n)) {
        setNavPending(false);
        window.clearTimeout(advanceTimer.current);
        commitI(n);
        return true;
      }
      if (!manual) {
        void loadInto(n);
        return false;
      }
      const token = navToken.current;
      setNavPending(true);
      // stop the auto-advance timer so a dwell tick can't steal this intent
      window.clearTimeout(advanceTimer.current);
      void loadInto(n).then(() => {
        if (navToken.current !== token) return; // a newer press took over
        setNavPending(false);
        if (isLoaded(n)) commitI(n);
        else advanceRef.current(); // unloadable target — resume the show
      });
      return false;
    },
    [commitI, targetIndex, isLoaded, loadInto],
  );

  // Auto-advance: try to step forward; if the next frame isn't loaded yet, keep
  // retrying at a short interval rather than skipping or looping past it.
  const scheduleNext = useCallback(
    (ms: number) => {
      window.clearTimeout(advanceTimer.current);
      if (pausedRef.current) return;
      advanceTimer.current = window.setTimeout(() => {
        if (!advance(1)) scheduleNext(400);
      }, ms);
    },
    [advance],
  );
  advanceRef.current = () => scheduleNext(0);

  const prefetchGeoFor = useCallback((a: Asset) => {
    if (geoCache.current.has(a.id)) return;
    const date = fmtDate(a.createdAt);
    getAssetLocation(a.id)
      .then((r) => {
        const parts = [r.city, r.state, r.country].filter(Boolean) as string[];
        const deduped = parts.filter((p, k) => p !== parts[k - 1]);
        geoCache.current.set(a.id, { loc: deduped.length ? deduped.join(', ') : null, date });
      })
      .catch(() => { geoCache.current.set(a.id, { loc: null, date }); });
  }, []);

  // load + show the current asset, prefetch ahead, evict the rest
  useEffect(() => {
    if (!asset) return;
    let alive = true;
    const key = ++keyRef.current;
    let stallTimer: number | undefined;
    window.clearTimeout(advanceTimer.current);

    if (asset.isVideo) {
      // The clip mounts as a real in-DOM <video> in the incoming layer (see the
      // render map) and buffers underneath the outgoing frame, which keeps
      // covering it until the clip advances. Advance is driven by 'ended'.
      videoReadyRef.current = false;
      showFrame({ key, asset }, true);
      // watchdog: forward auto-advance rides on the 'ended' event, so a clip
      // that never starts OR freezes mid-playback (buffer stall) would hang the
      // show forever ('ended' never fires). Poll the playback position: while
      // playing, if it stops advancing for VIDEO_STALL_MS, skip to the next.
      let lastT = -1;
      let strikes = 0;
      const ticks = Math.max(1, Math.round(VIDEO_STALL_MS / 2000));
      const firstFrameBy = Date.now() + VIDEO_FIRST_FRAME_MS;
      stallTimer = window.setInterval(() => {
        const el = videoElRef.current;
        if (!alive || iRef.current !== i || !el) return;
        if (pausedRef.current) { lastT = -1; return; } // don't skip a paused clip
        // Frame one of a big clip can take a while to fetch + decode; that
        // isn't a stall while data is still arriving. Hold the strikes until
        // the fetch stops or the grace period runs out.
        if (!videoReadyRef.current && Date.now() < firstFrameBy && el.networkState === HTMLMediaElement.NETWORK_LOADING) return;
        const t = el.currentTime || 0;
        if (t > lastT) { lastT = t; strikes = 0; return; }
        if (++strikes >= ticks) { window.clearInterval(stallTimer); scheduleNext(0); }
      }, 2000);
    } else {
      loadInto(i)
        .then((e) => {
          if (!alive) return;
          if (e) {
            showFrame({ key, asset, img: e.img });
            scheduleNext(intervalRef.current); // stills auto-advance on a timer
          } else {
            scheduleNext(500); // unloadable still — skip quickly
          }
        })
        .catch(() => {
          if (!alive) return;
          scheduleNext(500);
        });
    }

    // prefetch: stills only. A video is never prefetched — a second live
    // <video> would hold the TV's only hardware decoder pipeline.
    for (let k = i + 1; k <= i + WINDOW && k < assets.length; k++) {
      void prefetchGeoFor(assets[k]);
      if (!assets[k].isVideo) void loadInto(k);
    }
    evict(i);
    if (onNearEnd && i >= assets.length - 3) onNearEnd();

    return () => {
      alive = false;
      window.clearInterval(stallTimer);
      // the outgoing clip freezes on its last frame while it fades over the next
      // still; showFrame releases it outright when the next item is a clip
      videoElRef.current?.pause();
    };
    // NOTE: keyed on the index and the identity of the asset AT that index —
    // NOT assets.length. onNearEnd appends to the live list, and a length dep
    // re-ran this whole effect at the SAME index: the second showFrame moved
    // the already-visible element into the other layer (appendChild = steal),
    // blacking out the screen. Deterministically hit the same photos (the ones
    // on screen when a bucket load landed). asset?.id covers the one case a
    // re-run IS wanted: assets[i] itself changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i, asset?.id]);

  // track which asset is actually on screen (the frame in the visible layer).
  // A clip counts only once it advances — until then the outgoing frame is the
  // one still covering the screen.
  useEffect(() => {
    const shown = showA ? layers.a : layers.b;
    if (shown && (!shown.asset.isVideo || videoReadyId === shown.asset.id)) setShownAsset(shown.asset);
  }, [layers, showA, videoReadyId]);

  // Reverse-geocode the SHOWN asset and commit place+date together, once BOTH
  // the lookup has resolved AND a short beat (CAPTION_DELAY_MS) has passed since
  // the image was revealed. Keying on the shown asset (not the target index)
  // guarantees the caption never fades in before its image is loaded. Committing
  // the pair as one metaKey means the caption is keyed on its content: identical
  // place+date reuses the DOM node and does NOT re-fade; only a genuine change
  // remounts and fades in.
  useEffect(() => {
    if (!shownAsset) return;
    let alive = true;
    const date = fmtDate(shownAsset.createdAt);

    const cached = geoCache.current.get(shownAsset.id);
    if (cached) {
      // We already know the new meta. Clear the old caption now only when the
      // content is actually changing — same place/date stays visible throughout.
      const newKey = `${cached.loc ?? ''}|${cached.date}`;
      const curKey = `${metaRef.current.loc ?? ''}|${metaRef.current.date}`;
      if (newKey !== curKey) setMeta({ loc: null, date: '' });
      const t = window.setTimeout(() => { if (alive) setMeta(cached); }, CAPTION_DELAY_MS);
      return () => { alive = false; window.clearTimeout(t); };
    }

    // Not pre-geocoded yet — clear immediately (unknown whether same or different)
    // and run the lookup now, caching the result for future transitions.
    setMeta({ loc: null, date: '' });
    let loc: string | null = null;
    let resolved = false;
    let delayed = false;
    const commit = () => {
      if (alive && resolved && delayed) {
        const result = { loc, date };
        geoCache.current.set(shownAsset.id, result);
        setMeta(result);
      }
    };
    const t = window.setTimeout(() => { delayed = true; commit(); }, CAPTION_DELAY_MS);
    getAssetLocation(shownAsset.id)
      .then((r) => {
        const parts = [r.city, r.state, r.country].filter(Boolean) as string[];
        const deduped = parts.filter((p, k) => p !== parts[k - 1]);
        loc = deduped.length ? deduped.join(', ') : null;
      })
      .catch(() => { loc = null; })
      .finally(() => { resolved = true; commit(); });
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [shownAsset?.id]);

  // release everything held when the player unmounts
  useEffect(() => {
    return () => {
      window.clearTimeout(advanceTimer.current);
      window.clearTimeout(hideTimer.current);
      window.clearTimeout(pillTimer.current);
      window.clearTimeout(retireTimerRef.current);
      for (const e of cache.current.values()) teardown(e);
      cache.current.clear();
      for (const e of retiredRef.current) teardown(e);
      retiredRef.current = [];
      releaseVideo();
    };
  }, [releaseVideo, teardown]);

  // pause/resume: stop the timer + current video, or resume playback/rotation
  useEffect(() => {
    if (paused) {
      window.clearTimeout(advanceTimer.current);
      videoElRef.current?.pause();
    } else if (assetsRef.current[iRef.current]?.isVideo) {
      if (videoElRef.current) playEl(videoElRef.current);
    } else if (cache.current.has(iRef.current)) {
      scheduleNext(intervalRef.current); // not while the frame is still loading
    }
  }, [paused, scheduleNext, playEl]);

  // changing the speed while a still is showing restarts its timer at the new rate
  useEffect(() => {
    if (paused) return;
    if (!assets[iRef.current]?.isVideo) scheduleNext(intervalMs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs]);

  const poke = useCallback(() => {
    setOverlay(true);
    window.clearTimeout(hideTimer.current);
    if (focusBarRef.current) {
      // focused but idle: after a longer window, hide the bar AND drop focus
      hideTimer.current = window.setTimeout(() => {
        setFocusBar(false);
        focusBarRef.current = false;
        (document.activeElement as HTMLElement | null)?.blur();
        setOverlay(false);
      }, BAR_IDLE_MS);
      return;
    }
    hideTimer.current = window.setTimeout(() => setOverlay(false), HIDE_MS);
  }, []);

  // Walk a live list of buttons, wrapping at both ends, moving focus by `delta`.
  const walk = (btns: HTMLButtonElement[], delta: number) => {
    if (!btns.length) return;
    const cur = btns.indexOf(document.activeElement as HTMLButtonElement);
    const next = cur < 0 ? 0 : (cur + delta + btns.length) % btns.length;
    btns[next].focus();
  };
  // bottom-row buttons (genre pills live in a popover ABOVE, walked separately)
  const barBtns = () =>
    Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []).filter(
      (b) => !b.closest('.wp-genres'),
    );
  const genreBtns = () =>
    Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>('.wp-genres button') ?? []);
  // Move d-pad focus among the option-bar buttons (live query — the button set
  // changes with mode and whether music is on). Wraps at both ends.
  const focusBarBtn = useCallback((delta: number) => walk(barBtns(), delta), []);
  const focusGenreBtn = useCallback((delta: number) => walk(genreBtns(), delta), []);
  const focusMusicBtn = useCallback(() => {
    barRef.current
      ?.querySelector<HTMLButtonElement>('button[title="Background music"]')
      ?.focus();
  }, []);

  const enterBar = useCallback(() => {
    setFocusBar(true);
    focusBarRef.current = true; // sync: poke() below arms the focused-idle timer
    setOverlay(true);
    // focus the first button after the overlay has painted
    requestAnimationFrame(() => focusBarBtn(1));
    poke(); // arm the 8s idle-hide (resets on every subsequent key)
  }, [focusBarBtn, poke]);

  const leaveBar = useCallback(() => {
    setFocusBar(false);
    focusBarRef.current = false; // sync: poke() below reads the ref, not state
    (document.activeElement as HTMLElement | null)?.blur();
    poke();
  }, [poke]);

  const flashPill = useCallback((mode: 'paused' | 'playing') => {
    setPill(mode);
    window.clearTimeout(pillTimer.current);
    pillTimer.current = window.setTimeout(() => setPill('none'), 1400);
  }, []);

  // --- background music ---
  const loadGenre = useCallback(async (tag: string) => {
    const st = await fetchStations(tag);
    setStations(st);
    setStIdx(0);
  }, []);

  const toggleMusic = useCallback(async () => {
    poke();
    if (musicOn) {
      setMusicOn(false);
      return;
    }
    setMusicOn(true);
    if (stations.length === 0) await loadGenre(genre);
  }, [musicOn, stations.length, genre, loadGenre, poke]);

  const selectGenre = useCallback(
    (tag: string) => {
      poke();
      if (tag === genre) return;
      setGenre(tag);
      if (musicOn) void loadGenre(tag);
    },
    [genre, musicOn, loadGenre, poke],
  );

  const nextStation = useCallback(() => {
    poke();
    setStIdx((n) => (stations.length ? (n + 1) % stations.length : 0));
  }, [stations.length, poke]);

  // drive the <audio> element from music state / selected station
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    if (musicOn && stations[stIdx]) {
      if (a.src !== stations[stIdx].url) a.src = stations[stIdx].url;
      void a.play().catch(() => {});
    } else {
      a.pause();
    }
  }, [musicOn, stIdx, stations]);

  // stop music when the player closes
  useEffect(() => () => audioRef.current?.pause(), []);
  // cancel a pending fade kick-off when the player closes
  useEffect(() => () => window.cancelAnimationFrame(fadeRaf.current), []);

  // show the overlay briefly at start; afterwards it appears only on interaction
  // (key / pointer), never on an automatic photo change
  useEffect(() => {
    poke();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // own key listener (the shell's remote handler is disabled while we're up)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const code = e.keyCode;
      poke();
      const dir = dirFromKey(code);

      // options bar has focus. Two rows: the bottom button row, and the genre
      // popover ABOVE the music button. Up from the music button climbs into the
      // genres; Down drops back; Down again (from the bottom row) exits the bar.
      if (focusBarRef.current) {
        const active = document.activeElement as HTMLElement | null;
        const inGenres = !!active?.closest('.wp-genres');
        if (inGenres) {
          if (dir === 'left') {
            e.preventDefault();
            focusGenreBtn(-1);
          } else if (dir === 'right') {
            e.preventDefault();
            focusGenreBtn(1);
          } else if (dir === 'down' || isBack(code)) {
            e.preventDefault();
            focusMusicBtn();
          } else if (code === Key.Enter) {
            e.preventDefault();
            active?.click();
          }
          return;
        }
        if (dir === 'left') {
          e.preventDefault();
          focusBarBtn(-1);
        } else if (dir === 'right') {
          e.preventDefault();
          focusBarBtn(1);
        } else if (dir === 'up') {
          // on any music control (toggle or next-station) with the genre popover
          // open: climb into it
          e.preventDefault();
          if (active?.closest('.wp-music') && genreBtns().length) focusGenreBtn(1);
        } else if (dir === 'down' || isBack(code)) {
          e.preventDefault();
          leaveBar();
        } else if (code === Key.Enter) {
          e.preventDefault();
          active?.click();
        }
        return;
      }

      if (isBack(code)) {
        e.preventDefault();
        onExit();
        return;
      }
      if (dir === 'up') {
        e.preventDefault();
        enterBar(); // raise + focus the options bar
      } else if (dir === 'left') {
        e.preventDefault();
        advance(-1, true); // follows through once the previous frame loads
      } else if (dir === 'right') {
        e.preventDefault();
        advance(1, true); // follows through once the next frame loads
      } else if (code === Key.Enter || code === Key.PlayPause) {
        e.preventDefault();
        setPaused((p) => {
          const next = !p;
          flashPill(next ? 'paused' : 'playing');
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [advance, onExit, poke, flashPill, enterBar, leaveBar, focusBarBtn, focusGenreBtn, focusMusicBtn]);

  if (!asset) return null;

  // spinner: current video not yet advancing, or a manual d-pad nav waiting on
  // its target frame to load (the press is acknowledged, not dropped)
  const buffering = (!!asset.isVideo && videoReadyId !== asset.id) || navPending;
  // key on the caption CONTENT so it only re-animates when the text changes
  // (consecutive shots from the same place/day won't re-trigger the animation)
  const metaKey = `${meta.loc ?? ''}|${meta.date}`;

  // Mount a frame's pre-decoded <img> into its persistent crossfade layer. The
  // element is reparented, never recreated, so it never re-decodes or flashes
  // black. A video frame renders a real <video> child instead (below).
  const mountStill = (node: HTMLDivElement | null, f: Frame | null) => {
    if (!node) return;
    const want = f?.img || null;
    const have = node.querySelector('img');
    if (have === want) return;
    if (have) have.remove(); // detach the prior still (still cached)
    if (want) node.appendChild(want);
  };

  // Portal to <body>: rendered inside the shell's .view-enter, whose lingering
  // transform (animation ... both) would otherwise trap position:fixed inside
  // the content box, leaving the sidebar visible instead of a true fullscreen.
  return createPortal(
    <div class={'wp-player ' + (overlay ? 'show-ui' : '')} onMouseMove={poke}>
      {/* off-screen full-screen stage: stills are laid out + rastered here at
          display size before they're shown, then reparented into a frame layer */}
      <div class="wp-stage" ref={stageRef} />
      {(['a', 'b'] as const).map((slot) => {
        const f = layers[slot];
        const on = (slot === 'a') === showA; // this layer is the current one
        // Crossfade = fade the OUTGOING layer OUT, never the incoming one IN.
        // The current frame snaps to opacity 1 underneath (z1, no transition);
        // the previous frame sits opaque on top (z2) until `fading` flips (two
        // painted frames later), then transitions 1->0 to reveal it. A 0->1
        // fade-in is unreliable on webOS Cr79: a layer parked at opacity 0 may
        // never be rastered, so the transition has no painted start state and
        // snaps. The outgoing layer has been on screen for seconds — its 1->0
        // always animates, and delaying its start keeps the incoming frame's
        // raster stall from eating the transition window. Inline styles, not
        // classes, so each layer's opacity/z-index/transition commit atomically.
        return (
          <div
            key={slot}
            class="wp-frame"
            style={
              on
                ? { opacity: 1, zIndex: 1, transition: 'none' }
                : fading
                  ? { opacity: 0, zIndex: 2, transition: 'opacity 0.9s ease' }
                  : { opacity: 1, zIndex: 2, transition: 'none' }
            }
            ref={(node) => mountStill(node, f)}
          >
            {/* A clip is a real in-DOM <video>, like the viewer's. showFrame
                releases the previous one before this mounts; the guards keep an
                event from a released element off the show. */}
            {f?.asset.isVideo && (
              <video
                key={f.key}
                ref={attachVideo}
                src={videoStreamUrl(f.asset.id)}
                autoPlay={!paused}
                playsInline
                muted={mode !== 'videos'}
                preload="auto"
                // never a non-center objectPosition: it breaks webOS's hardware
                // hole-punch and the video renders black
                style={{ objectFit: 'cover', objectPosition: '50% 50%' }}
                onTimeUpdate={(e) => {
                  if (e.currentTarget === videoElRef.current && e.currentTarget.currentTime > 0) markVideoReady(f.asset.id);
                }}
                onLoadedData={(e) => {
                  if (e.currentTarget === videoElRef.current && pausedRef.current) markVideoReady(f.asset.id);
                }}
                onCanPlay={(e) => {
                  if (e.currentTarget === videoElRef.current && !pausedRef.current) playEl(e.currentTarget);
                }}
                onWaiting={(e) => {
                  if (e.currentTarget === videoElRef.current && !pausedRef.current) playEl(e.currentTarget);
                }}
                onEnded={(e) => {
                  if (e.currentTarget === videoElRef.current) advanceRef.current();
                }}
                onError={(e) => {
                  if (e.currentTarget === videoElRef.current) advanceRef.current();
                }}
              />
            )}
          </div>
        );
      })}

      {buffering && (
        <div class="wp-player-spin">
          <div class="fs-spinner" />
        </div>
      )}

      {/* bottom-left caption, animates in fresh for each wallpaper (keyed by id) */}
      {meta.date && (
        <div class="wp-player-meta" key={metaKey}>
          {meta.loc && <div class="wp-player-loc">{meta.loc}</div>}
          {meta.date && <div class="wp-player-date">{meta.date}</div>}
        </div>
      )}

      <div class="wp-player-ui">
        <div class={'wp-player-top' + (focusBar ? ' bar-focus' : '')} ref={barRef}>
          {pill !== 'none' && (
            <span class="wp-player-pill">
              <Icon name={pill === 'paused' ? 'pause' : 'play'} size={22} />
              {pill === 'paused' ? 'Paused' : 'Playing'}
            </span>
          )}
          {mode === 'photos' && <div
            class="wp-music"
            onFocus={() => setMusicFocus(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMusicFocus(false);
            }}
          >
            {musicOn && musicFocus && (
              <div class="wp-genres wp-speed">
                {GENRES.map((g) => (
                  <button
                    key={g.tag}
                    class={'wp-speed-btn' + (g.tag === genre ? ' active' : '')}
                    onClick={() => selectGenre(g.tag)}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            )}
            {musicOn && stations[stIdx] && (
              <span class="wp-music-name">{stations[stIdx].name}</span>
            )}
            {musicOn && stations.length > 1 && (
              <button class="wp-icon-btn" onClick={nextStation} title="Next station">
                <Icon name="skipNext" size={22} />
              </button>
            )}
            <button
              class={'wp-icon-btn' + (musicOn ? ' active' : '')}
              onClick={toggleMusic}
              title="Background music"
            >
              <Icon name="music" size={22} />
            </button>
          </div>}
          {mode === 'photos' && (
            <div class="wp-speed">
              {SPEEDS.map((s) => (
                <button
                  key={s.ms}
                  class={'wp-speed-btn' + (s.ms === intervalMs ? ' active' : '')}
                  onClick={() => { setIntervalMs(s.ms); poke(); }}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <button
            class={'wp-icon-btn' + (mode === 'videos' ? ' wp-shuffle' : '') + (shuffle ? ' active' : '')}
            onClick={() => { toggleShuffle(); poke(); }}
            title="Shuffle"
          >
            <Icon name="shuffle" size={22} />
          </button>
        </div>
        {mode === 'photos' && <audio
          ref={audioRef}
          onError={nextStation}
          // a muted video can still steal audio focus on webOS and pause the
          // stream — resume it if music is meant to be on
          onPause={() => {
            if (musicOnRef.current) {
              window.setTimeout(() => {
                if (musicOnRef.current) void audioRef.current?.play().catch(() => {});
              }, 400);
            }
          }}
        />}
      </div>
    </div>,
    document.body,
  );
}

// Build an <img> element and fully decode its bitmap off-screen, resolving with
// the SAME element once it's ready to paint. The caller caches and mounts this
// exact element, so it never re-decodes on screen. A decode REJECTION is
// propagated (not swallowed): the byte fetch can succeed while the format is
// undecodable on the TV (HEIC/RAW original), and the caller must fall back to
// the preview JPEG rather than cache a broken element that renders black.
function decodeStill(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  if (!img.decode) return Promise.resolve(img); // can't verify — assume paintable
  return img.decode().then(() => img);
}

// Weighted shuffle (Efraimidis-Spirakis): each item gets key = rand^(1/weight),
// sorted descending -> a uniform random permutation biased so heavier items tend
// earlier / appear more (the same weighted-sampling trick Apple/Google Photos use
// to favor "good" shots). Weight 1 is the neutral baseline. In-place on `a`.
const FAV_WEIGHT = 4; // a favorite is ~4x as likely to land early as a plain shot
function weightedShuffle<T>(a: T[], weight: (item: T) => number): void {
  const key = new Map<T, number>();
  for (const item of a) {
    const w = Math.max(1e-6, weight(item));
    // rand in (0,1]; ^(1/w) — larger w pushes the key toward 1 (sorts earlier)
    key.set(item, Math.pow(Math.random() || 1e-9, 1 / w));
  }
  a.sort((x, y) => key.get(y)! - key.get(x)!);
}

function fmtDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}
