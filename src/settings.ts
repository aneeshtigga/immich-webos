// Small persisted UI preferences. webOS web apps have a normal localStorage
// that survives app restarts (same store the auth state uses).

const LIVE_PLAY_KEY = 'immich.livePlay';
const VIDEO_QUALITY_KEY = 'immich.videoQuality';
const SORT_KEY = 'immich.sort.';
const OVERLAY_HIDDEN_KEY = 'immich.overlayHidden';
const SHOW_PARTNERS_KEY = 'immich.showPartners';
const HIDDEN_PARTNERS_KEY = 'immich.hiddenPartners';
const WALLPAPER_INTERVAL_KEY = 'immich.wallpaperIntervalMs';
const WALLPAPER_FIT_KEY = 'immich.wallpaperFit';
const WALLPAPER_QUALITY_KEY = 'immich.wallpaperQuality';

export type VideoQuality = 'transcoded' | 'original';
export type WallpaperFit = 'contain' | 'cover';
export type WallpaperQuality = 'preview' | 'original';

export const WALLPAPER_INTERVALS = [
  { label: '5s', ms: 5000 },
  { label: '10s', ms: 10000 },
  { label: '30s', ms: 30000 },
  { label: '5m', ms: 300000 },
  { label: '10m', ms: 600000 },
] as const;
export const DEFAULT_WALLPAPER_INTERVAL_MS = 30000;

// Preferred video stream quality. Defaults to transcoded (lighter for the TV);
// once the user switches a video to Original it becomes the default for every
// video and sticks across restarts.
export function getVideoQuality(): VideoQuality {
  return localStorage.getItem(VIDEO_QUALITY_KEY) === 'original' ? 'original' : 'transcoded';
}

export function setVideoQuality(q: VideoQuality): void {
  if (q === 'original') localStorage.setItem(VIDEO_QUALITY_KEY, 'original');
  else localStorage.removeItem(VIDEO_QUALITY_KEY);
}

// Whether Live Photos autoplay their motion clip. Off by default; the user
// turns it on with OK/Enter on a Live Photo and it sticks across restarts.
export function getLivePlay(): boolean {
  return localStorage.getItem(LIVE_PLAY_KEY) === '1';
}

export function setLivePlay(on: boolean): void {
  if (on) localStorage.setItem(LIVE_PLAY_KEY, '1');
  else localStorage.removeItem(LIVE_PLAY_KEY);
}

// Whether the fullscreen viewer keeps its overlay (back, arrows, location,
// quality) permanently hidden while browsing. Off by default (overlay auto-hides
// after inactivity); the user turns it on from the grid header for a clean,
// distraction-free view and it sticks across restarts. Navigation (arrows/back)
// still works via the remote regardless.
export function getOverlayHidden(): boolean {
  return localStorage.getItem(OVERLAY_HIDDEN_KEY) === '1';
}

export function setOverlayHidden(on: boolean): void {
  if (on) localStorage.setItem(OVERLAY_HIDDEN_KEY, '1');
  else localStorage.removeItem(OVERLAY_HIDDEN_KEY);
}

// Per-section sort direction. 'desc' (newest first) is the default everywhere;
// the user flips a section to 'asc' (oldest first) from its header sort button
// and it sticks across restarts. Each browsable section stores independently so
// e.g. albums can read oldest-first while the main timeline stays newest-first.
export type SortDir = 'asc' | 'desc';
export type SortSection = 'timeline' | 'favorites' | 'albums' | 'album';

export function getSort(section: SortSection): SortDir {
  return localStorage.getItem(SORT_KEY + section) === 'asc' ? 'asc' : 'desc';
}

export function setSort(section: SortSection, dir: SortDir): void {
  if (dir === 'asc') localStorage.setItem(SORT_KEY + section, 'asc');
  else localStorage.removeItem(SORT_KEY + section);
}

// Whether Partner Sharing ("Show in timeline") assets are included in the
// timeline and the wallpaper hero previews. Default true.
export function getShowPartners(): boolean {
  return localStorage.getItem(SHOW_PARTNERS_KEY) !== '0';
}

export function setShowPartners(on: boolean): void {
  if (on) localStorage.removeItem(SHOW_PARTNERS_KEY);
  else localStorage.setItem(SHOW_PARTNERS_KEY, '0');
}

// Per-partner visibility overrides (stored locally so server/mobile partner
// settings are untouched). Default empty => all timeline-enabled partners show.
export function getHiddenPartnerIds(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_PARTNERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function setHiddenPartnerIds(ids: string[]): void {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) localStorage.removeItem(HIDDEN_PARTNERS_KEY);
  else localStorage.setItem(HIDDEN_PARTNERS_KEY, JSON.stringify(unique));
}

export function setPartnerVisible(id: string, visible: boolean): void {
  const current = getHiddenPartnerIds();
  if (visible) {
    setHiddenPartnerIds(current.filter((x) => x !== id));
  } else if (!current.includes(id)) {
    setHiddenPartnerIds([...current, id]);
  }
}

// Dwell time per still in the wallpaper slideshow, remembered across restarts.
export function getWallpaperIntervalMs(): number {
  const raw = Number(localStorage.getItem(WALLPAPER_INTERVAL_KEY));
  return WALLPAPER_INTERVALS.some((s) => s.ms === raw) ? raw : DEFAULT_WALLPAPER_INTERVAL_MS;
}

export function setWallpaperIntervalMs(ms: number): void {
  if (ms === DEFAULT_WALLPAPER_INTERVAL_MS) localStorage.removeItem(WALLPAPER_INTERVAL_KEY);
  else localStorage.setItem(WALLPAPER_INTERVAL_KEY, String(ms));
}

// How a wallpaper still fills the screen. Cover (fill, face-aware crop) is the
// default the slideshow has always used; Contain shows the whole frame.
export function getWallpaperFit(): WallpaperFit {
  return localStorage.getItem(WALLPAPER_FIT_KEY) === 'contain' ? 'contain' : 'cover';
}

export function setWallpaperFit(fit: WallpaperFit): void {
  if (fit === 'contain') localStorage.setItem(WALLPAPER_FIT_KEY, 'contain');
  else localStorage.removeItem(WALLPAPER_FIT_KEY);
}

export function getWallpaperQuality(): WallpaperQuality {
  return localStorage.getItem(WALLPAPER_QUALITY_KEY) === 'preview' ? 'preview' : 'original';
}

export function setWallpaperQuality(q: WallpaperQuality): void {
  if (q === 'preview') localStorage.setItem(WALLPAPER_QUALITY_KEY, 'preview');
  else localStorage.removeItem(WALLPAPER_QUALITY_KEY);
}
