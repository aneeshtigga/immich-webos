import { useEffect, useState } from 'preact/hooks';
import { en, MessageKey } from './en';
import { zhCN } from './zh-CN';

export type { MessageKey } from './en';
export type LocaleSetting = 'auto' | 'en' | 'zh-CN';
export type ResolvedLocale = 'en' | 'zh-CN';
export type TranslateParams = Record<string, string | number>;

const LOCALE_STORAGE_KEY = 'immich.locale';

const MESSAGES: Record<ResolvedLocale, Record<MessageKey, string>> = {
  en,
  'zh-CN': zhCN,
};

export function getLocaleSetting(): LocaleSetting {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === 'en' || raw === 'zh-CN' || raw === 'auto') return raw;
  } catch {
    // ignore storage access failures
  }
  return 'auto';
}

export function resolveLocale(setting: LocaleSetting = getLocaleSetting()): ResolvedLocale {
  if (setting === 'en' || setting === 'zh-CN') return setting;
  if (typeof navigator !== 'undefined') {
    const langs =
      Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : [];
    for (const raw of langs) {
      const lang = (raw || '').toLowerCase();
      if (lang.startsWith('zh')) return 'zh-CN';
      if (lang.startsWith('en')) return 'en';
    }
  }
  return 'en';
}

let currentSetting: LocaleSetting = getLocaleSetting();
let currentLocale: ResolvedLocale = resolveLocale(currentSetting);
const listeners = new Set<() => void>();

function syncDocumentLang(locale: ResolvedLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

syncDocumentLang(currentLocale);

if (typeof window !== 'undefined') {
  window.addEventListener('languagechange', () => {
    if (currentSetting !== 'auto') return;
    const next = resolveLocale('auto');
    if (next === currentLocale) return;
    currentLocale = next;
    syncDocumentLang(next);
    listeners.forEach((fn) => fn());
  });
}

export function setLocaleSetting(next: LocaleSetting): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, next);
  } catch {
    // ignore storage access failures
  }
  const nextResolved = resolveLocale(next);
  const changed = next !== currentSetting || nextResolved !== currentLocale;
  currentSetting = next;
  currentLocale = nextResolved;
  syncDocumentLang(nextResolved);
  if (changed) listeners.forEach((fn) => fn());
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLocale(): ResolvedLocale {
  return currentLocale;
}

export function t(key: MessageKey, params?: TranslateParams): string {
  const template = MESSAGES[currentLocale][key] ?? en[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

const EN_MONTHS_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const EN_MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const EN_WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ZH_WEEKDAYS_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function formatDate(
  iso: string | Date,
  options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' },
): string {
  if (!iso) return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (isNaN(d.getTime())) return '';

  const intlLocale = currentLocale === 'zh-CN' ? 'zh-CN' : 'en-US';
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
      return new Intl.DateTimeFormat(intlLocale, options).format(d);
    }
  } catch {
    // Fall back when Intl.DateTimeFormat is unavailable or lacks locale data
  }

  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  if (currentLocale === 'zh-CN') {
    const base = options.day ? `${y}年${m + 1}月${day}日` : `${y}年${m + 1}月`;
    return options.weekday ? `${base} ${ZH_WEEKDAYS_SHORT[d.getDay()]}` : base;
  }

  const month = options.month === 'short' ? EN_MONTHS_SHORT[m] : EN_MONTHS_LONG[m];
  const base = options.day ? `${month} ${day}, ${y}` : `${month} ${y}`;
  return options.weekday ? `${EN_WEEKDAYS_SHORT[d.getDay()]}, ${base}` : base;
}

export function useLocale(): {
  setting: LocaleSetting;
  locale: ResolvedLocale;
  setLocale: (next: LocaleSetting) => void;
} {
  const [, setTick] = useState(0);
  useEffect(() => subscribeLocale(() => setTick((n) => n + 1)), []);
  return {
    setting: currentSetting,
    locale: currentLocale,
    setLocale: setLocaleSetting,
  };
}

export function useI18n(): {
  setting: LocaleSetting;
  locale: ResolvedLocale;
  setLocale: (next: LocaleSetting) => void;
  t: (key: MessageKey, params?: TranslateParams) => string;
  formatDate: (iso: string | Date, options?: Intl.DateTimeFormatOptions) => string;
} {
  const { setting, locale, setLocale } = useLocale();
  return { setting, locale, setLocale, t, formatDate };
}
