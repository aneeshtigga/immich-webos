import { useState, useEffect } from 'preact/hooks';
import { Icon } from './Icon';
import { UserInitial } from './UserInitial';
import { IconName } from './icons';
import { ImmichLogo } from './ImmichLogo';
import { isWebOS, checkForUpdate } from '../api/localRelay';
import { useI18n, LocaleSetting, MessageKey } from '../i18n';
import pkg from '../../package.json';

const APP_VERSION = 'v' + pkg.version;

export type Route = 'timeline' | 'albums' | 'favorites' | 'search' | 'wallpaper';

interface Item {
  route: Route;
  labelKey: MessageKey;
  icon: IconName;
}

const ITEMS: Item[] = [
  { route: 'timeline', labelKey: 'nav.photos', icon: 'photos' },
  { route: 'search', labelKey: 'nav.search', icon: 'search' },
  { route: 'albums', labelKey: 'nav.albums', icon: 'albums' },
  { route: 'favorites', labelKey: 'nav.favorites', icon: 'favorite' },
  { route: 'wallpaper', labelKey: 'nav.wallpaper', icon: 'wallpaper' },
];

// The language row has no settings page to live on, so it cycles through the
// choices on each press: Auto -> English -> 简体中文 -> Auto.
const LOCALE_ORDER: LocaleSetting[] = ['auto', 'en', 'zh-CN'];
const LOCALE_LABEL_KEY: Record<LocaleSetting, MessageKey> = {
  auto: 'language.auto',
  en: 'language.en',
  'zh-CN': 'language.zhCN',
};

interface Props {
  open: boolean;
  active: Route;
  userName?: string;
  userId?: string;
  onNavigate: (r: Route) => void;
  onLogout: () => void;
  // user row: click/Enter opens the account pill, pointer hover previews it
  onSwitchAccount: (trigger: HTMLElement) => void;
  onAccountsHover: (trigger: HTMLElement) => void;
  onAccountsLeave: () => void;
}

// Single floating rail card. Collapsed it's a 76px icon strip; open it widens
// to 300px and reveals the labels — the SAME element grows, not a second drawer
// sliding over it.
//
// Smoothness: animating `width` normally relayouts the contents every frame
// (the old chop). We avoid that by laying the inner content out at a FIXED
// width (.rail-inner) regardless of the outer card's animated width, so growing
// the card just reveals more of already-laid-out content (overflow:hidden clips
// it) — no text reflow per frame. `contain` bounds the relayout/repaint to the
// card's own small box, so the (huge) grid behind it is never touched.
//
// Focusability: the nav buttons join d-pad navigation (data-focusable +
// data-sidebar) ONLY while open, so the collapsed strip stays out of the grid's
// focus order. Collapsed, they remain pointer-clickable (magic remote).
type UpdateStatus = 'idle' | 'checking' | 'upToDate' | 'installing' | 'error';

export function Sidebar({
  open,
  active,
  userName,
  userId,
  onNavigate,
  onLogout,
  onSwitchAccount,
  onAccountsHover,
  onAccountsLeave,
}: Props) {
  const { t, setting, setLocale } = useI18n();
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>('idle');
  const [updateLabel, setUpdateLabel] = useState(APP_VERSION);

  const cycleLocale = () => {
    setLocale(LOCALE_ORDER[(LOCALE_ORDER.indexOf(setting) + 1) % LOCALE_ORDER.length]);
  };

  const handleUpdate = async () => {
    if (updateStatus === 'checking') return;
    setUpdateStatus('checking');
    setUpdateLabel(t('sidebar.checkingUpdate'));
    const result = await checkForUpdate();
    if ('error' in result) {
      setUpdateLabel(result.error.slice(0, 28));
      setUpdateStatus('error');
      setTimeout(() => { setUpdateStatus('idle'); setUpdateLabel(APP_VERSION); }, 4000);
    } else if ('upToDate' in result) {
      setUpdateLabel(t('sidebar.upToDate'));
      setUpdateStatus('upToDate');
      setTimeout(() => { setUpdateStatus('idle'); setUpdateLabel(APP_VERSION); }, 3000);
    } else {
      if (result.latestVersion === pkg.version) {
        setUpdateLabel(t('sidebar.upToDate'));
        setUpdateStatus('upToDate');
        setTimeout(() => { setUpdateStatus('idle'); setUpdateLabel(APP_VERSION); }, 3000);
      } else {
        setUpdateLabel(t('sidebar.updateAvailable', { version: result.latestVersion }));
        setUpdateStatus('upToDate');
      }
    }
  };
  // Warm-up: prime the open-state card (full width + its box-shadow blur) into
  // the GPU cache once at mount, invisibly, so the first real open paints
  // without a cold hitch. A 3-step state machine across frames keeps the
  // teardown from animating: `.priming` pins transition:none + opacity:0, held
  // through the frame where width jumps back to collapsed, then dropped only
  // once it's settled — re-enabling the transition with nothing pending.
  //   prime  -> open + priming   (full width, shadow, invisible, no-anim)
  //   settle -> priming          (width jumps back to collapsed, no-anim)
  //   done   -> (none)           (transition restored, nothing to animate)
  const [warm, setWarm] = useState<'prime' | 'settle' | 'done'>('prime');
  useEffect(() => {
    let r2 = 0;
    const r1 = requestAnimationFrame(() => {
      setWarm('settle');
      r2 = requestAnimationFrame(() => setWarm('done'));
    });
    return () => {
      cancelAnimationFrame(r1);
      cancelAnimationFrame(r2);
    };
  }, []);

  const priming = warm !== 'done';
  const railOpen = open || warm === 'prime';
  // d-pad focusability only when genuinely open (not during the warm-up prime).
  const navAttrs = open
    ? { 'data-focusable': true, 'data-sidebar': true }
    : { tabIndex: -1 };

  return (
    <>
    {/* Shadow on its OWN layer, fixed at the open geometry, opacity-faded — like
        LG's native UI bakes its shadow and alpha-composites it. Kept a sibling
        (not inside .rail) because the rail's overflow:hidden would clip it. */}
    <div class={'rail-shadow' + (open ? ' open' : '')} aria-hidden="true" />
    <aside
      class={'rail ' + (railOpen ? 'open ' : '') + (priming ? 'priming' : '')}
    >
      {/* fixed-width inner: never reflows as the outer card animates width */}
      <div class="rail-inner">
        <div class="rail-brand">
          <ImmichLogo size={40} />
          <span class="rail-label">Immich</span>
        </div>

        <nav class="rail-nav">
          {ITEMS.map((it) => (
            <button
              key={it.route}
              {...navAttrs}
              class={'rail-item focusable ' + (active === it.route ? 'active' : '')}
              onClick={() => onNavigate(it.route)}
            >
              <Icon name={it.icon} size={26} />
              <span class="rail-label">{t(it.labelKey)}</span>
            </button>
          ))}
        </nav>

        <div class="rail-foot">
          {/* opens the account pill: switch between saved accounts or add one */}
          <button
            {...navAttrs}
            class="rail-item user focusable"
            onClick={(e) => onSwitchAccount(e.currentTarget as HTMLElement)}
            onMouseEnter={(e) => onAccountsHover(e.currentTarget as HTMLElement)}
            onMouseLeave={onAccountsLeave}
          >
            {userId ? <UserInitial id={userId} name={userName} /> : <Icon name="account" size={26} />}
            <span class="rail-label">{userName || t('sidebar.account')}</span>
          </button>
          {isWebOS() && (
            <button
              {...navAttrs}
              class={'rail-item focusable' + (updateStatus === 'error' ? ' rail-item--error' : updateStatus === 'upToDate' ? ' rail-item--ok' : '')}
              onClick={handleUpdate}
            >
              <Icon name="update" size={26} />
              <span class="rail-label">{updateLabel}</span>
            </button>
          )}
          <button
            {...navAttrs}
            class="rail-item focusable"
            onClick={cycleLocale}
            title={t('language.autoHint')}
          >
            <Icon name="translate" size={26} />
            <span class="rail-label">
              {t('sidebar.language')}: {t(LOCALE_LABEL_KEY[setting])}
            </span>
          </button>
          <button
            {...navAttrs}
            class="rail-item focusable"
            onClick={onLogout}
          >
            <Icon name="logout" size={26} />
            <span class="rail-label">{t('sidebar.signOut')}</span>
          </button>
        </div>
      </div>
    </aside>
    </>
  );
}
