// Behaviour for the "Creative / Interactive Work" section. Plain DOM, no animation library.
// Every frame reads layout first, then writes only transform / opacity, so nothing thrashes.

const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
const reduced = () => reducedQuery.matches;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function accentRGB() {
  const probe = document.createElement('span');
  probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#625df5';
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g)?.slice(0, 3).join(',') ?? '98,93,245';
  probe.remove();
  return rgb;
}

/** Calls fn when the site theme or the reduced-motion preference changes. */
function onEnvChange(fn: () => void) {
  new MutationObserver(fn).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  reducedQuery.addEventListener('change', fn);
}

/* ------------------------------------------------------------------ 01 · hero */

function initHero(track: HTMLElement) {
  const sticky = track.querySelector<HTMLElement>('.cw-hero-sticky')!;
  const hero = track.querySelector<HTMLElement>('.cw-hero')!;
  const canvas = track.querySelector<HTMLCanvasElement>('.cw-hero-canvas')!;
  const words = [...track.querySelectorAll<HTMLElement>('.cw-word')];
  const late = track.querySelector<HTMLElement>('.cw-hero-late')!;
  const bar = track.querySelector<HTMLElement>('.cw-hero-progress i')!;
  const zone = track.querySelector<HTMLElement>('.cw-magnet-zone')!;
  const magnet = track.querySelector<HTMLElement>('.cw-magnet')!;
  const ctx = canvas.getContext('2d')!;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');

  let w = 0, h = 0, dpr = 1, rgb = accentRGB();
  type Pt = { x: number; y: number; z: number; ox: number; oy: number };
  let pts: Pt[] = [];
  let pointer: { x: number; y: number } | null = null; // client coords
  let mag = { x: 0, y: 0 };
  let progress = 0, shown = -1, running = false, raf = 0, visible = false;

  const resize = () => {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = r.width; h = r.height;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const gap = w < 560 ? 26 : 30;
    pts = [];
    for (let y = -gap; y < h + gap * 4; y += gap)
      for (let x = gap / 2; x < w; x += gap) {
        // Deterministic pseudo-random depth per point, so layers don't shimmer on resize.
        const z = 0.25 + 0.75 * Math.abs(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453 % 1);
        pts.push({ x, y, z, ox: 0, oy: 0 });
      }
  };

  const readProgress = () => {
    const r = track.getBoundingClientRect();
    const span = r.height - sticky.offsetHeight;
    const top = parseFloat(getComputedStyle(sticky).top) || 0;
    return span > 0 ? clamp((top - r.top) / span, 0, 1) : 1;
  };

  const draw = (p: number, local: { x: number; y: number } | null, settle: number) => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const R = Math.min(170, w * 0.28);
    const layers: Path2D[] = [new Path2D(), new Path2D(), new Path2D()];
    for (const pt of pts) {
      let tx = 0, ty = 0;
      if (local) {
        const dx = pt.x - local.x, dy = pt.y - local.y, d = Math.hypot(dx, dy);
        if (d < R && d > 0.01) { const f = (1 - d / R) ** 2 * 42 * pt.z; tx = (dx / d) * f; ty = (dy / d) * f; }
      }
      pt.ox = lerp(pt.ox, tx, settle); pt.oy = lerp(pt.oy, ty, settle);
      // Parallax: near points (high z) travel further with scroll; a wave bends the grid as it goes.
      const x = pt.x + pt.ox;
      const y = pt.y + pt.oy - p * 140 * pt.z + Math.sin(pt.x * 0.011 + p * 5) * 14 * p;
      if (y < -4 || y > h + 4) continue;
      const layer = pt.z < 0.5 ? 0 : pt.z < 0.78 ? 1 : 2;
      const rad = 0.7 + pt.z * 1.3;
      layers[layer].moveTo(x + rad, y);
      layers[layer].arc(x, y, rad, 0, Math.PI * 2);
    }
    [0.18, 0.36, 0.62].forEach((a, i) => { ctx.fillStyle = `rgba(${rgb},${a})`; ctx.fill(layers[i]); });
  };

  const applyWords = (p: number) => {
    const n = words.length;
    words.forEach((el, i) => {
      const t = clamp((p - (i / n) * 0.62) / 0.2, 0, 1);
      el.style.opacity = String(0.12 + 0.88 * t);
      el.style.transform = `translate3d(0, ${(1 - t) * 0.35}em, 0)`;
    });
    const done = p > 0.78;
    if (done !== (shown === 1)) { late.classList.toggle('is-in', done); shown = done ? 1 : 0; }
    bar.style.transform = `scaleX(${p})`;
  };

  const frame = () => {
    raf = 0;
    // Reads
    const p = readProgress();
    const cr = canvas.getBoundingClientRect();
    const zr = finePointer.matches && pointer ? zone.getBoundingClientRect() : null;
    // Writes
    progress = lerp(progress, p, 0.18);
    const local = pointer ? { x: pointer.x - cr.left, y: pointer.y - cr.top } : null;
    draw(progress, local, 0.12);
    applyWords(progress);
    let mx = 0, my = 0;
    if (zr && pointer) {
      const dx = pointer.x - (zr.left + zr.width / 2), dy = pointer.y - (zr.top + zr.height / 2);
      if (Math.hypot(dx, dy) < Math.max(zr.width, zr.height) * 0.9) { mx = clamp(dx * 0.35, -22, 22); my = clamp(dy * 0.35, -16, 16); }
    }
    mag = { x: lerp(mag.x, mx, 0.2), y: lerp(mag.y, my, 0.2) };
    magnet.style.transform = `translate3d(${mag.x}px, ${mag.y}px, 0)`;
    (magnet.firstElementChild as HTMLElement).style.transform = `translate3d(${mag.x * 0.4}px, ${mag.y * 0.4}px, 0)`;
    if (running) raf = requestAnimationFrame(frame);
  };

  const renderStatic = () => {
    resize();
    pointer = null; progress = 0;
    draw(0.35, null, 1);
    words.forEach((el) => { el.style.opacity = '1'; el.style.transform = 'none'; });
    late.classList.add('is-in'); shown = 1;
    bar.style.transform = 'scaleX(1)';
    magnet.style.transform = ''; (magnet.firstElementChild as HTMLElement).style.transform = '';
  };

  const start = () => { if (!running && visible && !reduced()) { running = true; raf = requestAnimationFrame(frame); } };
  const stop = () => { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; };
  const refresh = () => { rgb = accentRGB(); if (reduced()) { stop(); renderStatic(); } else { resize(); shown = -1; start(); } };

  hero.addEventListener('pointermove', (e) => { pointer = { x: e.clientX, y: e.clientY }; }, { passive: true });
  hero.addEventListener('pointerleave', () => { pointer = null; }, { passive: true });
  hero.addEventListener('pointercancel', () => { pointer = null; }, { passive: true });
  new ResizeObserver(() => { resize(); if (reduced()) renderStatic(); }).observe(canvas);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) start(); else stop(); }).observe(track);
  onEnvChange(refresh);
  refresh();
}

/* ------------------------------------------------------------------ 02 · tilt */

function initTilt(stage: HTMLElement) {
  const card = stage.querySelector<HTMLElement>('.cw-card')!;
  const gloss = stage.querySelector<HTMLElement>('.cw-gloss i')!;
  const shade = stage.querySelector<HTMLElement>('.cw-shade')!;
  const floor = stage.querySelector<HTMLElement>('.cw-floor')!;
  const reset = stage.querySelector<HTMLButtonElement>('[data-cw-reset]')!;
  const LIMIT_X = 50, LIMIT_Y = 70;
  // Past the limit the card still follows, but at 30% — a rubber band, so the edge is felt, not hit.
  const rubber = (v: number, L: number) => (Math.abs(v) <= L ? v : Math.sign(v) * (L + (Math.abs(v) - L) * 0.3));

  let rx = 0, ry = 0, vx = 0, vy = 0; // degrees, degrees per second
  let drag: { id: number; x: number; y: number; rx: number; ry: number; t: number; lx: number; ly: number; touch: boolean } | null = null;
  let raf = 0, last = 0;

  const apply = () => {
    card.style.transform = `rotateX(${rx}deg) rotateY(${ry}deg)`;
    gloss.style.transform = `translate3d(${-ry * 1.6}px, ${rx * 1.6}px, 0)`;
    gloss.style.opacity = String(clamp(0.35 + (Math.abs(rx) + Math.abs(ry)) / 110, 0.35, 1));
    shade.style.opacity = String(clamp((Math.abs(rx) + Math.abs(ry)) / 140, 0, 0.45));
    floor.style.transform = `translate3d(${ry * 0.9}px, 0, 0) scale(${1 - Math.abs(ry) / 260}, ${1 - Math.abs(rx) / 200})`;
    floor.style.opacity = String(1 - (Math.abs(rx) + Math.abs(ry)) / 260);
  };

  // Underdamped spring back to rest: carries release velocity (inertia), overshoots slightly, settles.
  const step = (now: number) => {
    const dt = Math.min(0.032, (now - last) / 1000 || 0.016);
    last = now;
    const k = 70, c = 9;
    vx += (-k * rx - c * vx) * dt; vy += (-k * ry - c * vy) * dt;
    rx = rubber(rx + vx * dt, LIMIT_X + 12); ry = rubber(ry + vy * dt, LIMIT_Y + 12);
    apply();
    if (Math.abs(rx) + Math.abs(ry) < 0.05 && Math.abs(vx) + Math.abs(vy) < 0.5) { rx = ry = vx = vy = 0; apply(); raf = 0; return; }
    raf = requestAnimationFrame(step);
  };
  const settle = () => { if (reduced()) return; if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); } };
  const halt = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    halt();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, rx, ry, t: performance.now(), lx: e.clientX, ly: e.clientY, touch: e.pointerType !== 'mouse' };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add('is-dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const now = performance.now(), dt = Math.max(1, now - drag.t) / 1000;
    ry = rubber(drag.ry + (e.clientX - drag.x) * 0.45, LIMIT_Y);
    // Touch: vertical movement belongs to page scroll (touch-action: pan-y), so only X drag tilts.
    if (!drag.touch) rx = rubber(drag.rx - (e.clientY - drag.y) * 0.45, LIMIT_X);
    vy = lerp(vy, ((e.clientX - drag.lx) * 0.45) / dt, 0.5);
    vx = drag.touch ? 0 : lerp(vx, (-(e.clientY - drag.ly) * 0.45) / dt, 0.5);
    drag.t = now; drag.lx = e.clientX; drag.ly = e.clientY;
    apply();
  });
  const release = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (performance.now() - drag.t > 80) { vx = 0; vy = 0; } // held still before letting go: no fling
    vx = clamp(vx, -900, 900); vy = clamp(vy, -900, 900);
    drag = null;
    stage.classList.remove('is-dragging');
    settle();
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);

  card.addEventListener('keydown', (e) => {
    const map: Record<string, [number, number]> = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [1, 0], ArrowDown: [-1, 0] };
    if (e.key === 'Home') { e.preventDefault(); halt(); rx = ry = vx = vy = 0; apply(); return; }
    const d = map[e.key];
    if (!d) return;
    e.preventDefault();
    if (reduced()) { rx = clamp(rx + d[0] * 10, -LIMIT_X, LIMIT_X); ry = clamp(ry + d[1] * 10, -LIMIT_Y, LIMIT_Y); apply(); }
    else { vx += d[0] * 260; vy += d[1] * 260; settle(); }
  });
  reset.addEventListener('click', () => { halt(); if (reduced()) { rx = ry = vx = vy = 0; apply(); } else { vx = vy = 0; settle(); } });
  reducedQuery.addEventListener('change', () => { if (reduced()) { halt(); rx = ry = vx = vy = 0; apply(); } });
  apply();
}

/* ------------------------------------------------------- 03 · motion & type */

function initPageTransition(root: HTMLElement) {
  const index = root.querySelector<HTMLElement>('[data-page="index"]')!;
  const detail = root.querySelector<HTMLElement>('[data-page="detail"]')!;
  const name = root.querySelector<HTMLElement>('[data-detail-name]')!;
  const note = root.querySelector<HTMLElement>('[data-detail-note]')!;
  let busy = false;

  const go = async (from: HTMLElement, to: HTMLElement, focus: HTMLElement | null) => {
    if (busy) return;
    busy = true;
    const swap = () => { from.hidden = true; from.classList.remove('is-active', 'is-out'); to.hidden = false; to.classList.add('is-active'); };
    if (reduced()) { swap(); focus?.focus(); busy = false; return; }
    from.classList.add('is-out');                     // outgoing items fall away, staggered
    root.classList.add('is-wiping');                  // wipe rises from the bottom
    await wait(320);
    to.classList.add('is-pre');                       // incoming items start below, hidden
    swap();
    root.classList.replace('is-wiping', 'is-unwiping'); // wipe exits through the top
    void to.offsetWidth;                              // commit the start state before transitioning
    to.classList.remove('is-pre');
    focus?.focus({ preventScroll: true });
    await wait(480);
    root.classList.remove('is-unwiping');
    busy = false;
  };

  root.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((btn) => btn.addEventListener('click', () => {
    name.textContent = btn.querySelector('span')!.textContent;
    note.textContent = btn.querySelector('small')!.textContent;
    root.dataset.from = btn.dataset.go;
    go(index, detail, detail.querySelector<HTMLElement>('[data-back]'));
  }));
  root.querySelector<HTMLButtonElement>('[data-back]')!.addEventListener('click', () => {
    go(detail, index, index.querySelector<HTMLElement>(`[data-go="${root.dataset.from}"]`));
  });
}

function initStagger(list: HTMLElement, replay: HTMLButtonElement) {
  const show = () => list.classList.add('is-in');
  const io = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) { show(); io.disconnect(); } }, { threshold: 0.35 });
  if (reduced()) show(); else { list.classList.add('is-armed'); io.observe(list); }
  replay.addEventListener('click', () => {
    if (reduced()) return;
    list.classList.add('is-armed');
    list.classList.remove('is-in');
    void list.offsetWidth;
    show();
  });
}

export function initCreative() {
  const hero = document.querySelector<HTMLElement>('[data-cw-hero]');
  if (hero) initHero(hero);
  const tilt = document.querySelector<HTMLElement>('[data-cw-tilt]');
  if (tilt) initTilt(tilt);
  const pt = document.querySelector<HTMLElement>('[data-cw-pt]');
  if (pt) initPageTransition(pt);
  const list = document.querySelector<HTMLElement>('[data-cw-stagger]');
  const replay = document.querySelector<HTMLButtonElement>('[data-cw-replay]');
  if (list && replay) initStagger(list, replay);
}
