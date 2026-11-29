// Home page hero: an endless till receipt that hangs from above the page, bends towards the visitor
// and spills out of the frame. The paper is a stack of thin slices laid along a curve in 3D; each frame
// the curve is walked slice by slice, so the strip never tears and the paper can keep feeding.
// No library: works without GSAP. With reduced motion it is drawn once and stays still.

const SEG_H = 30;                // one printed line per slice
const BEND = 1.38;               // how far the paper turns towards the visitor at the bottom (radians)
const IDLE_SPEED = 9;            // px of paper per second once the intro has printed
const INTRO_MS = 3000;
const INTRO_LINES = 22;

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const finePointer = window.matchMedia('(pointer: fine)');

let stage = null;
let scene = null;
let scroller = null;
let nav = null;
let hero = null;
let els = [];
let lines = [];
let feed = 0;
let raf = 0;
let running = false;
let inView = true;
let lastT = 0;
let introT0 = 0;
let scrollBoost = 0;
let lastScrollTop = 0;
let tiltX = 0;
let tiltY = 0;
let aimX = 0;
let aimY = 0;
let geo = null;
let observer = null;
let wired = false;

const mod = (n, m) => ((n % m) + m) % m;
// The intro stops with the newest day's date line just below the top edge.
const introEnd = () => (Math.max(1, lines.length) - 1) * SEG_H + SEG_H * 0.6;
const smooth = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

function measure() {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  const narrow = w < 560;
  const curlAt = h * (narrow ? 0.5 : 0.44) + 80;   // arc length of the hanging part, measured from above the top edge
  const radius = Math.min(narrow ? 140 : 190, h * 0.22);
  const bend = narrow ? 0.95 : BEND;                // phones: a gentler bend, so the spill stays inside the stage
  const length = curlAt + radius * bend + h * 1.1;
  return { w, h, curlAt, radius, bend, count: Math.ceil(length / SEG_H) + 2, start: -80 };
}

// Heading of the paper at arc length s: straight down, a smooth bend, then a slow ripple across the spill.
function heading(s, t) {
  const { curlAt, radius } = geo;
  if (s <= curlAt) return 0;
  const into = s - curlAt;
  const bendLen = radius * geo.bend;
  const bend = geo.bend * smooth(into / bendLen);
  const spill = Math.max(0, into - bendLen * 0.6);
  const ripple = 0.13 * Math.sin(spill / 64 - t * 1.1) * Math.min(1, spill / 180);
  return bend + ripple;
}

function buildSlices() {
  scene.textContent = '';
  els = [];
  for (let i = 0; i < geo.count; i++) {
    const el = document.createElement('div');
    el.className = 'rb-seg';
    el.innerHTML = '<span class="rb-l"></span><span class="rb-r"></span><span class="rb-shade"></span>';
    el._k = null;
    el._l = el.children[0];
    el._r = el.children[1];
    el._shade = el.children[2];
    scene.appendChild(el);
    els.push(el);
  }
}

function paint(el, k) {
  if (el._k === k) return;
  el._k = k;
  const line = lines[mod(k, lines.length)] || { kind: 'gap' };
  el.dataset.kind = line.kind;
  el._l.textContent = line.left || '';
  el._r.textContent = line.right || '';
}

// Place every slice for the current feed and time.
function draw(t) {
  if (!lines.length) return;
  const n = els.length;
  const base = Math.floor(feed / SEG_H);
  const frac = feed - base * SEG_H;
  // The slice that starts at s = frac sits frac px further along than the top of the path.
  let y = geo.start + frac;
  let z = 0;
  for (let i = 0; i < n; i++) {
    const s = i * SEG_H + frac;
    const k = base - i;
    const el = els[mod(k, n)];
    paint(el, k);
    const a = heading(s + SEG_H / 2, t);
    el.style.transform = `translate3d(0,${y.toFixed(2)}px,${z.toFixed(2)}px) rotateX(${a.toFixed(4)}rad)`;
    // Light from a lamp above and in front: faces turned towards it are brighter, the bend's underside darker.
    // (The fade into the dark at the top is one smooth overlay in CSS, so the slices never band.)
    const lit = 0.85 * Math.cos(a) + 0.5 * Math.sin(a);
    const shade = 0.42 * (1 - Math.max(0, lit));
    el._shade.style.opacity = shade.toFixed(3);
    y += SEG_H * Math.cos(a);
    z += SEG_H * Math.sin(a);
  }
}

function frame(now) {
  raf = 0;
  if (!running) return;
  const t = now / 1000;
  const dt = Math.min(0.05, lastT ? t - lastT : 0);
  lastT = t;

  if (introT0) {
    const p = Math.min(1, (now - introT0) / INTRO_MS);
    const eased = 1 - Math.pow(1 - p, 4);
    feed = introEnd() - (1 - eased) * INTRO_LINES * SEG_H;
    if (p >= 1) introT0 = 0;
  } else {
    feed += IDLE_SPEED * dt + scrollBoost;
  }
  scrollBoost *= 0.82;

  tiltX += (aimX - tiltX) * 0.06;
  tiltY += (aimY - tiltY) * 0.06;
  scene.style.setProperty('--tilt-x', tiltX.toFixed(3));
  scene.style.setProperty('--tilt-y', tiltY.toFixed(3));

  draw(t);
  if (inView && !document.hidden) raf = requestAnimationFrame(frame);
}

function wake() {
  if (running && !raf && inView && !reducedMotion.matches) {
    lastT = 0;
    raf = requestAnimationFrame(frame);
  }
}

function onScroll() {
  const top = scroller.scrollTop;
  const delta = top - lastScrollTop;
  lastScrollTop = top;
  // The nav sits on the dark stage until the hero has scrolled past it.
  nav.classList.toggle('on-stage', top < hero.offsetHeight - nav.offsetHeight);
  nav.classList.toggle('scrolled', top > 8);
  if (!reducedMotion.matches) scrollBoost += Math.max(-6, Math.min(6, delta * 0.12));
}

function onPointer(e) {
  const r = stage.getBoundingClientRect();
  aimX = ((e.clientX - r.left) / r.width - 0.5) * 2;
  aimY = ((e.clientY - r.top) / r.height - 0.5) * 2;
}

function relayout() {
  if (!stage) return;
  geo = measure();
  if (els.length !== geo.count) buildSlices();
  else els.forEach((el) => { el._k = null; });
  draw(performance.now() / 1000);
}

function wire() {
  if (wired) return;
  wired = true;
  scroller.addEventListener('scroll', onScroll, { passive: true });
  if (finePointer.matches) hero.addEventListener('pointermove', onPointer);
  hero.addEventListener('pointerleave', () => { aimX = 0; aimY = 0; });
  new ResizeObserver(relayout).observe(stage);
  observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    wake();
  }, { root: scroller });
  observer.observe(stage);
  document.addEventListener('visibilitychange', wake);
  reducedMotion.addEventListener('change', () => { relayout(); wake(); });
}

// lines: [{ kind: 'brand' | 'day' | 'row' | 'rule' | 'gap', left, right }], oldest first.
export function setReceiptLines(next) {
  lines = next;
  if (!stage) return;
  els.forEach((el) => { el._k = null; });
  draw(performance.now() / 1000);
}

// Called every time the home page is shown; the intro prints a burst of paper, then it keeps feeding slowly.
export function startHero() {
  stage = document.getElementById('landing-stage');
  scene = document.getElementById('landing-ribbon');
  scroller = document.getElementById('landing-screen');
  nav = scroller.querySelector('.landing-nav');
  hero = scroller.querySelector('.landing-hero');
  geo = measure();
  buildSlices();
  wire();
  lastScrollTop = scroller.scrollTop;
  onScroll();
  running = true;
  if (reducedMotion.matches) {
    feed = introEnd();
    draw(0);
    return;
  }
  introT0 = performance.now();
  feed = introEnd() - INTRO_LINES * SEG_H;
  draw(0);
  wake();
}

export function isHeroRunning() {
  return running;
}

export function stopHero() {
  running = false;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
}
