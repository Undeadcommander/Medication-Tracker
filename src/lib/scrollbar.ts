// The page's scroll bar. The browser's own is hidden (base.css), because on computers it takes width
// from the page and shifts it whenever the page grows. This one lies over the page's side padding,
// between the header and the bar at the bottom. The page itself still scrolls natively.
import '../styles/scrollbar.css';

const MIN_THUMB = 40;
/** On touch screens it shows while scrolling, and for this long after. */
const LINGER_MS = 900;

/** Where the thumb goes on a track, or null when everything fits on the screen. */
export function thumbFor(track: number, view: number, page: number, scrolled: number): { size: number; at: number } | null {
  if (page - view < 1 || track < MIN_THUMB * 1.5) return null;
  const size = Math.max(MIN_THUMB, (track * view) / page);
  const part = Math.min(1, Math.max(0, scrolled / (page - view))); // (iPhones scroll past the ends)
  return { size, at: part * (track - size) };
}

export function startScrollbar() {
  const page = document.documentElement;
  const bar = document.createElement('div');
  bar.className = 'scrollbar';
  bar.setAttribute('aria-hidden', 'true'); // (the keyboard and screen readers scroll the page itself)
  const thumb = document.createElement('div');
  bar.append(thumb);
  document.body.append(bar);

  let track = 0;
  let thumbSize = 0;
  const place = () => {
    const y = window.scrollY;
    const t = thumbFor(track, page.clientHeight, page.scrollHeight, y);
    bar.classList.toggle('is-needed', Boolean(t));
    if (!t) return;
    // During iOS rubber-banding the header moves down over the fixed thumb.
    // Clip the gap above it so the thumb doesn't appear split in two.
    bar.style.clipPath = y < 0 ? `inset(${-y}px 0 0)` : '';
    thumbSize = t.size;
    thumb.style.height = `${t.size}px`;
    thumb.style.transform = `translateY(${t.at}px)`;
  };
  const measure = () => {
    const header = document.querySelector<HTMLElement>('.topbar');
    const tabs = document.querySelector<HTMLElement>('.tabbar');
    // (On phones the header scrolls away with the page.)
    bar.style.top = `${header && getComputedStyle(header).position === 'sticky' ? header.offsetHeight : 0}px`;
    bar.style.bottom = `${tabs?.offsetHeight ?? 0}px`;
    track = bar.clientHeight;
    place();
  };

  let frame = 0;
  let linger: ReturnType<typeof setTimeout>;
  window.addEventListener(
    'scroll',
    () => {
      bar.classList.add('is-scrolling');
      clearTimeout(linger);
      linger = setTimeout(() => bar.classList.remove('is-scrolling'), LINGER_MS);
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    },
    { passive: true },
  );
  window.addEventListener('resize', measure);
  new ResizeObserver(measure).observe(document.body);

  // Drag the thumb, or press the track to go there.
  let grip: number | null = null; // where in the thumb it's held
  const drag = (e: PointerEvent) => {
    if (grip === null) return;
    const at = e.clientY - bar.getBoundingClientRect().top - grip;
    window.scrollTo(0, (at / (track - thumbSize)) * (page.scrollHeight - page.clientHeight));
  };
  const drop = () => {
    grip = null;
    bar.classList.remove('is-dragged');
  };
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection
    grip = e.target === thumb ? e.clientY - thumb.getBoundingClientRect().top : thumbSize / 2;
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('is-dragged');
    drag(e);
  });
  bar.addEventListener('pointermove', drag);
  bar.addEventListener('lostpointercapture', drop);

  measure();
}
