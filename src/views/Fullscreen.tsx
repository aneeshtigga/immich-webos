import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useState, useRef, useCallback } from 'preact/hooks';
import { Asset } from '../api/assets';
import { loadThumb } from '../api/media';
import { getPreview, peekPreview, pinPreview, prefetchPreviews } from '../api/previewCache';
import { videoStreamUrl, originalStreamUrl, getAssetLocation, getAssetDetails, AssetDetails, trashAsset, setAssetFavorite, isAssetOwner, isPermissionError, describeError } from '../api/client';
import { Key, isBack, dirFromKey } from '../nav/keys';
import { Icon } from '../components/Icon';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  getLivePlay,
  setLivePlay,
  getVideoQuality,
  setVideoQuality,
  getOverlayHidden,
} from '../settings';

interface Props {
  assets: Asset[];
  index: number;
  // reports the photo being viewed at close time (id + index) so the grid can
  // restore focus to it, or to the nearest surviving tile when it's gone (the
  // user may have paged left/right, or unfavorited it out of Favorites).
  onClose: (assetId: string | undefined, index: number) => void;
  // called when within 5 of the last loaded asset, so the grid can prefetch the next bucket
  onNearEnd?: () => void;
  onAssetDeleted?: (id: string) => void;
  onAssetFavoriteChange?: (id: string, isFavorite: boolean) => void;
}

type Quality = 'transcoded' | 'original';
const SEEK_STEP = 10; // seconds
const HIDE_MS = 5000;
const ZOOM_STEP = 1.2; // scale multiplier per scroll-wheel tick
const MAX_ZOOM = 6;
const PAN_KEY_STEP = 120; // px the d-pad nudges a zoomed photo

// Keep a zoomed photo's pan within bounds so it can't be dragged fully off
// screen: at scale z the image overhangs the viewport by (z-1) on each axis,
// so the max offset is half of that overhang.
function clampPan(x: number, y: number, z: number): { x: number; y: number } {
  const maxX = ((z - 1) * window.innerWidth) / 2;
  const maxY = ((z - 1) * window.innerHeight) / 2;
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y)),
  };
}

// Unified fullscreen viewer for photos and videos with an auto-hiding overlay.
//
// Photos: arrow keys go to previous/next media. Loads the 'preview' JPEG so
// HEIC/RAW render (browser never sees raw bytes).
//
// Videos: autoplay on open. While PLAYING, left/right seek -/+10s; while
// PAUSED, left/right move to previous/next media. Enter/OK toggles play-pause.
// Overlay (back, prev/next arrows, seek bar, quality) hides during playback and
// reappears when paused or on any remote activity. A top-right button switches
// between the transcoded stream and the original file, preserving position.
//
// On-screen buttons are clickable with the LG magic-remote pointer; the d-pad
// keeps fixed media semantics rather than moving focus between buttons. The
// coloured remote keys act on the photo: Yellow (or F) favorites it, Red (or
// Delete) moves it to trash, and the info key (or I) opens its details.
export function Fullscreen({ assets: assetsProp, index, onClose, onNearEnd, onAssetDeleted, onAssetFavoriteChange }: Props) {
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  // The cursor is the id of the photo on screen, not an index: the grid
  // underneath drops and restores assets (an unfavorite in Favorites removes it
  // there), and the photo on screen must not move with the list.
  const [curId, setCurId] = useState<string | undefined>(assetsProp[index]?.id);
  const heldRef = useRef<Asset | undefined>(assetsProp[index]);
  const heldIndexRef = useRef(index);
  const visible = assetsProp.filter((a) => !deletedIds.has(a.id));
  // Immich's viewer keeps its own cursor, so an asset the timeline no longer
  // holds stays on screen — a misclicked unfavorite can be undone right here.
  // Hold it at the spot it occupied until the user pages away from it.
  let assets = visible;
  let i = visible.findIndex((a) => a.id === curId);
  const held = heldRef.current;
  if (i < 0 && held && held.id === curId && !deletedIds.has(held.id)) {
    i = Math.min(heldIndexRef.current, visible.length);
    assets = [...visible.slice(0, i), held, ...visible.slice(i)];
  }
  if (i < 0) i = Math.min(heldIndexRef.current, Math.max(0, assets.length - 1));
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const iRef = useRef(i);
  iRef.current = i;
  const [favoriteOverrides, setFavoriteOverrides] = useState<Record<string, boolean>>({});
  const favoriteOverridesRef = useRef(favoriteOverrides);
  favoriteOverridesRef.current = favoriteOverrides;
  const favInFlightRef = useRef<Set<string>>(new Set());
  const [infoOpen, setInfoOpen] = useState(false);
  const infoOpenRef = useRef(false);
  infoOpenRef.current = infoOpen;
  const infoCloseRef = useRef<HTMLButtonElement>(null);
  const [details, setDetails] = useState<AssetDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Asset | null>(null);
  const deleteTargetRef = useRef<Asset | null>(null);
  deleteTargetRef.current = deleteTarget;
  const [deleting, setDeleting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [imgReady, setImgReady] = useState(false);
  const [thumbSrc, setThumbSrc] = useState<string | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [paused, setPaused] = useState(true);
  const [progress, setProgress] = useState({ cur: 0, dur: 0, buffered: 0 });
  // remembered across assets and restarts (see settings.getVideoQuality)
  const [quality, setQuality] = useState<Quality>(getVideoQuality);
  // When the user has toggled "hide overlay" in the grid header, the viewer
  // opens with its chrome hidden and never auto-shows it (poke below no-ops the
  // show). Read once at open; nav/back still work via the remote regardless.
  const overlayHidden = useRef(getOverlayHidden()).current;
  const [overlay, setOverlay] = useState(!overlayHidden);
  const [videoErr, setVideoErr] = useState(false);
  const [buffering, setBuffering] = useState(false);
  // Live Photo: motionOn keeps the clip mounted; motionVisible drives its
  // opacity. The clip mounts transparent (still shows through), fades IN only
  // once it has a decoded frame (no black buffering flash), and fades OUT when
  // it ends before unmounting.
  const [motionOn, setMotionOn] = useState(false);
  const [motionVisible, setMotionVisible] = useState(false);
  const motionFadeTimer = useRef<number | undefined>(undefined);
  // Persisted "live play" preference: whether Live Photos autoplay their motion.
  // Off by default; toggled with OK/Enter and remembered across app restarts.
  const [livePlay, setLivePlayState] = useState(getLivePlay);
  const livePlayRef = useRef(livePlay);
  livePlayRef.current = livePlay;

  const videoRef = useRef<HTMLVideoElement>(null);
  const motionRef = useRef<HTMLVideoElement>(null);
  // direction of the last step (+1 next, -1 previous), so prefetch runs ahead
  const dirRef = useRef(1);
  const hideTimer = useRef<number | undefined>(undefined);
  const resumeAt = useRef(0); // remember position across quality switch
  const seekRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const nearEndFiredRef = useRef(0);

  // ---- photo zoom (magic-remote scroll wheel) ----
  // zoom scales the still; pan offsets it (px). Both reset per photo. zoomRef
  // mirrors zoom so the keydown/pointer handlers read it without re-subscribing.
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const panDragRef = useRef({ on: false, x: 0, y: 0 });

  const asset = assets[i];
  if (asset) {
    heldRef.current = asset;
    heldIndexRef.current = i;
  }
  const isVideo = !!asset?.isVideo;
  // A still that carries a paired motion clip is a Live Photo.
  const livePhotoId = asset && !isVideo ? asset.livePhotoVideoId ?? null : null;

  // On opening a Live Photo, autoplay its motion only if live play is enabled;
  // clear it for plain photos, videos, or when the preference is off. Reads the
  // preference via a ref so toggling it doesn't re-run this (the toggle handler
  // applies the change to the current photo itself).
  // Whether the motion clip should be showing right now. The clip's timeupdate
  // handler reveals it (fades the still out) on its first frame; without this
  // guard a first frame that lands just after OK turned live play off would
  // re-reveal a clip that is about to unmount, leaving the still at opacity 0
  // over nothing: a black, frozen screen until the next key.
  const motionWantedRef = useRef(false);

  useEffect(() => {
    window.clearTimeout(motionFadeTimer.current);
    setMotionVisible(false);
    motionWantedRef.current = !!livePhotoId && livePlayRef.current;
    setMotionOn(motionWantedRef.current);
  }, [asset?.id, livePhotoId]);

  // Fade the motion clip out (revealing the still beneath) rather than cutting.
  const MOTION_FADE_MS = 600; // must match .fs-img opacity transition in CSS
  const endMotion = useCallback(() => {
    motionWantedRef.current = false;
    setMotionVisible(false);
    window.clearTimeout(motionFadeTimer.current);
    motionFadeTimer.current = window.setTimeout(() => setMotionOn(false), MOTION_FADE_MS);
  }, []);
  const replayMotion = useCallback(() => {
    window.clearTimeout(motionFadeTimer.current);
    motionWantedRef.current = true;
    setMotionVisible(false); // stays transparent until the first frame decodes
    setMotionOn(true);
  }, []);
  // OK/Enter toggles the persisted live-play preference AND applies it to the
  // photo on screen: turning it on plays the current Live Photo's motion,
  // turning it off stops it. The choice sticks for future photos and restarts.
  const toggleLivePlay = useCallback(() => {
    setLivePlayState((prev) => {
      const next = !prev;
      setLivePlay(next);
      if (next) replayMotion();
      else endMotion();
      return next;
    });
  }, [replayMotion, endMotion]);
  useEffect(() => () => window.clearTimeout(motionFadeTimer.current), []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const toggleFavorite = useCallback(async () => {
    const target = assetsRef.current[iRef.current];
    if (!target || favInFlightRef.current.has(target.id)) return;
    if (!isAssetOwner(target)) {
      flashToast('Shared photo — only the owner can favorite');
      return;
    }
    const prev = favoriteOverridesRef.current[target.id] ?? !!target.isFavorite;
    const next = !prev;
    favInFlightRef.current.add(target.id);
    setFavoriteOverrides((m) => ({ ...m, [target.id]: next }));
    onAssetFavoriteChange?.(target.id, next);
    flashToast(next ? 'Added to favorites' : 'Removed from favorites');
    try {
      await setAssetFavorite(target.id, next);
    } catch (e) {
      setFavoriteOverrides((m) => ({ ...m, [target.id]: prev }));
      onAssetFavoriteChange?.(target.id, prev);
      flashToast(
        isPermissionError(e)
          ? "Can't favorite (check permissions)"
          : `Couldn't update favorite (${describeError(e)})`,
      );
    } finally {
      favInFlightRef.current.delete(target.id);
    }
  }, [flashToast, onAssetFavoriteChange]);

  const closeInfo = useCallback(() => {
    if (infoCloseRef.current && document.activeElement === infoCloseRef.current) {
      infoCloseRef.current.blur();
    }
    setInfoOpen(false);
  }, []);

  const requestDelete = useCallback(() => {
    if (deleteTargetRef.current) return;
    const target = assetsRef.current[iRef.current];
    if (!target) return;
    if (!isAssetOwner(target)) {
      flashToast('Shared photo — only the owner can delete');
      return;
    }
    if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
    setDeleteTarget(target);
  }, [flashToast]);

  // fire onNearEnd when within 5 of the end so the grid prefetches the next bucket
  useEffect(() => {
    if (!onNearEnd) return;
    if (assets.length - i <= 5 && assets.length !== nearEndFiredRef.current) {
      nearEndFiredRef.current = assets.length;
      onNearEnd();
    }
  }, [i, assets.length, onNearEnd]);

  // ---- overlay auto-hide ----
  const poke = useCallback(
    (forceShow = true) => {
      // Overlay-hidden mode: keep it hidden, never show or arm the timer.
      if (overlayHidden) {
        setOverlay(false);
        return;
      }
      if (forceShow) setOverlay(true);
      window.clearTimeout(hideTimer.current);
      // auto-hide after inactivity for both photos and videos; any interaction
      // (pointer move, key, seek) re-shows it and restarts the countdown.
      hideTimer.current = window.setTimeout(() => setOverlay(false), HIDE_MS);
    },
    [overlayHidden],
  );

  useEffect(() => {
    poke(true);
    return () => window.clearTimeout(hideTimer.current);
  }, [i, paused, poke]);

  // ---- thumbnail placeholder (shown while preview loads) ----
  // loadThumb is a cache-hit for any asset the grid already rendered, so this
  // resolves on the next microtask and the placeholder appears instantly.
  useEffect(() => {
    if (!asset || asset.isVideo) {
      setThumbSrc(null);
      return;
    }
    let alive = true;
    loadThumb(asset.id).then((url) => { if (alive) setThumbSrc(url); }).catch(() => {});
    return () => { alive = false; };
  }, [asset?.id]);

  // ---- location tag ----
  useEffect(() => {
    if (!asset) { setLocation(null); return; }
    let alive = true;
    getAssetLocation(asset.id)
      .then((loc) => {
        if (!alive) return;
        const parts = [loc.city, loc.state, loc.country].filter(Boolean) as string[];
        const deduped = parts.filter((p, i) => p !== parts[i - 1]);
        setLocation(deduped.length ? deduped.join(', ') : null);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [asset?.id]);

  // ---- EXIF / asset details drawer ----
  useEffect(() => {
    if (!infoOpen || !asset) return;
    let alive = true;
    setDetails(null);
    setDetailsLoading(true);
    getAssetDetails(asset.id)
      .then((d) => {
        if (alive) setDetails(d);
      })
      .catch(() => {
        if (alive) setDetails(null);
      })
      .finally(() => {
        if (alive) setDetailsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [infoOpen, asset?.id]);

  // ---- photo loading (preview JPEG, via previewCache) ----
  // Layout effect so a cached, already-decoded preview is set before the first
  // paint of the new index: the photo appears in the same frame as the key
  // press instead of flashing the placeholder first.
  useLayoutEffect(() => {
    if (!asset || asset.isVideo) {
      pinPreview(null);
      setImgSrc(null);
      setImgReady(false);
      return;
    }
    pinPreview(asset.id);
    const cached = peekPreview(asset.id);
    if (cached) {
      setImgSrc(cached);
      setImgReady(true);
      return;
    }
    let alive = true;
    setImgSrc(null);
    setImgReady(false);
    // resolves after decode, so swapping it in never stalls a frame on decode
    getPreview(asset.id)
      .then((url) => {
        if (alive) setImgSrc(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [asset?.id]);

  // Once the photo on screen is up, fetch + decode its neighbours: the next one
  // in the direction of travel first, then the one behind, then one further on.
  useEffect(() => {
    if (isVideo || !imgReady) return;
    const d = dirRef.current;
    const ids = [i + d, i - d, i + 2 * d]
      .filter((n) => n >= 0 && n < assets.length)
      .map((n) => assets[n])
      .filter((a) => a && !a.isVideo)
      .map((a) => a.id);
    prefetchPreviews(ids);
  }, [i, imgReady, isVideo, assets]);

  useEffect(() => () => pinPreview(null), []);

  // reset per-asset video state (quality is intentionally NOT reset — it carries
  // over to every video and persists across restarts)
  useEffect(() => {
    setVideoErr(false);
    setProgress({ cur: 0, dur: 0, buffered: 0 });
    resumeAt.current = 0;
    setPaused(!isVideo); // videos start in playing intent (autoplay)
    setBuffering(isVideo); // a fresh video is loading until it can play
  }, [asset?.id, isVideo]);

  // switching quality reloads a different source — show the spinner again
  useEffect(() => {
    if (isVideo) setBuffering(true);
  }, [quality, isVideo]);

  // Reads the list and cursor from refs so its identity stays stable — the
  // key-handler effect below tears down and re-attaches whenever `go` changes.
  const go = useCallback(
    (delta: number) => {
      const list = assetsRef.current;
      const n = iRef.current + delta;
      if (n < 0 || n >= list.length) return;
      dirRef.current = delta >= 0 ? 1 : -1;
      setCurId(list[n].id);
    },
    [],
  );

  const updateProgress = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    let buffered = 0;
    try {
      for (let k = 0; k < v.buffered.length; k++) {
        const start = v.buffered.start(k);
        const end = v.buffered.end(k);
        if (v.currentTime >= start && v.currentTime <= end) {
          buffered = end;
          break;
        }
      }
    } catch {
    }
    setProgress({ cur: v.currentTime, dur: v.duration || 0, buffered });
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.paused ? v.play() : v.pause();
  }, []);

  const seek = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 1e9, v.currentTime + delta));
    updateProgress();
  }, [updateProgress]);

  // Pointer scrubbing on the seek bar — works for PC mouse and the LG
  // magic-remote pointer (both emit pointer events). Maps the x position within
  // the bar to a fraction of duration. Used for a single click (jump) and for
  // drag (scrub): pointermove updates while a drag is active.
  const seekToClientX = useCallback((clientX: number) => {
    const v = videoRef.current;
    const bar = seekRef.current;
    if (!v || !bar || !v.duration) return;
    const rect = bar.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    v.currentTime = frac * v.duration;
    updateProgress();
  }, [updateProgress]);

  const onSeekDown = useCallback(
    (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      draggingRef.current = true;
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      seekToClientX(e.clientX);
      poke(true);
    },
    [seekToClientX, poke],
  );

  const onSeekMove = useCallback(
    (e: PointerEvent) => {
      if (!draggingRef.current) return;
      seekToClientX(e.clientX);
      poke(true);
    },
    [seekToClientX, poke],
  );

  const onSeekUp = useCallback((e: PointerEvent) => {
    draggingRef.current = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }, []);

  const cycleQuality = useCallback(() => {
    const v = videoRef.current;
    resumeAt.current = v?.currentTime || 0;
    setQuality((q) => {
      const next: Quality = q === 'transcoded' ? 'original' : 'transcoded';
      setVideoQuality(next); // remember for later videos + app restarts
      return next;
    });
    setVideoErr(false);
  }, []);

  // reset zoom when the photo changes
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [asset?.id]);

  const zoomBy = useCallback((inward: boolean) => {
    const z = zoomRef.current;
    const next = Math.min(MAX_ZOOM, Math.max(1, inward ? z * ZOOM_STEP : z / ZOOM_STEP));
    setZoom(next);
    setPan((p) => (next <= 1.001 ? { x: 0, y: 0 } : clampPan(p.x, p.y, next)));
  }, []);

  // Scroll wheel (LG magic remote / mouse) zooms the still. Photos only.
  const onWheel = useCallback(
    (e: WheelEvent) => {
      if (isVideo) return;
      e.preventDefault();
      poke(true);
      zoomBy(e.deltaY < 0);
    },
    [isVideo, poke, zoomBy],
  );

  // Pointer drag pans a zoomed photo (magic-remote pointer / mouse). Handlers
  // sit on the .fs root and fire via bubbling, so overlay buttons still click.
  const onImgDown = useCallback(
    (e: PointerEvent) => {
      if (isVideo || zoomRef.current <= 1) return;
      e.preventDefault();
      panDragRef.current = { on: true, x: e.clientX, y: e.clientY };
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      poke(true);
    },
    [isVideo, poke],
  );
  const onImgMove = useCallback(
    (e: PointerEvent) => {
      if (!panDragRef.current.on) return;
      const dx = e.clientX - panDragRef.current.x;
      const dy = e.clientY - panDragRef.current.y;
      panDragRef.current.x = e.clientX;
      panDragRef.current.y = e.clientY;
      setPan((p) => clampPan(p.x + dx, p.y + dy, zoomRef.current));
      poke(true);
    },
    [poke],
  );
  const onImgUp = useCallback((e: PointerEvent) => {
    panDragRef.current.on = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }, []);

  // ---- key handling: fixed media semantics ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (deleteTargetRef.current) return; // the confirm dialog owns the keys
      const code = e.keyCode;
      poke(true);

      if (isBack(code)) {
        e.preventDefault();
        if (infoOpenRef.current) {
          closeInfo();
          return;
        }
        onClose(assetsRef.current[iRef.current]?.id, iRef.current);
        return;
      }

      if (code === Key.Info || (code === 73 && !e.ctrlKey && !e.metaKey && !e.altKey)) {
        e.preventDefault();
        if (infoOpenRef.current) closeInfo();
        else setInfoOpen(true);
        return;
      }

      if (
        (code === Key.Yellow || (code === 70 && !e.ctrlKey && !e.metaKey && !e.altKey)) &&
        zoomRef.current === 1
      ) {
        e.preventDefault();
        void toggleFavorite();
        return;
      }

      if ((code === Key.Red || code === Key.Delete) && zoomRef.current === 1) {
        e.preventDefault();
        requestDelete();
        return;
      }

      const dir = dirFromKey(code);

      // the drawer's close button has focus: OK dismisses the drawer instead of
      // reaching the media controls underneath
      if (infoOpenRef.current && code === Key.Enter) {
        e.preventDefault();
        closeInfo();
        return;
      }

      if (isVideo) {
        if (code === Key.Enter || code === Key.PlayPause) {
          e.preventDefault();
          togglePlay();
        } else if (code === Key.Play) {
          e.preventDefault();
          videoRef.current?.play();
        } else if (code === Key.Pause) {
          e.preventDefault();
          videoRef.current?.pause();
        } else if (code === Key.FastForward) {
          e.preventDefault();
          seek(SEEK_STEP);
        } else if (code === Key.Rewind) {
          e.preventDefault();
          seek(-SEEK_STEP);
        } else if (dir === 'left') {
          e.preventDefault();
          paused ? go(-1) : seek(-SEEK_STEP); // paused: prev media, playing: seek back
        } else if (dir === 'right') {
          e.preventDefault();
          paused ? go(1) : seek(SEEK_STEP);
        }
        return;
      }

      // photo
      // Zoomed in: arrows pan the image and OK/Enter resets to fit. This takes
      // priority over prev/next and live-play so the d-pad can steer the zoom.
      if (zoomRef.current > 1) {
        if (code === Key.Enter || code === Key.PlayPause) {
          e.preventDefault();
          setZoom(1);
          setPan({ x: 0, y: 0 });
          return;
        }
        if (dir) {
          e.preventDefault();
          const z = zoomRef.current;
          setPan((p) => {
            const dx = dir === 'left' ? PAN_KEY_STEP : dir === 'right' ? -PAN_KEY_STEP : 0;
            const dy = dir === 'up' ? PAN_KEY_STEP : dir === 'down' ? -PAN_KEY_STEP : 0;
            return clampPan(p.x + dx, p.y + dy, z);
          });
          return;
        }
      }
      if (livePhotoId && (code === Key.Enter || code === Key.PlayPause)) {
        e.preventDefault();
        toggleLivePlay(); // OK/Enter turns live play on/off (persisted) + applies now
      } else if (dir === 'left') {
        e.preventDefault();
        go(-1);
      } else if (dir === 'right') {
        e.preventDefault();
        go(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isVideo, paused, go, seek, togglePlay, poke, onClose, livePhotoId, toggleLivePlay, toggleFavorite, requestDelete, closeInfo]);

  if (!asset) return null;

  const isOwner = isAssetOwner(asset);
  const isCurFavorite = favoriteOverrides[asset.id] ?? !!asset.isFavorite;

  const videoSrc = quality === 'original' ? originalStreamUrl(asset.id) : videoStreamUrl(asset.id);
  const pct = progress.dur > 0 ? (progress.cur / progress.dur) * 100 : 0;
  const bufferedPct = progress.dur > 0 ? Math.min(100, (progress.buffered / progress.dur) * 100) : 0;
  const atStart = i === 0;
  const atEnd = i === assets.length - 1;

  // ---- zoom minimap ----
  // While zoomed, a small overview shows the whole photo with a rectangle
  // marking the visible region. Compute the rectangle from the contain-fit
  // size, the current scale, and the pan (all in screen px). Null when not
  // zoomed so the overview stays hidden.
  const miniImg = thumbSrc || imgSrc;
  let mini: {
    w: number;
    h: number;
    box: { left: string; top: string; width: string; height: string };
  } | null = null;
  if (!isVideo && zoom > 1 && miniImg) {
    const imgAspect = asset.ratio && asset.ratio > 0 ? asset.ratio : 1;
    const Vw = window.innerWidth;
    const Vh = window.innerHeight;
    const viewAspect = Vw / Vh;
    // contain-fit size at scale 1
    let baseW: number, baseH: number;
    if (imgAspect > viewAspect) {
      baseW = Vw;
      baseH = Vw / imgAspect;
    } else {
      baseH = Vh;
      baseW = Vh * imgAspect;
    }
    const Sw = baseW * zoom;
    const Sh = baseH * zoom;
    const fx = Math.min(1, Vw / Sw);
    const fy = Math.min(1, Vh / Sh);
    // viewport center offset from image center (pan moves the image, so the
    // view center moves opposite), normalized to the scaled image.
    const cx = 0.5 - pan.x / Sw;
    const cy = 0.5 - pan.y / Sh;
    const bx = Math.max(0, Math.min(1 - fx, cx - fx / 2));
    const by = Math.max(0, Math.min(1 - fy, cy - fy / 2));
    const MINI_W = 220;
    mini = {
      w: MINI_W,
      h: Math.round(MINI_W / imgAspect),
      box: {
        left: bx * 100 + '%',
        top: by * 100 + '%',
        width: fx * 100 + '%',
        height: fy * 100 + '%',
      },
    };
  }

  return (
    <div
      class={'fs ' + (overlay ? 'show-ui' : '')}
      onMouseMove={() => poke(true)}
      onWheel={onWheel}
      onPointerDown={onImgDown}
      onPointerMove={onImgMove}
      onPointerUp={onImgUp}
      onPointerCancel={onImgUp}
    >
      {/* media */}
      {isVideo ? (
        videoErr && quality === 'original' ? (
          <div class="msg error">This video format is not supported on this TV.</div>
        ) : (
          <video
            ref={videoRef}
            class="fs-video"
            src={videoSrc}
            autoPlay
            playsInline
            onPlay={() => {
              setPaused(false);
              poke(false);
            }}
            onPlaying={() => { setBuffering(false); updateProgress(); }}
            onCanPlay={() => { setBuffering(false); updateProgress(); }}
            onProgress={updateProgress}
            onDurationChange={updateProgress}
            onWaiting={() => { setBuffering(true); updateProgress(); }}
            onPause={() => {
              setPaused(true);
              setOverlay(true);
              updateProgress();
            }}
            onLoadedMetadata={() => {
              const v = videoRef.current;
              if (v && resumeAt.current) v.currentTime = resumeAt.current;
            }}
            onTimeUpdate={() => {
              updateProgress();
            }}
            onEnded={() => setPaused(true)}
            onError={() => {
              // fall back transcoded -> original once
              if (quality === 'transcoded') cycleQuality();
              else {
                setVideoErr(true);
                setBuffering(false);
              }
            }}
          />
        )
      ) : (
        <>
          {thumbSrc && !imgReady && <img class="fs-thumb-ph" src={thumbSrc} />}
          {livePhotoId && motionOn && (
            <video
              ref={motionRef}
              class="fs-motion"
              src={videoStreamUrl(livePhotoId)}
              autoPlay
              muted
              playsInline
              // webOS fires `playing` at the first frame then can stall the
              // short transcoded clip; kick playback on canplay and re-issue
              // play() on any stall so it does not freeze on frame one.
              onCanPlay={() => { void motionRef.current?.play().catch(() => {}); }}
              // Reveal only once frames are actually advancing on the hardware
              // plane. `playing` fires a beat early on webOS, so fading the still
              // then punches a black frame mid-fade; waiting for currentTime > 0
              // guarantees a real frame is on the plane before the still fades.
              onTimeUpdate={() => {
                if (motionWantedRef.current && (motionRef.current?.currentTime ?? 0) > 0) setMotionVisible(true);
              }}
              onWaiting={() => { void motionRef.current?.play().catch(() => {}); }}
              onStalled={() => { void motionRef.current?.play().catch(() => {}); }}
              onEnded={endMotion}
              // un-hide the still too: a clip that errors after revealing would
              // otherwise unmount and leave the still at opacity 0
              onError={() => {
                motionWantedRef.current = false;
                setMotionVisible(false);
                setMotionOn(false);
              }}
            />
          )}
          {/* still sits ON TOP of the motion clip and fades OUT to reveal it,
              so the opaque image always covers the video plane (no black flash
              from webOS punching the hardware plane through a transparent
              layer). */}
          {imgSrc && (
            <img
              class={'fs-img' + (motionVisible ? ' motion-revealed' : '') + (zoom > 1 ? ' zoomed' : '')}
              src={imgSrc}
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
              onLoad={() => setImgReady(true)}
            />
          )}
        </>
      )}

      {/* centered loading spinner: photo not yet decoded, or video buffering */}
      {((!isVideo && !imgReady) || (isVideo && buffering && !videoErr)) && (
        <div class="fs-spinner" />
      )}

      {/* zoom minimap: whole photo + visible-region rectangle */}
      {mini && miniImg && (
        <div class="fs-minimap" style={{ width: `${mini.w}px`, height: `${mini.h}px` }}>
          <img src={miniImg} />
          <div class="fs-minimap-box" style={mini.box} />
        </div>
      )}

      {/* overlay UI */}
      <div class="fs-ui">
        {/* top bar */}
        <div class="fs-top">
          {/* hide Back while zoomed so the d-pad/pointer drive the zoom */}
          {zoom === 1 && (
            <button class="fs-btn" onClick={() => onClose(asset.id, i)} title="Back to grid">
              <Icon name="back" size={28} />
              <span>Back</span>
            </button>
          )}
          <div class="fs-top-right">
            {location && <span class="fs-location">{location}</span>}
            {livePhotoId && (
              <button
                class={'fs-btn round' + (livePlay ? ' active' : '')}
                onClick={toggleLivePlay}
                title={livePlay ? 'Live play on' : 'Live play off'}
              >
                <Icon name="live" size={28} />
              </button>
            )}
            {isVideo && (
              <button class="fs-btn" onClick={cycleQuality} title="Video quality">
                <Icon name="hd" size={26} />
                <span>{quality === 'original' ? 'Original' : 'Transcoded'}</span>
              </button>
            )}
            <button
              class={'fs-btn round' + (infoOpen ? ' active' : '')}
              onClick={() => {
                if (infoOpenRef.current) closeInfo();
                else setInfoOpen(true);
              }}
              title="Details"
              aria-label="Details"
              aria-pressed={infoOpen}
            >
              <Icon name="info" size={24} />
            </button>
            {isOwner && zoom === 1 && (
              <button
                class={'fs-btn round fs-btn--fav' + (isCurFavorite ? ' favorited' : '')}
                onClick={() => void toggleFavorite()}
                title={isCurFavorite ? 'Remove from favorites' : 'Add to favorites'}
                aria-label={isCurFavorite ? 'Remove from favorites' : 'Add to favorites'}
              >
                <Icon name={isCurFavorite ? 'favoriteFilled' : 'favorite'} size={24} />
              </button>
            )}
            {isOwner && zoom === 1 && (
              <button
                class="fs-btn round fs-btn--danger"
                onClick={requestDelete}
                title="Move to trash"
              >
                <Icon name="trash" size={24} />
              </button>
            )}
          </div>
        </div>

        {/* side nav arrows — hidden while zoomed (arrows pan the photo) */}
        {zoom === 1 && !atStart && (
          <button class="fs-arrow left" onClick={() => go(-1)} title="Previous">
            <Icon name="chevronLeft" size={48} />
          </button>
        )}
        {zoom === 1 && !atEnd && (
          <button class="fs-arrow right" onClick={() => go(1)} title="Next">
            <Icon name="chevronRight" size={48} />
          </button>
        )}

        {/* bottom: video transport + seek bar */}
        {isVideo && (
          <div class="fs-bottom">
            <button class="fs-btn round" onClick={togglePlay}>
              <Icon name={paused ? 'play' : 'pause'} size={30} />
            </button>
            <span class="fs-time">{fmt(progress.cur)}</span>
            <div
              ref={seekRef}
              class="fs-seek"
              onPointerDown={onSeekDown}
              onPointerMove={onSeekMove}
              onPointerUp={onSeekUp}
              onPointerCancel={onSeekUp}
            >
              <div class="fs-seek-buffer" style={{ width: `${bufferedPct}%` }} />
              <div class="fs-seek-fill" style={{ width: `${pct}%` }}>
                <span class="fs-seek-knob" />
              </div>
            </div>
            <span class="fs-time">{fmt(progress.dur)}</span>
          </div>
        )}
      </div>
      {infoOpen && (
        <InfoDrawer
          asset={asset}
          details={details}
          loading={detailsLoading}
          fallbackLocation={location}
          isVideo={isVideo}
          closeBtnRef={infoCloseRef}
          onClose={closeInfo}
        />
      )}
      {toast && <div class="toast">{toast}</div>}
      {deleteTarget && (
        <ConfirmDialog
          title="Move to trash?"
          message="You can restore it from Immich Trash within 30 days."
          confirmLabel="Move to Trash"
          cancelLabel="Cancel"
          destructive
          defaultFocus="cancel"
          onConfirm={async () => {
            const target = deleteTargetRef.current;
            if (!target || deleting) return;
            setDeleting(true);
            try {
              await trashAsset(target.id);
              setDeleteTarget(null);
              setDeleting(false);
              onAssetDeleted?.(target.id);
              if (assets.length <= 1) {
                onClose(target.id, 0);
                return;
              }
              setDeletedIds((prev) => {
                const next = new Set(prev);
                next.add(target.id);
                return next;
              });
              // deleting the last photo leaves the cursor on nothing: step back
              // to the one before it
              const before = assets[Math.max(0, assets.length - 2)];
              if (i >= assets.length - 1 && before) setCurId(before.id);
            } catch (e) {
              setDeleteTarget(null);
              setDeleting(false);
              flashToast(
                isPermissionError(e)
                  ? "Couldn't delete (check permissions)"
                  : `Couldn't delete (${describeError(e)})`,
              );
            }
          }}
          onCancel={() => {
            setDeleteTarget(null);
            if (infoOpenRef.current) infoCloseRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (!iso || isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatCamera(make?: string, model?: string): string {
  const mk = make?.trim() ?? '';
  const md = model?.trim() ?? '';
  if (mk && md) {
    return md.toLowerCase().startsWith(mk.toLowerCase()) ? md : `${mk} ${md}`;
  }
  return mk || md;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function InfoDrawer({
  asset,
  details,
  loading,
  fallbackLocation,
  isVideo,
  closeBtnRef,
  onClose,
}: {
  asset: Asset;
  details: AssetDetails | null;
  loading: boolean;
  fallbackLocation: string | null;
  isVideo: boolean;
  closeBtnRef: RefObject<HTMLButtonElement>;
  onClose: () => void;
}) {
  // the remote lands on Close, so Back/OK dismiss the drawer without the
  // pointer having to find the button
  useEffect(() => {
    closeBtnRef.current?.focus();
  }, []);

  const fileName = details?.fileName || '';
  const dateStr = formatDateTime(details?.dateTime || asset.createdAt);

  const locParts = details
    ? ([details.location.city, details.location.state, details.location.country].filter(Boolean) as string[])
    : [];
  const locDeduped = locParts.filter((p, idx) => p !== locParts[idx - 1]);
  const locationStr = locDeduped.length ? locDeduped.join(', ') : fallbackLocation || '';

  // only worth a row when the asset belongs to someone else (a shared album)
  const ownerStr = details && details.isOwn === false ? details.ownerName || '' : '';

  const cameraName = formatCamera(details?.make, details?.model);
  const exposureParts: string[] = [];
  if (details?.focalLength != null && details.focalLength > 0) {
    exposureParts.push(`${Math.round(details.focalLength * 10) / 10}mm`);
  }
  if (details?.fNumber != null && details.fNumber > 0) {
    exposureParts.push(`f/${Number(details.fNumber.toFixed(2))}`);
  }
  if (details?.exposureTime) {
    const exp = details.exposureTime.trim();
    if (exp) exposureParts.push(exp.endsWith('s') ? exp : `${exp}s`);
  }
  if (details?.iso != null && details.iso > 0) {
    exposureParts.push(`ISO ${details.iso}`);
  }
  const cameraSummary = [cameraName, ...exposureParts].filter(Boolean).join(' · ');
  const lensStr =
    details?.lensModel && details.lensModel.trim() !== cameraName ? details.lensModel.trim() : '';

  const dimsStr =
    details?.width && details?.height && details.width > 0 && details.height > 0
      ? `${details.width} × ${details.height}`
      : '';
  const sizeStr = formatBytes(details?.fileSizeInByte);
  const fileMetaStr = [dimsStr, sizeStr].filter(Boolean).join(' · ');

  const hasAny = !!(fileName || dateStr || locationStr || ownerStr || cameraSummary || lensStr || fileMetaStr);

  return (
    <aside
      class={'fs-info' + (isVideo ? ' fs-info--video' : '')}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div class="fs-info-head">
        <div class="fs-info-title">
          <Icon name="info" size={20} />
          <span>Details</span>
        </div>
        <button
          ref={closeBtnRef}
          class="fs-info-close"
          onClick={onClose}
          title="Close details"
          aria-label="Close details"
        >
          <Icon name="close" size={18} />
        </button>
      </div>
      {loading && !details ? (
        <div class="fs-info-muted">Loading details…</div>
      ) : !hasAny ? (
        <div class="fs-info-muted">No details available</div>
      ) : (
        <div class="fs-info-rows">
          {fileName && <div class="fs-info-primary">{fileName}</div>}
          {dateStr && <div class="fs-info-row">{dateStr}</div>}
          {locationStr && <div class="fs-info-row">{locationStr}</div>}
          {ownerStr && <div class="fs-info-row fs-info-owner">{ownerStr}</div>}
          {cameraSummary && <div class="fs-info-row">{cameraSummary}</div>}
          {lensStr && <div class="fs-info-sub">{lensStr}</div>}
          {fileMetaStr && <div class="fs-info-sub">{fileMetaStr}</div>}
        </div>
      )}
    </aside>
  );
}
