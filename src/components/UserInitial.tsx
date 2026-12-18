// Per-user letter avatar and profile image avatar: matches Immich's
// UserAvatarColor palette and falls back to initial letter when no profile
// image is present or loading fails.

import { useEffect, useState } from 'preact/hooks';
import { userProfileImageUrl } from '../api/client';
import { loadBlobUrl, revoke } from '../api/media';
import { authHeadersFor, type AuthKind } from '../auth/store';

const AVATAR_COLORS = ['#4250af', '#b3261e', '#2e7d32', '#8e24aa', '#ef6c00', '#00838f'];

// Matches Immich Web's UserAvatar.svelte colorClasses (Tailwind v4 / @immich/ui).
const IMMICH_AVATAR_STYLES: Record<string, { bg: string; fg: string }> = {
  primary: { bg: '#4250af', fg: '#ffffff' },
  pink: { bg: '#f472b6', fg: '#111827' },
  red: { bg: '#ef4444', fg: '#111827' },
  yellow: { bg: '#eab308', fg: '#111827' },
  blue: { bg: '#3b82f6', fg: '#111827' },
  green: { bg: '#16a34a', fg: '#ffffff' },
  purple: { bg: '#9333ea', fg: '#ffffff' },
  orange: { bg: '#ea580c', fg: '#ffffff' },
  gray: { bg: '#4b5563', fg: '#ffffff' },
  amber: { bg: '#d97706', fg: '#111827' },
};

const MAX_AVATAR_CACHE = 100;
const avatarCache = new Map<string, string>();
const avatarInflight = new Map<string, Promise<string>>();
const avatarFailed = new Set<string>();

function loadCachedAvatar(key: string, url: string, headers?: Record<string, string>): Promise<string> {
  const hit = avatarCache.get(key);
  if (hit) return Promise.resolve(hit);
  const pending = avatarInflight.get(key);
  if (pending) return pending;

  const p = loadBlobUrl(url, headers)
    .then((blobUrl) => {
      if (avatarCache.size >= MAX_AVATAR_CACHE) {
        const oldest = avatarCache.keys().next().value;
        if (oldest !== undefined) {
          const oldUrl = avatarCache.get(oldest);
          avatarCache.delete(oldest);
          if (oldUrl) revoke(oldUrl);
        }
      }
      avatarCache.set(key, blobUrl);
      return blobUrl;
    })
    .catch((err) => {
      avatarFailed.add(key);
      throw err;
    })
    .finally(() => {
      if (avatarInflight.get(key) === p) avatarInflight.delete(key);
    });
  avatarInflight.set(key, p);
  return p;
}

export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

export function avatarStyleFor(id: string, avatarColor?: string): { bg: string; fg: string } {
  const mapped = avatarColor ? IMMICH_AVATAR_STYLES[avatarColor] : undefined;
  return mapped ?? { bg: colorFor(id), fg: '#ffffff' };
}

export function initialOf(name?: string, email?: string): string {
  return (name || email || '?').trim().charAt(0).toUpperCase() || '?';
}

// A saved account's own credentials, for the account switcher: its picture
// lives on its own server behind its own token, not the active session's.
export type AvatarSource = { server: string; token: string; authKind: AuthKind };

export interface UserAvatarProps {
  id: string;
  name?: string;
  email?: string;
  avatarColor?: string;
  profileImagePath?: string;
  profileChangedAt?: string;
  source?: AvatarSource;
  class?: string;
}

export function UserAvatar({
  id,
  name,
  email,
  avatarColor,
  profileImagePath,
  profileChangedAt,
  source,
  class: extraClass,
}: UserAvatarProps) {
  // '' = Immich says the user has no picture, so skip the request. undefined =
  // a record saved before avatar metadata existed: worth one attempt, since a
  // 404 just falls back to the letter.
  const hasProfileImage = profileImagePath !== '';
  const sourceServer = source?.server;
  const sourceToken = source?.token;
  const sourceAuthKind = source?.authKind;
  const cacheKey = `${sourceServer ?? ''}:${id}:${profileChangedAt ?? ''}`;
  const [src, setSrc] = useState<string | null>(() =>
    hasProfileImage ? (avatarCache.get(cacheKey) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!hasProfileImage) {
      setSrc(null);
      return;
    }
    const cached = avatarCache.get(cacheKey);
    if (cached) {
      setSrc(cached);
      return;
    }
    if (avatarFailed.has(cacheKey)) {
      setSrc(null);
      return;
    }
    setSrc(null);
    let alive = true;
    loadCachedAvatar(
      cacheKey,
      userProfileImageUrl(id, profileChangedAt, sourceServer),
      sourceToken && sourceAuthKind ? authHeadersFor(sourceToken, sourceAuthKind) : undefined,
    )
      .then((blobUrl) => {
        if (alive) setSrc(blobUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [cacheKey, hasProfileImage, id, profileChangedAt, sourceServer, sourceToken, sourceAuthKind]);

  const { bg, fg } = avatarStyleFor(id, avatarColor);
  const showImage = hasProfileImage && !!src && !failed;

  return (
    <span
      class={'user-initial user-avatar' + (extraClass ? ' ' + extraClass : '')}
      style={{ background: bg, color: fg }}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          class="user-avatar-img"
          src={src}
          alt=""
          draggable={false}
          onError={() => {
            avatarFailed.add(cacheKey);
            setFailed(true);
          }}
        />
      ) : (
        initialOf(name, email)
      )}
    </span>
  );
}
