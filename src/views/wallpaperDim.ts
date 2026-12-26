// OLED-safe wallpaper dimming: the brightness preset the wallpaper player dims
// to, and how long it waits for input before dimming on its own. webOS web apps
// have a normal localStorage that survives app restarts (same store the auth
// state uses).

const BRIGHTNESS_KEY = 'immich.wallpaperBrightness';

export const WALLPAPER_BRIGHTNESS_LEVELS = [100, 75, 50, 30] as const;
type WallpaperBrightness = (typeof WALLPAPER_BRIGHTNESS_LEVELS)[number];

// Minutes of no input before the wallpaper dims itself.
export const WALLPAPER_IDLE_DIM_MINUTES = 15;

// 100 (untouched) is the default and is not stored; a stored value that is not
// one of the four presets falls back to it.
export function getWallpaperBrightness(): WallpaperBrightness {
  const raw = localStorage.getItem(BRIGHTNESS_KEY);
  return WALLPAPER_BRIGHTNESS_LEVELS.find((l) => String(l) === raw) ?? 100;
}

export function setWallpaperBrightness(level: WallpaperBrightness): void {
  if (level === 100) localStorage.removeItem(BRIGHTNESS_KEY);
  else localStorage.setItem(BRIGHTNESS_KEY, String(level));
}
