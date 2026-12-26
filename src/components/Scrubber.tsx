import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { TimeBucket } from '../api/client';

const HIDE_MS = 1500;
const LABEL_GAP = 26; // min px between year labels
const REVEAL_ZONE = 70; // px from the right edge where the pointer reveals it
// Steps closer together than this are one gesture (held key / fast tapping):
// the label tracks every step, the grid only follows once it settles, so
// flying past months doesn't fetch each of them.
const BURST_MS = 400;
const SETTLE_MS = 200;
const YEAR_AFTER = 8; // steps into a burst, move by whole years

// "2026-07-01" is a calendar month, not an instant: going through Date.parse
// would read it as UTC and show June west of Greenwich.
function yearMonth(tb: string): [number, number] | null {
  const m = /^(\d{4})-(\d{1,2})/.exec(tb);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function formatBucket(tb: string, month: 'long' | 'short' = 'long'): string {
  const ym = yearMonth(tb);
  if (!ym) return tb;
  return new Date(ym[0], ym[1] - 1, 1).toLocaleDateString(undefined, { year: 'numeric', month });
}

const yearOf = (b: TimeBucket): number => (yearMonth(b.timeBucket) || [0])[0];

interface Props {
  buckets: TimeBucket[];
  // the grid's scroller; its children are the bucket sections, in order
  scrollRef: { current: HTMLDivElement | null };
  // bucket the grid is holding in place after a seek, or -1
  heldIndex: () => number;
  onSeek: (index: number) => void;
  // filled with a function that moves by one month (or year, when repeated)
  stepRef: { current: ((delta: 1 | -1) => void) | null };
}

// Month/year scrubber over the right edge of the grid. Shows while scrolling,
// draggable with the pointer; the remote's channel keys drive it via stepRef.
// Keeps its own state so scrolling never re-renders the grid.
export function Scrubber({ buckets, scrollRef, heldIndex, onSeek, stepRef }: Props) {
  const [index, setIndex] = useState(0);
  const [preview, setPreview] = useState<number | null>(null); // under the pointer
  const [visible, setVisible] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const cursor = useRef(0);
  const hideTimer = useRef(0);
  const seekTimer = useRef(0);
  const hovering = useRef(false);
  const dragging = useRef(false);
  const burst = useRef({ last: 0, count: 0 });

  const show = () => {
    setVisible(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!hovering.current && !dragging.current) setVisible(false);
    }, HIDE_MS);
  };

  const moveTo = (i: number) => {
    cursor.current = i;
    setIndex(i);
  };

  const seek = (i: number, delay: number) => {
    window.clearTimeout(seekTimer.current);
    seekTimer.current = 0;
    if (!delay) return onSeek(i);
    seekTimer.current = window.setTimeout(() => {
      seekTimer.current = 0;
      onSeek(i);
    }, delay);
  };

  stepRef.current = (delta) => {
    const now = Date.now();
    const b = burst.current;
    b.count = now - b.last < BURST_MS ? b.count + 1 : 0;
    b.last = now;
    const last = buckets.length - 1;
    let i = Math.max(0, Math.min(last, cursor.current + delta));
    if (b.count >= YEAR_AFTER) {
      const year = yearOf(buckets[cursor.current]);
      while (i > 0 && i < last && yearOf(buckets[i]) === year) i += delta;
    }
    show();
    if (i === cursor.current && !seekTimer.current) return;
    moveTo(i);
    seek(i, b.count ? SETTLE_MS : 0);
  };

  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      if (seekTimer.current || dragging.current) return; // heading elsewhere
      const held = heldIndex();
      moveTo(held >= 0 ? held : indexAt(sc));
    };
    const onScroll = () => {
      show();
      if (!raf) raf = requestAnimationFrame(sync);
    };
    const onMove = (e: MouseEvent) => {
      if (e.clientX > sc.getBoundingClientRect().right - REVEAL_ZONE) show();
    };
    sc.addEventListener('scroll', onScroll);
    sc.addEventListener('mousemove', onMove);
    return () => {
      sc.removeEventListener('scroll', onScroll);
      sc.removeEventListener('mousemove', onMove);
      cancelAnimationFrame(raf);
      window.clearTimeout(hideTimer.current);
      window.clearTimeout(seekTimer.current);
    };
  }, []);

  const indexAtPointer = (e: MouseEvent): number => {
    const r = trackRef.current!.getBoundingClientRect();
    const i = Math.floor(((e.clientY - r.top) / r.height) * buckets.length);
    return Math.max(0, Math.min(buckets.length - 1, i));
  };

  const onMouseDown = (e: MouseEvent) => {
    e.preventDefault(); // keep focus on the current thumbnail
    dragging.current = true;
    const drag = (ev: MouseEvent, delay: number) => {
      const i = indexAtPointer(ev);
      setPreview(i);
      if (i !== cursor.current || !delay) {
        moveTo(i);
        seek(i, delay);
      }
    };
    const onDrag = (ev: MouseEvent) => drag(ev, SETTLE_MS);
    const onUp = (ev: MouseEvent) => {
      window.removeEventListener('mousemove', onDrag);
      window.removeEventListener('mouseup', onUp);
      dragging.current = false;
      drag(ev, 0);
      if (!hovering.current) setPreview(null);
      show();
    };
    window.addEventListener('mousemove', onDrag);
    window.addEventListener('mouseup', onUp);
    drag(e, SETTLE_MS);
  };

  const years = useMemo(() => {
    const height = trackRef.current?.clientHeight || window.innerHeight - 112;
    const out: { year: number; at: number }[] = [];
    let prevYear = 0;
    let prevY = -Infinity;
    buckets.forEach((b, i) => {
      const year = yearOf(b);
      if (year === prevYear) return;
      prevYear = year;
      const at = (i + 0.5) / buckets.length;
      if (at * height - prevY < LABEL_GAP) return;
      prevY = at * height;
      out.push({ year, at });
    });
    return out;
  }, [buckets]);

  const shown = Math.min(preview ?? index, buckets.length - 1);

  return (
    <div
      class={'scrubber' + (visible ? ' visible' : '')}
      ref={trackRef}
      aria-hidden="true"
      onMouseDown={onMouseDown}
      onMouseMove={(e) => {
        hovering.current = true;
        setPreview(indexAtPointer(e));
        show();
      }}
      onMouseLeave={() => {
        hovering.current = false;
        if (!dragging.current) setPreview(null);
        show();
      }}
    >
      {years.map((y) => (
        <span class="scrubber-year" key={y.year} style={{ top: `${y.at * 100}%` }}>
          {y.year}
        </span>
      ))}
      <div class="scrubber-cursor" style={{ top: `${((shown + 0.5) / buckets.length) * 100}%` }}>
        <span class="scrubber-date">{formatBucket(buckets[shown].timeBucket, 'short')}</span>
      </div>
    </div>
  );
}

// Section at the top of the viewport. Binary search keeps it to a handful of
// layout reads per frame however many months there are.
function indexAt(sc: HTMLElement): number {
  const y = sc.scrollTop + sc.offsetTop + 60;
  let lo = 0;
  let hi = sc.children.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((sc.children[mid] as HTMLElement).offsetTop <= y) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}
