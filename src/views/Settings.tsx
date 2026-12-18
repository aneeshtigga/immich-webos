import { useEffect, useState } from 'preact/hooks';
import { getPartners, Partner } from '../api/client';
import { UserAvatar } from '../components/UserInitial';
import {
  getShowPartners,
  setShowPartners,
  getHiddenPartnerIds,
  setPartnerVisible,
  getWallpaperIntervalMs,
  setWallpaperIntervalMs,
  WALLPAPER_INTERVALS,
  getWallpaperFit,
  setWallpaperFit,
  WallpaperFit,
  getWallpaperQuality,
  setWallpaperQuality,
  WallpaperQuality,
  getVideoQuality,
  setVideoQuality,
  VideoQuality,
  getLivePlay,
  setLivePlay,
} from '../settings';

interface Props {
  onShowPartnersChanged?: () => void;
}

export function Settings({ onShowPartnersChanged }: Props) {
  const [showPartners, setShowPartnersState] = useState(getShowPartners);
  const [hiddenPartnerIds, setHiddenPartnerIdsState] = useState(getHiddenPartnerIds);
  const [partners, setPartners] = useState<Partner[] | null>(null);
  const [partnersError, setPartnersError] = useState(false);
  const [intervalMs, setIntervalState] = useState(getWallpaperIntervalMs);
  const [fit, setFitState] = useState<WallpaperFit>(getWallpaperFit);
  const [wpQuality, setWpQualityState] = useState<WallpaperQuality>(getWallpaperQuality);
  const [videoQuality, setVideoQualityState] = useState<VideoQuality>(getVideoQuality);
  const [livePlay, setLivePlayState] = useState(getLivePlay);

  useEffect(() => {
    if (!showPartners) return;
    let alive = true;
    setPartnersError(false);
    getPartners()
      .then((list) => {
        if (alive) setPartners(list);
      })
      .catch(() => {
        if (alive) setPartnersError(true);
      });
    return () => {
      alive = false;
    };
  }, [showPartners]);

  const chooseShowPartners = (next: boolean) => {
    if (next === showPartners) return;
    setShowPartners(next);
    setShowPartnersState(next);
    onShowPartnersChanged?.();
  };

  const choosePartnerVisible = (partnerId: string, next: boolean) => {
    const currentlyVisible = !hiddenPartnerIds.includes(partnerId);
    if (next === currentlyVisible) return;
    setPartnerVisible(partnerId, next);
    setHiddenPartnerIdsState(getHiddenPartnerIds());
    onShowPartnersChanged?.();
  };

  const timelinePartners = (partners ?? []).filter((p) => p.inTimeline !== false);

  const chooseInterval = (ms: number) => {
    setWallpaperIntervalMs(ms);
    setIntervalState(ms);
  };

  const chooseFit = (next: WallpaperFit) => {
    setWallpaperFit(next);
    setFitState(next);
  };

  const chooseWpQuality = (next: WallpaperQuality) => {
    setWallpaperQuality(next);
    setWpQualityState(next);
  };

  const chooseVideoQuality = (next: VideoQuality) => {
    setVideoQuality(next);
    setVideoQualityState(next);
  };

  const chooseLivePlay = (next: boolean) => {
    setLivePlay(next);
    setLivePlayState(next);
  };

  return (
    <div class="st-page">
      <header class="st-head">
        <h1 class="st-title">Settings</h1>
        <p class="st-sub">Preferences are saved on this TV.</p>
      </header>

      <div class="st-list">
        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Partner Sharing</div>
            <div class="st-hint">Include photos shared with you by partners in the timeline and wallpaper</div>
          </div>
          <div class="st-opts">
            <button
              data-focusable
              class={'st-pill focusable' + (showPartners ? ' active' : '')}
              onClick={() => chooseShowPartners(true)}
            >
              On
            </button>
            <button
              data-focusable
              class={'st-pill focusable' + (!showPartners ? ' active' : '')}
              onClick={() => chooseShowPartners(false)}
            >
              Off
            </button>
          </div>
        </div>

        {showPartners && (
          partnersError ? (
            <div class="st-note">Couldn't load partner sharing list.</div>
          ) : partners === null ? (
            <div class="st-note">Loading partners…</div>
          ) : timelinePartners.length === 0 ? (
            <div class="st-note">
              {partners.length === 0
                ? 'No partners are sharing photos with this account.'
                : 'No partners have "Show in timeline" enabled in Immich.'}
            </div>
          ) : (
            timelinePartners.map((p) => {
              const enabled = !hiddenPartnerIds.includes(p.id);
              const displayName = p.name || p.email;
              return (
                <div class="st-row st-subrow" key={p.id}>
                  <div class="st-partner">
                    <UserAvatar
                      id={p.id}
                      name={p.name}
                      email={p.email}
                      avatarColor={p.avatarColor}
                      profileImagePath={p.profileImagePath}
                      profileChangedAt={p.profileChangedAt}
                      class="st-avatar"
                    />
                    <div class="st-info">
                      <div class="st-label">Show {displayName}'s photos</div>
                      {p.email && p.email !== displayName && <div class="st-hint">{p.email}</div>}
                    </div>
                  </div>
                  <div class="st-opts">
                    <button
                      data-focusable
                      class={'st-pill focusable' + (enabled ? ' active' : '')}
                      onClick={() => choosePartnerVisible(p.id, true)}
                    >
                      On
                    </button>
                    <button
                      data-focusable
                      class={'st-pill focusable' + (!enabled ? ' active' : '')}
                      onClick={() => choosePartnerVisible(p.id, false)}
                    >
                      Off
                    </button>
                  </div>
                </div>
              );
            })
          )
        )}

        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Slideshow Interval</div>
            <div class="st-hint">Time each photo stays on screen in Wallpaper</div>
          </div>
          <div class="st-opts">
            {WALLPAPER_INTERVALS.map((s) => (
              <button
                key={s.ms}
                data-focusable
                class={'st-pill focusable' + (intervalMs === s.ms ? ' active' : '')}
                onClick={() => chooseInterval(s.ms)}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Slideshow Fit</div>
            <div class="st-hint">Contain shows the whole frame; Cover fills the screen</div>
          </div>
          <div class="st-opts">
            <button
              data-focusable
              class={'st-pill focusable' + (fit === 'contain' ? ' active' : '')}
              onClick={() => chooseFit('contain')}
            >
              Contain
            </button>
            <button
              data-focusable
              class={'st-pill focusable' + (fit === 'cover' ? ' active' : '')}
              onClick={() => chooseFit('cover')}
            >
              Cover
            </button>
          </div>
        </div>

        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Slideshow Image Quality</div>
            <div class="st-hint">Original with HEIC/RAW fallback, or fast preview JPEG</div>
          </div>
          <div class="st-opts">
            <button
              data-focusable
              class={'st-pill focusable' + (wpQuality === 'preview' ? ' active' : '')}
              onClick={() => chooseWpQuality('preview')}
            >
              Preview
            </button>
            <button
              data-focusable
              class={'st-pill focusable' + (wpQuality === 'original' ? ' active' : '')}
              onClick={() => chooseWpQuality('original')}
            >
              Original
            </button>
          </div>
        </div>

        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Video Stream Quality</div>
            <div class="st-hint">Default stream for fullscreen video playback</div>
          </div>
          <div class="st-opts">
            <button
              data-focusable
              class={'st-pill focusable' + (videoQuality === 'transcoded' ? ' active' : '')}
              onClick={() => chooseVideoQuality('transcoded')}
            >
              Transcoded
            </button>
            <button
              data-focusable
              class={'st-pill focusable' + (videoQuality === 'original' ? ' active' : '')}
              onClick={() => chooseVideoQuality('original')}
            >
              Original
            </button>
          </div>
        </div>

        <div class="st-row">
          <div class="st-info">
            <div class="st-label">Live Photos Autoplay</div>
            <div class="st-hint">Automatically play motion clips in the fullscreen viewer</div>
          </div>
          <div class="st-opts">
            <button
              data-focusable
              class={'st-pill focusable' + (livePlay ? ' active' : '')}
              onClick={() => chooseLivePlay(true)}
            >
              On
            </button>
            <button
              data-focusable
              class={'st-pill focusable' + (!livePlay ? ' active' : '')}
              onClick={() => chooseLivePlay(false)}
            >
              Off
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
