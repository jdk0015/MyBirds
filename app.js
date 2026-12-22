(() => {
  'use strict';

  const SPOTTED_STORAGE_KEY = 'vogelspotter_spotted_v1';
  const IMAGE_CACHE_KEY = 'vogelspotter_img_cache_v1';
  const THEME_STORAGE_KEY = 'vogelspotter_theme_v1';
  const NULL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const MAX_CONCURRENT_IMAGE_FETCHES = 4;
  const RENDER_BATCH_SIZE = 50;
  const SHEET_IMAGE_WIDTH = 960;
  const MILESTONES = new Set([1, 10, 25, 50, 100, 150, 200, 250, 300, 400, 500]);
  const EASE_IOS = 'cubic-bezier(0.32, 0.72, 0, 1)';

  // Minimalist SVG paths (24x24 viewBox) per category
  const CATEGORY_ICONS = {
    Alles:
      '<rect x="3" y="3" width="7.5" height="7.5" rx="2" />' +
      '<rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />' +
      '<rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />' +
      '<rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" />',
    Tuin:
      '<path d="M3 10.5 12 3l9 7.5" />' +
      '<path d="M5.5 9.5V19.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9.5" />',
    Bos:
      '<path d="M12 3 6.5 11h3.5L7 17h10l-3-6h3.5L12 3Z" />' +
      '<path d="M12 17v4" />',
    Water:
      '<path d="M2.5 9.5c2-2 4.2-2 6.2 0s4.2 2 6.2 0 4.2-2 6.6 0" />' +
      '<path d="M2.5 15.5c2-2 4.2-2 6.2 0s4.2 2 6.2 0 4.2-2 6.6 0" />',
    Roofvogel:
      '<path d="M4.5 7.5C6 10.5 6 14 4.5 17" />' +
      '<path d="M4.5 7.5C12.5 5.5 20 7.5 19.5 17C17.8 13 15.5 12.2 12.5 12.5H5.6" />' +
      '<path d="M14 12.5C12.5 15.5 9 17 4.5 17" />',
    'Weide & Kust':
      '<path d="M12 4.5v2" />' +
      '<path d="m5.6 7.6 1.4 1.4" />' +
      '<path d="m18.4 7.6-1.4 1.4" />' +
      '<path d="M6.5 16a5.5 5.5 0 0 1 11 0" />' +
      '<path d="M2.5 16h19" />' +
      '<path d="M5.5 19.5h13" />'
  };

  const FALLBACK_BIRD_PATHS =
    '<path d="M16 7h.01" />' +
    '<path d="M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20" />' +
    '<path d="m20 7 2 .5-2 .5" />' +
    '<path d="M10 18v3" />' +
    '<path d="M14 17.75V21" />' +
    '<path d="M7 18a6 6 0 0 0 3.84-10.61" />';

  const numberFormat = new Intl.NumberFormat('nl-NL');

  /** @type {Array<{id: string, dutchName: string, scientificName: string, category: string, _nameNorm: string, _wordsNorm: string[], _sciNorm: string, _catNorm: string}>} */
  let allBirds = [];
  let birdById = new Map();
  let birdIdSet = new Set();

  /** @type {Record<string, {spottedAt: string}>} */
  let spottedMap = loadJSON(SPOTTED_STORAGE_KEY, {});
  /** @type {Record<string, {url: string|null, fetchedAt: number}>} */
  let imageCache = loadJSON(IMAGE_CACHE_KEY, {});
  /** In-memory cache for the detail sheet (Wikipedia summary text + page link) */
  const summaryCache = new Map();

  let activeTab = 'discover'; // 'discover' | 'mylist'
  let activeCategory = 'Alles';
  let searchQuery = '';

  // Incremental rendering state (max 50 cards per batch)
  let currentFilteredBirds = [];
  let renderedCount = 0;

  // Image fetch queue & observers
  const pendingImageIds = new Set();
  const queuedImageIds = [];
  let activeFetchCount = 0;
  let imageObserver = null;
  let loadMoreObserver = null;

  // DOM elements
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('clear-search-btn');
  const categoryPillsEl = document.getElementById('category-pills');
  const birdListEl = document.getElementById('bird-list');
  const loadMoreSentinelEl = document.getElementById('load-more-sentinel');
  const emptyStateEl = document.getElementById('empty-state');
  const emptyTitleEl = document.getElementById('empty-title');
  const emptySubtitleEl = document.getElementById('empty-subtitle');
  const headerStatusEl = document.getElementById('header-status');
  const tabDiscoverBtn = document.getElementById('tab-discover');
  const tabMyListBtn = document.getElementById('tab-mylist');
  const myListBadgeEl = document.getElementById('mylist-badge');
  const themeToggleBtn = document.getElementById('theme-toggle-btn');
  const themeColorMeta = document.getElementById('theme-color-meta');

  /* ------------------------------------------------------------------ */
  /* Styles for the new pieces (self-contained, no HTML changes needed)  */
  /* ------------------------------------------------------------------ */

  function injectStyles() {
    const css = `
      :root {
        --vs-text: #111827;
        --vs-text-2: #3A3A3C;
        --vs-sub: #8E8E93;
        --vs-fill: #F2F3F5;
        --vs-sheet: rgba(255, 255, 255, 0.94);
        --vs-hair: rgba(0, 0, 0, 0.06);
        --vs-grab: rgba(60, 60, 67, 0.28);
        --vs-green: #34C759;
        --vs-green-rgb: 52, 199, 89;
        --vs-blue: #007AFF;
        --vs-backdrop: rgba(0, 0, 0, 0.18);
        --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Helvetica Neue", sans-serif;
      }
      html.dark {
        --vs-text: #F5F5F7;
        --vs-text-2: #D1D1D6;
        --vs-sub: #98989D;
        --vs-fill: #2C2C2E;
        --vs-sheet: rgba(28, 28, 30, 0.94);
        --vs-hair: rgba(255, 255, 255, 0.08);
        --vs-grab: rgba(235, 235, 245, 0.3);
        --vs-green: #30D158;
        --vs-green-rgb: 48, 209, 88;
        --vs-blue: #0A84FF;
        --vs-backdrop: rgba(0, 0, 0, 0.45);
      }

      /* Thumbnails: soft settle-in once loaded */
      .vs-img { opacity: 0; transform: scale(1.06); transition: opacity .35s ease, transform .6s ${EASE_IOS}; }
      .vs-img.is-loaded { opacity: 1; transform: none; }

      /* Card: the left part is one tappable button that opens the detail sheet */
      .vs-card-main {
        display: flex; align-items: center; gap: 14px; flex: 1; min-width: 0;
        background: none; border: 0; padding: 0; margin: 0; text-align: left;
        color: inherit; font: inherit; cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        transition: transform .18s ${EASE_IOS};
      }
      .vs-card-main:active { transform: scale(0.985); }

      /* Category control: one surface that glides to the active icon */
      #category-pills > button { position: relative; z-index: 1; }
      .vs-pill-indicator {
        position: absolute; left: 0; top: 0; z-index: 0; pointer-events: none;
        border-radius: 12px; background: #fff;
        box-shadow: 0 1px 2px rgba(0,0,0,.08), 0 0 0 .5px rgba(0,0,0,.04);
        transition: transform .38s ${EASE_IOS}, width .38s ${EASE_IOS}, opacity .2s ease;
        will-change: transform;
      }
      html.dark .vs-pill-indicator { background: #2C2C2E; box-shadow: none; }

      /* Header progress ring (Mijn lijst) */
      .vs-status { display: inline-flex; align-items: center; gap: 6px; }
      .vs-ring { width: 14px; height: 14px; flex-shrink: 0; transform: rotate(-90deg); }
      .vs-ring circle { fill: none; stroke-width: 2.4; }
      .vs-ring .vs-ring-track { stroke: currentColor; opacity: .18; }
      .vs-ring .vs-ring-fill { stroke: var(--vs-green); stroke-linecap: round; transition: stroke-dashoffset .6s ${EASE_IOS}; }

      /* Toast */
      .vs-toast {
        position: fixed; left: 50%; z-index: 90;
        bottom: calc(env(safe-area-inset-bottom, 0px) + 84px);
        transform: translate(-50%, 14px); opacity: 0; pointer-events: none;
        display: flex; align-items: center; gap: 12px;
        max-width: calc(100vw - 32px); padding: 10px 16px;
        border-radius: 999px; color: #fff;
        background: rgba(28, 28, 30, 0.86);
        -webkit-backdrop-filter: saturate(180%) blur(20px);
        backdrop-filter: saturate(180%) blur(20px);
        box-shadow: 0 8px 28px rgba(0,0,0,.18);
        font: 500 14px/1.25 var(--vs-font);
        transition: opacity .25s ease, transform .4s ${EASE_IOS};
      }
      html.dark .vs-toast { background: rgba(58, 58, 60, 0.9); }
      .vs-toast.has-action { padding: 6px 6px 6px 16px; }
      .vs-toast.is-visible { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
      .vs-toast-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .vs-toast button {
        flex-shrink: 0; border: 0; border-radius: 999px; padding: 7px 12px;
        background: rgba(255,255,255,.14); color: #fff; font: 600 13px/1 var(--vs-font);
        cursor: pointer; -webkit-tap-highlight-color: transparent;
      }
      .vs-toast button:active { background: rgba(255,255,255,.24); }

      /* Detail sheet */
      .vs-backdrop {
        position: fixed; inset: 0; z-index: 70; background: var(--vs-backdrop);
        opacity: 0; transition: opacity .35s ease;
      }
      .vs-backdrop.is-open { opacity: 1; }
      .vs-sheet {
        position: fixed; left: 0; right: 0; bottom: 0; z-index: 71;
        margin: 0 auto; max-width: 560px; max-height: 90vh; max-height: 90dvh;
        overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch;
        padding: 6px 20px calc(env(safe-area-inset-bottom, 0px) + 18px);
        border-radius: 26px 26px 0 0; color: var(--vs-text);
        background: var(--vs-sheet);
        -webkit-backdrop-filter: saturate(180%) blur(30px);
        backdrop-filter: saturate(180%) blur(30px);
        box-shadow: 0 -0.5px 0 var(--vs-hair), 0 -8px 30px rgba(0,0,0,.08);
        font-family: var(--vs-font);
        transform: translateY(100%);
        transition: transform .45s ${EASE_IOS};
        outline: none;
      }
      .vs-sheet.is-open { transform: translateY(0); }
      .vs-sheet.is-dragging { transition: none; }
      .vs-drag-zone { touch-action: none; padding-top: 2px; }
      .vs-grabber { width: 36px; height: 5px; border-radius: 3px; background: var(--vs-grab); margin: 0 auto 14px; }
      /* Photo: its own shape, never cropped, never larger than a modest band */
      .vs-hero {
        position: relative; height: min(200px, 26vh);
        display: flex; align-items: center; justify-content: center;
      }
      .vs-hero-ph {
        position: absolute; top: 0; bottom: 0; left: 50%; transform: translateX(-50%);
        width: min(100%, 266px); border-radius: 14px;
        background: var(--vs-fill); color: var(--vs-sub);
        display: flex; align-items: center; justify-content: center;
        transition: opacity .3s ease;
      }
      .vs-hero-ph svg { width: 34px; height: 34px; opacity: .5; }
      .vs-hero.has-photo .vs-hero-ph { opacity: 0; }
      .vs-hero img {
        position: relative; display: block; width: auto; height: auto;
        max-width: 100%; max-height: 100%; border-radius: 14px;
        -webkit-user-drag: none; user-select: none;
      }
      .vs-hero img:not([src]) { display: none; }
      .vs-sheet-titlerow { display: flex; align-items: center; gap: 12px; margin-top: 16px; }
      .vs-sheet-title { flex: 1; min-width: 0; margin: 0; font-size: 21px; font-weight: 650; letter-spacing: -0.018em; line-height: 1.2; }
      .vs-sheet-titlerow + .vs-sheet-sci { margin-top: 2px; }

      /* Song button: play/pause with a thin ring that fills while it plays */
      .vs-song {
        position: relative; flex-shrink: 0; width: 34px; height: 34px; padding: 0;
        border: 0; border-radius: 50%; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        background: var(--vs-fill); color: var(--vs-blue);
        -webkit-tap-highlight-color: transparent;
        transition: transform .18s ${EASE_IOS};
      }
      .vs-song[hidden] { display: none; }
      .vs-song:active { transform: scale(0.92); }
      .vs-song-icon { width: 13px; height: 13px; }
      .vs-song-ring { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); pointer-events: none; }
      .vs-song-ring circle { fill: none; stroke: var(--vs-blue); stroke-width: 2; stroke-linecap: round; opacity: 0; transition: opacity .2s ease; }
      .vs-song[data-state="playing"] .vs-song-ring circle,
      .vs-song[data-state="loading"] .vs-song-ring circle { opacity: 1; }
      .vs-song[data-state="loading"] .vs-song-ring { animation: vs-spin .9s linear infinite; }
      @keyframes vs-spin { from { transform: rotate(-90deg); } to { transform: rotate(270deg); } }
      

      /* Alphabet scrubber: only there while you scroll */
      .vs-scrubber {
        position: fixed; right: max(2px, env(safe-area-inset-right, 0px)); z-index: 50;
        width: 22px; padding: 6px 0; border-radius: 11px;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        touch-action: none; user-select: none; -webkit-user-select: none;
        opacity: 0; pointer-events: none; transition: opacity .25s ease, background-color .2s ease;
      }
      .vs-scrubber.is-visible { opacity: 1; pointer-events: auto; }
      .vs-scrubber.is-active { background: rgba(120, 120, 128, 0.14); }
      .vs-scrubber span {
        display: block; width: 100%; text-align: center;
        height: var(--vs-letter-h, 15px); line-height: var(--vs-letter-h, 15px);
        font: 600 11px/var(--vs-letter-h, 15px) var(--vs-font); color: var(--vs-blue);
      }
      .vs-scrub-bubble {
        position: fixed; right: 46px; z-index: 51; width: 56px; height: 56px; margin-top: -28px;
        border-radius: 50%; display: flex; align-items: center; justify-content: center;
        font: 700 26px/1 var(--vs-font); color: var(--vs-text);
        background: var(--vs-sheet);
        -webkit-backdrop-filter: saturate(180%) blur(20px); backdrop-filter: saturate(180%) blur(20px);
        box-shadow: 0 6px 24px rgba(0,0,0,.14), 0 0 0 .5px var(--vs-hair);
        opacity: 0; transform: scale(.8); pointer-events: none;
        transition: opacity .15s ease, transform .2s ${EASE_IOS};
      }
      .vs-scrub-bubble.is-visible { opacity: 1; transform: scale(1); }

      /* The little bird that flies to "Mijn lijst" */
      .vs-flyer {
        position: fixed; left: 0; top: 0; z-index: 95; width: 22px; height: 22px;
        margin: -11px 0 0 -11px; pointer-events: none; color: var(--vs-green);
        will-change: transform, opacity;
      }
      .vs-flyer svg {
        display: block; width: 100%; height: 100%; transform-origin: 50% 58%;
        animation: vs-flap .13s ease-in-out infinite alternate;
      }
      @keyframes vs-flap { to { transform: scaleY(0.3); } }
      .vs-sheet-sci { margin: 0; font-size: 14px; font-style: italic; color: var(--vs-sub); }
      .vs-sheet-extract { margin: 12px 0 0; font-size: 14.5px; line-height: 1.5; color: var(--vs-text-2); }
      .vs-sheet-extract.is-clamped {
        display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; cursor: pointer;
      }
      .vs-more {
        margin: 2px 0 0; padding: 0; border: 0; background: none; cursor: pointer;
        font: 500 14px/1.4 var(--vs-font); color: var(--vs-blue);
        -webkit-tap-highlight-color: transparent;
      }
      .vs-more[hidden] { display: none; }
      .vs-skel { display: block; height: 11px; margin: 9px 0; border-radius: 6px; background: var(--vs-fill); animation: vs-pulse 1.3s ease-in-out infinite; }
      @keyframes vs-pulse { 50% { opacity: .45; } }
      .vs-primary {
        margin-top: 18px; width: 100%; height: 46px; border: 0; border-radius: 14px;
        display: flex; align-items: center; justify-content: center; gap: 7px;
        font: 600 16px/1 var(--vs-font); cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        transition: background-color .25s ease, color .25s ease, transform .18s ${EASE_IOS};
        background: rgba(var(--vs-green-rgb), .13); color: var(--vs-green);
      }
      .vs-primary[aria-pressed="true"] { background: var(--vs-fill); color: var(--vs-text); }
      .vs-primary[aria-pressed="true"] svg { color: var(--vs-green); }
      .vs-primary:active { transform: scale(0.98); }
      .vs-primary svg { width: 17px; height: 17px; }
      .vs-sources { display: flex; justify-content: center; gap: 18px; margin-top: 12px; }
      .vs-sources:not(:has(a:not([hidden]))) { display: none; }
      .vs-sheet-link { font-size: 12px; color: var(--vs-sub); text-decoration: none; }
      .vs-sheet-link[hidden] { display: none; }

      .vs-card-main:focus-visible, .vs-primary:focus-visible, .vs-more:focus-visible, .vs-song:focus-visible, .vs-toast button:focus-visible, .vs-sheet-link:focus-visible {
        outline: 2px solid var(--vs-blue); outline-offset: 3px; border-radius: 14px;
      }

      @media (prefers-reduced-motion: reduce) {
        .vs-img, .vs-pill-indicator, .vs-toast, .vs-sheet, .vs-backdrop, .vs-ring .vs-ring-fill, .vs-card-main, .vs-primary, .vs-scrubber, .vs-scrub-bubble, .vs-song {
          transition-duration: .01ms !important;
        }
        .vs-skel, .vs-song[data-state="loading"] .vs-song-ring { animation: none; }
      }
    `;
    const style = document.createElement('style');
    style.id = 'vogelspotter-enhancements';
    style.textContent = css;
    document.head.appendChild(style);
  }

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function isDark() {
    return document.documentElement.classList.contains('dark');
  }

  function normalizeText(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }

  function plural(n, one, many) {
    return `${numberFormat.format(n)} ${n === 1 ? one : many}`;
  }

  function createSvg(paths, strokeWidth, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    svg.innerHTML = paths;
    return svg;
  }

  function createFallbackBirdSvg(className) {
    return createSvg(FALLBACK_BIRD_PATHS, 1.6, className || 'h-6 w-6 text-[#C7C7CC] dark:text-[#636366]');
  }

  function createCheckmarkSvg(className) {
    return createSvg('<polyline points="20 6 9 17 4 12" />', 2.75, className || 'h-4 w-4');
  }

  /* ------------------------------------------------------------------ */
  /* Haptics: vibrate on Android, native switch "tick" on iOS 18+        */
  /* ------------------------------------------------------------------ */

  let hapticLabel = null;

  function haptic() {
    try {
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate(8);
        return;
      }
      if (!hapticLabel) {
        hapticLabel = document.createElement('label');
        hapticLabel.setAttribute('aria-hidden', 'true');
        hapticLabel.style.display = 'none';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('switch', '');
        input.tabIndex = -1;
        hapticLabel.appendChild(input);
        document.body.appendChild(hapticLabel);
      }
      hapticLabel.click();
    } catch {
      // Haptics are a nicety; ignore when unsupported
    }
  }

  /* ------------------------------------------------------------------ */
  /* Theme                                                               */
  /* ------------------------------------------------------------------ */

  function applyTheme(isDarkTheme, persist) {
    document.documentElement.classList.toggle('dark', isDarkTheme);
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', isDarkTheme ? '#000000' : '#F8F9FA');
    }
    if (themeToggleBtn) {
      themeToggleBtn.setAttribute(
        'aria-label',
        isDarkTheme ? 'Schakel naar lichte modus' : 'Schakel naar donkere modus'
      );
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, isDarkTheme ? 'dark' : 'light');
      } catch {
        // Ignore storage errors
      }
    }
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      saved = null;
    }

    const mediaQuery = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    const initialDark = saved ? saved === 'dark' : Boolean(mediaQuery && mediaQuery.matches);
    applyTheme(initialDark, false);

    if (mediaQuery && mediaQuery.addEventListener) {
      mediaQuery.addEventListener('change', (e) => {
        try {
          if (!localStorage.getItem(THEME_STORAGE_KEY)) {
            applyTheme(e.matches, false);
          }
        } catch {
          applyTheme(e.matches, false);
        }
      });
    }

    if (themeToggleBtn) {
      themeToggleBtn.addEventListener('click', () => {
        applyTheme(!isDark(), true);
        haptic();
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Images (Wikipedia thumbnails, cached)                               */
  /* ------------------------------------------------------------------ */

  function getCachedImageUrl(birdId) {
    const entry = imageCache[birdId];
    if (!entry) return undefined; // not yet fetched
    if (entry.url) return entry.url;
    if (Date.now() - entry.fetchedAt < NULL_CACHE_TTL_MS) return null; // known missing
    return undefined; // expired null cache, retry
  }

  /** Wikimedia thumbs look like ".../320px-File.jpg"; ask for a sharper standard size. */
  function sharperImageUrl(url, width) {
    if (!url || !/\/\d+px-/.test(url)) return null;
    return url.replace(/\/\d+px-/, `/${width}px-`);
  }

  function updateCardImage(birdId, url) {
    if (!url) return;
    const img = birdListEl.querySelector(`img[data-bird-id="${CSS.escape(birdId)}"]`);
    if (img && img.dataset.loadedSrc !== url) {
      img.dataset.loadedSrc = url;
      img.src = url;
    }
    if (sheet.birdId === birdId) setSheetImage(url);
  }

  function enqueueImageFetch(bird) {
    const cached = getCachedImageUrl(bird.id);
    if (cached !== undefined) {
      if (cached) updateCardImage(bird.id, cached);
      return;
    }
    if (pendingImageIds.has(bird.id)) return;
    pendingImageIds.add(bird.id);
    queuedImageIds.push(bird);
    processImageQueue();
  }

  function processImageQueue() {
    while (activeFetchCount < MAX_CONCURRENT_IMAGE_FETCHES && queuedImageIds.length > 0) {
      const bird = queuedImageIds.shift();
      activeFetchCount += 1;
      fetchWikipediaThumbnail(bird).finally(() => {
        activeFetchCount -= 1;
        pendingImageIds.delete(bird.id);
        processImageQueue();
      });
    }
  }

  async function fetchWikipediaThumbnail(bird) {
    const titleSlug = encodeURIComponent(bird.scientificName.trim().replace(/\s+/g, '_'));
    const endpoint = `https://en.wikipedia.org/api/rest_v1/page/summary/${titleSlug}`;

    try {
      const response = await fetch(endpoint);
      if (!response.ok) {
        if (response.status === 404) {
          imageCache[bird.id] = { url: null, fetchedAt: Date.now() };
          saveJSON(IMAGE_CACHE_KEY, imageCache);
        }
        return;
      }

      const data = await response.json();
      const thumbUrl = data && data.thumbnail && data.thumbnail.source ? data.thumbnail.source : null;

      imageCache[bird.id] = { url: thumbUrl, fetchedAt: Date.now() };
      saveJSON(IMAGE_CACHE_KEY, imageCache);

      if (thumbUrl) updateCardImage(bird.id, thumbUrl);
    } catch {
      // Network error: leave uncached so it can retry later
    }
  }

  function setupObservers() {
    if (imageObserver) imageObserver.disconnect();
    if (loadMoreObserver) loadMoreObserver.disconnect();

    if ('IntersectionObserver' in window) {
      imageObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const card = entry.target;
            imageObserver.unobserve(card);
            const bird = birdById.get(card.dataset.birdId);
            if (bird) enqueueImageFetch(bird);
          }
        },
        { rootMargin: '260px 0px' }
      );

      loadMoreObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && renderedCount < currentFilteredBirds.length) {
              appendNextBatch();
            }
          }
        },
        { rootMargin: '320px 0px' }
      );
      loadMoreObserver.observe(loadMoreSentinelEl);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Filtering                                                           */
  /* ------------------------------------------------------------------ */

  function getMatchRank(bird, normalizedQuery) {
    if (!normalizedQuery) return 0;
    if (bird._nameNorm.startsWith(normalizedQuery)) return 0;
    if (bird._wordsNorm.some((w) => w.startsWith(normalizedQuery))) return 1;
    if (bird._nameNorm.includes(normalizedQuery)) return 2;
    if (bird._sciNorm.includes(normalizedQuery) || bird._catNorm.includes(normalizedQuery)) return 3;
    return -1;
  }

  function getFilteredBirds() {
    const q = normalizeText(searchQuery);
    const hasCategory = activeCategory !== 'Alles';
    const isMyList = activeTab === 'mylist';

    const matched = [];
    for (let i = 0; i < allBirds.length; i += 1) {
      const bird = allBirds[i];
      if (isMyList && !spottedMap[bird.id]) continue;
      if (hasCategory && bird.category !== activeCategory) continue;
      const rank = getMatchRank(bird, q);
      if (rank !== -1) matched.push({ bird, rank });
    }

    matched.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.bird.dutchName.localeCompare(b.bird.dutchName, 'nl');
    });

    return matched.map((entry) => entry.bird);
  }

  /* ------------------------------------------------------------------ */
  /* Category control with a gliding indicator                           */
  /* ------------------------------------------------------------------ */

  const PILL_ACTIVE_CLASS =
    'flex h-8 items-center justify-center rounded-xl text-[#111827] transition-colors active:scale-95 dark:text-[#F5F5F7]';
  const PILL_INACTIVE_CLASS =
    'flex h-8 items-center justify-center rounded-xl text-[#8E8E93] transition-colors hover:text-[#111827] active:scale-95 dark:text-[#8E8E93] dark:hover:text-[#F5F5F7]';

  let pillIndicatorEl = null;

  function getCategories() {
    const seen = new Set();
    const cats = ['Alles'];
    for (const bird of allBirds) {
      if (bird.category && !seen.has(bird.category)) {
        seen.add(bird.category);
        cats.push(bird.category);
      }
    }
    return cats;
  }

  function renderCategoryPills() {
    categoryPillsEl.innerHTML = '';
    if (getComputedStyle(categoryPillsEl).position === 'static') {
      categoryPillsEl.style.position = 'relative';
    }

    pillIndicatorEl = document.createElement('div');
    pillIndicatorEl.className = 'vs-pill-indicator';
    pillIndicatorEl.setAttribute('aria-hidden', 'true');
    categoryPillsEl.appendChild(pillIndicatorEl);

    for (const cat of getCategories()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = cat;
      btn.dataset.category = cat;
      btn.setAttribute('aria-label', cat);
      btn.setAttribute('role', 'tab');
      btn.appendChild(createSvg(CATEGORY_ICONS[cat] || CATEGORY_ICONS.Alles, 1.85, 'h-[17px] w-[17px]'));
      btn.addEventListener('click', () => selectCategory(cat));
      categoryPillsEl.appendChild(btn);
    }

    updateCategoryPills(false);

    if ('ResizeObserver' in window) {
      new ResizeObserver(() => updateCategoryPills(false)).observe(categoryPillsEl);
    } else {
      window.addEventListener('resize', () => updateCategoryPills(false));
    }
  }

  function updateCategoryPills(animate) {
    let activeBtn = null;
    for (const btn of categoryPillsEl.querySelectorAll('button[data-category]')) {
      const isActive = btn.dataset.category === activeCategory;
      btn.className = isActive ? PILL_ACTIVE_CLASS : PILL_INACTIVE_CLASS;
      btn.setAttribute('aria-selected', String(isActive));
      if (isActive) activeBtn = btn;
    }
    moveIndicator(activeBtn, animate);
  }

  function moveIndicator(activeBtn, animate) {
    if (!pillIndicatorEl) return;
    if (!activeBtn || activeBtn.offsetWidth === 0) {
      pillIndicatorEl.style.opacity = '0';
      return;
    }
    if (!animate) pillIndicatorEl.style.transition = 'none';
    pillIndicatorEl.style.opacity = '1';
    pillIndicatorEl.style.width = `${activeBtn.offsetWidth}px`;
    pillIndicatorEl.style.height = `${activeBtn.offsetHeight}px`;
    pillIndicatorEl.style.transform = `translate(${activeBtn.offsetLeft}px, ${activeBtn.offsetTop}px)`;
    if (!animate) {
      void pillIndicatorEl.offsetWidth; // commit position before re-enabling transitions
      pillIndicatorEl.style.transition = '';
    }

    // If the control scrolls sideways, keep the active icon in view
    if (categoryPillsEl.scrollWidth > categoryPillsEl.clientWidth + 1) {
      const target = activeBtn.offsetLeft - (categoryPillsEl.clientWidth - activeBtn.offsetWidth) / 2;
      categoryPillsEl.scrollTo({ left: Math.max(0, target), behavior: animate ? 'smooth' : 'auto' });
    }
  }

  function selectCategory(cat) {
    if (activeCategory === cat) return;
    activeCategory = cat;
    haptic();
    window.scrollTo({ top: 0, behavior: 'instant' });
    updateCategoryPills(!prefersReducedMotion());
    renderList({ fade: true });
  }

  /* ------------------------------------------------------------------ */
  /* Toast                                                               */
  /* ------------------------------------------------------------------ */

  let toastEl = null;
  let toastTimer = 0;

  function showToast(message, action) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'vs-toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastEl);
    }

    clearTimeout(toastTimer);
    toastEl.textContent = '';

    const text = document.createElement('span');
    text.className = 'vs-toast-text';
    text.textContent = message;
    toastEl.appendChild(text);

    toastEl.classList.toggle('has-action', Boolean(action));
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        hideToast();
        action.onClick();
      });
      toastEl.appendChild(btn);
    }

    void toastEl.offsetWidth;
    toastEl.classList.add('is-visible');
    toastTimer = setTimeout(hideToast, action ? 4500 : 2600);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (toastEl) toastEl.classList.remove('is-visible');
  }

  /* ------------------------------------------------------------------ */
  /* Spotting                                                            */
  /* ------------------------------------------------------------------ */

  function setSpotted(birdId, entry) {
    if (entry) spottedMap[birdId] = entry;
    else delete spottedMap[birdId];
    saveJSON(SPOTTED_STORAGE_KEY, spottedMap);
  }

  /** @param {HTMLElement} [sourceEl] where the flight to "Mijn lijst" starts */
  function toggleSpotted(birdId, sourceEl) {
    const bird = birdById.get(birdId);
    if (!bird) return;
    const previous = spottedMap[birdId] || null;

    haptic();

    if (previous) {
      setSpotted(birdId, null);
      if (activeTab === 'mylist') removeCardAnimated(birdId);
      else syncCardState(birdId, false);

      showToast(`${bird.dutchName} verwijderd`, {
        label: 'Ongedaan maken',
        onClick: () => {
          setSpotted(birdId, previous);
          haptic();
          if (activeTab === 'mylist') renderList({ minCount: renderedCount + 1 });
          else syncCardState(birdId, true, true);
          syncSheet();
          updateCountersAndTabs();
        }
      });
    } else {
      setSpotted(birdId, { spottedAt: new Date().toISOString() });
      if (activeTab === 'mylist') renderList({ minCount: renderedCount + 1 });
      else syncCardState(birdId, true, true);

      const count = getSpottedCount();
      const celebrate = () => {
        if (MILESTONES.has(count) && spottedMap[birdId]) {
          showToast(count === 1 ? 'Je eerste soort gespot' : `Je ${numberFormat.format(count)}e soort gespot`);
        }
      };
      if (!flyToMyList(sourceEl, celebrate)) {
        bumpBadge();
        celebrate();
      }
    }

    syncSheet();
    updateCountersAndTabs();
  }

  function findCard(birdId) {
    return birdListEl.querySelector(`article[data-bird-id="${CSS.escape(birdId)}"]`);
  }

  function syncCardState(birdId, isSpotted, animate) {
    const card = findCard(birdId);
    if (!card) return;
    const btn = card.querySelector('.vs-check');
    if (btn) {
      applyCheckButtonStyle(btn, isSpotted, animate);
      if (animate && isSpotted) ripple(btn);
    }
  }

  function ripple(el) {
    if (prefersReducedMotion() || typeof el.animate !== 'function') return;
    const rgb = isDark() ? '48, 209, 88' : '52, 199, 89';
    el.animate(
      [
        { boxShadow: `0 0 0 0 rgba(${rgb}, 0.45)` },
        { boxShadow: `0 0 0 12px rgba(${rgb}, 0)` }
      ],
      { duration: 600, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    );
  }

  /* ------------------------------------------------------------------ */
  /* Spot flight: a small bird flies from the checkmark to "Mijn lijst"   */
  /* ------------------------------------------------------------------ */

  const FLYER_PATH =
    '<path fill="currentColor" stroke="none" d="M1.5 10.4c2.7-1.7 5.8-1.5 8.4.8L12 13.1l2-1.8c2.7-2.4 6-2.6 8.6-.9-3 .2-5.5 1.6-7.3 3.9l-2.3 2.3a1.4 1.4 0 0 1-2 0l-2.4-2.3C6.8 12 4.4 10.6 1.5 10.4Z" />';

  let birdsInFlight = 0;

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }

  function bumpBadge() {
    if (prefersReducedMotion() || typeof myListBadgeEl.animate !== 'function') return;
    myListBadgeEl.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.45)' }, { transform: 'scale(0.92)' }, { transform: 'scale(1)' }],
      { duration: 460, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' }
    );
  }

  /**
   * Returns false when no flight happens (reduced motion, no visible tab bar),
   * so the caller can update things right away instead.
   */
  function flyToMyList(sourceEl, onLand) {
    if (!sourceEl || prefersReducedMotion() || typeof document.body.animate !== 'function') return false;

    const badgeVisible = myListBadgeEl.offsetWidth > 0 && myListBadgeEl.offsetHeight > 0;
    const targetEl = badgeVisible ? myListBadgeEl : tabMyListBtn;
    const from = centerOf(sourceEl);
    const to = centerOf(targetEl);
    if (!from.w || !to.w) return false;

    const flyer = document.createElement('div');
    flyer.className = 'vs-flyer';
    flyer.setAttribute('aria-hidden', 'true');
    flyer.appendChild(createSvg(FLYER_PATH, 0, ''));
    document.body.appendChild(flyer);

    // A soft arc: up and out first, then a glide down into the tab
    const dx = to.x - from.x;
    const ctrl = {
      x: from.x + dx * 0.35 + (dx >= 0 ? 50 : -50),
      y: Math.max(48, Math.min(from.y, to.y) - 110)
    };
    const point = (t) => ({
      x: (1 - t) * (1 - t) * from.x + 2 * (1 - t) * t * ctrl.x + t * t * to.x,
      y: (1 - t) * (1 - t) * from.y + 2 * (1 - t) * t * ctrl.y + t * t * to.y
    });
    const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

    const steps = 28;
    const frames = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = easeInOut(i / steps);
      const p = point(t);
      const ahead = point(Math.min(1, t + 0.02));
      const behind = point(Math.max(0, t - 0.02));
      let angle = (Math.atan2(ahead.y - behind.y, ahead.x - behind.x) * 180) / Math.PI;
      // Keep the bird upright when it heads left
      const flip = Math.abs(angle) > 90 ? -1 : 1;
      if (flip === -1) angle += 180;
      angle = Math.max(-35, Math.min(35, angle > 180 ? angle - 360 : angle));

      const progress = i / steps;
      const scale = progress < 0.2 ? 0.5 + progress * 3 : 1.1 - (progress - 0.2) * 0.7;
      const opacity = progress < 0.08 ? progress / 0.08 : progress > 0.9 ? (1 - progress) / 0.1 : 1;

      frames.push({
        transform: `translate(${p.x}px, ${p.y}px) rotate(${angle}deg) scale(${scale * flip}, ${scale})`,
        opacity
      });
    }

    birdsInFlight += 1;
    const flight = flyer.animate(frames, { duration: 860, easing: 'linear', fill: 'forwards' });

    let landed = false;
    const land = () => {
      if (landed) return;
      landed = true;
      flyer.remove();
      birdsInFlight = Math.max(0, birdsInFlight - 1);
      updateCountersAndTabs();
      bumpBadge();
      if (typeof onLand === 'function') onLand();
    };
    flight.onfinish = land;
    flight.oncancel = land;
    setTimeout(land, 1400); // safety net if the animation is interrupted

    return true;
  }

  function removeCardAnimated(birdId) {
    const idx = currentFilteredBirds.findIndex((b) => b.id === birdId);
    if (idx !== -1) {
      currentFilteredBirds.splice(idx, 1);
      if (idx < renderedCount) renderedCount -= 1;
      updateScrubber();
    }

    if (currentFilteredBirds.length === 0) {
      renderList();
      return;
    }

    const card = findCard(birdId);
    if (!card) {
      updateLoadMoreSentinel();
      return;
    }

    if (prefersReducedMotion() || typeof card.animate !== 'function') {
      card.remove();
      updateLoadMoreSentinel();
      return;
    }

    const cs = getComputedStyle(card);
    const listStyle = getComputedStyle(birdListEl);
    const gap = parseFloat(listStyle.rowGap) || 0;
    card.style.overflow = 'hidden';
    card.style.pointerEvents = 'none';

    const anim = card.animate(
      [
        {
          height: `${card.offsetHeight}px`,
          opacity: 1,
          transform: 'scale(1)',
          paddingTop: cs.paddingTop,
          paddingBottom: cs.paddingBottom,
          marginBottom: cs.marginBottom
        },
        {
          height: '0px',
          opacity: 0,
          transform: 'scale(0.96)',
          paddingTop: '0px',
          paddingBottom: '0px',
          marginBottom: `-${gap}px`
        }
      ],
      { duration: 320, easing: EASE_IOS, fill: 'forwards' }
    );
    anim.onfinish = () => {
      card.remove();
      updateLoadMoreSentinel();
    };
  }

  function applyCheckButtonStyle(btn, isSpotted, animate) {
    btn.setAttribute('aria-pressed', String(isSpotted));
    btn.setAttribute('aria-label', isSpotted ? 'Verwijder uit gespotte vogels' : 'Markeer als gespot');

    if (isSpotted) {
      btn.className =
        'vs-check flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#34C759] bg-[#34C759] text-white shadow-[0_2px_6px_rgba(52,199,89,0.28)] transition active:scale-90 dark:border-[#30D158] dark:bg-[#30D158] dark:shadow-[0_2px_8px_rgba(48,209,88,0.25)]' +
        (animate ? ' animate-check-pop' : '');
      btn.innerHTML = '';
      btn.appendChild(createCheckmarkSvg());
    } else {
      btn.className =
        'vs-check flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-[1.75px] border-[#D1D5DB] bg-white text-transparent transition hover:border-[#34C759]/60 active:scale-90 dark:border-[#48484A] dark:bg-[#1C1C1E] dark:hover:border-[#30D158]/60';
      btn.innerHTML = '';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Cards & list                                                        */
  /* ------------------------------------------------------------------ */

  function createBirdCard(bird) {
    const isSpotted = Boolean(spottedMap[bird.id]);
    const cachedUrl = getCachedImageUrl(bird.id);

    const card = document.createElement('article');
    card.dataset.birdId = bird.id;
    card.setAttribute('role', 'listitem');
    card.className =
      'flex items-center gap-3 rounded-2xl border border-black/[0.05] bg-white px-3 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors dark:border-white/[0.08] dark:bg-[#1C1C1E] dark:shadow-none';

    // Left + center: one button that opens the detail sheet
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'vs-card-main';
    main.setAttribute('aria-label', `${bird.dutchName}, details bekijken`);
    main.addEventListener('click', () => openSheet(bird.id, main));

    const thumbWrap = document.createElement('div');
    thumbWrap.className =
      'relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#F2F3F5] dark:bg-[#2C2C2E]';
    thumbWrap.appendChild(createFallbackBirdSvg());

    const img = document.createElement('img');
    img.dataset.birdId = bird.id;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.className = 'vs-img absolute inset-0 h-full w-full object-cover';
    img.addEventListener('load', () => img.classList.add('is-loaded'));
    img.addEventListener('error', () => img.classList.remove('is-loaded'));
    if (cachedUrl) {
      img.dataset.loadedSrc = cachedUrl;
      img.src = cachedUrl;
    }
    thumbWrap.appendChild(img);

    const infoWrap = document.createElement('div');
    infoWrap.className = 'min-w-0 flex-1';

    const nameEl = document.createElement('h2');
    nameEl.className =
      'truncate text-[16px] font-semibold leading-snug tracking-[-0.01em] text-[#111827] dark:text-[#F5F5F7]';
    nameEl.textContent = bird.dutchName;

    const sciEl = document.createElement('p');
    sciEl.className = 'mt-0.5 truncate text-[13px] italic text-[#8E8E93] dark:text-[#98989D]';
    sciEl.textContent = bird.scientificName;

    infoWrap.appendChild(nameEl);
    infoWrap.appendChild(sciEl);
    main.appendChild(thumbWrap);
    main.appendChild(infoWrap);
    card.appendChild(main);

    // Right: circular checkmark toggle
    const checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    applyCheckButtonStyle(checkBtn, isSpotted, false);
    checkBtn.addEventListener('click', () => toggleSpotted(bird.id, checkBtn));
    card.appendChild(checkBtn);

    return card;
  }

  function updateLoadMoreSentinel() {
    const remaining = currentFilteredBirds.length - renderedCount;
    loadMoreSentinelEl.innerHTML = '';

    if (remaining <= 0) {
      loadMoreSentinelEl.classList.add('hidden');
      return;
    }

    loadMoreSentinelEl.classList.remove('hidden');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'rounded-full px-4 py-1.5 text-[13px] font-medium text-[#8E8E93] transition hover:text-[#111827] active:scale-95 dark:text-[#98989D] dark:hover:text-[#F5F5F7]';
    btn.textContent = `Toon nog ${plural(remaining, 'vogel', 'vogels')}`;
    btn.addEventListener('click', appendNextBatch);
    loadMoreSentinelEl.appendChild(btn);
  }

  function appendNextBatch() {
    if (renderedCount >= currentFilteredBirds.length) return;

    const start = renderedCount;
    const end = Math.min(start + RENDER_BATCH_SIZE, currentFilteredBirds.length);
    const fragment = document.createDocumentFragment();

    for (let i = start; i < end; i += 1) {
      const bird = currentFilteredBirds[i];
      const card = createBirdCard(bird);
      fragment.appendChild(card);

      if (getCachedImageUrl(bird.id) === undefined) {
        if (i < start + 10 || !imageObserver) enqueueImageFetch(bird);
        else imageObserver.observe(card);
      }
    }

    birdListEl.appendChild(fragment);
    renderedCount = end;
    updateLoadMoreSentinel();
  }

  function showEmptyState(title, subtitle) {
    birdListEl.classList.add('hidden');
    loadMoreSentinelEl.classList.add('hidden');
    emptyStateEl.classList.remove('hidden');
    emptyStateEl.classList.add('flex');
    emptyTitleEl.textContent = title;
    emptySubtitleEl.textContent = subtitle;
  }

  /**
   * @param {{fade?: boolean, minCount?: number}} [options]
   *   fade: soft cross-fade (tab/category switches)
   *   minCount: render at least this many cards, so the scroll position survives a rebuild
   */
  function renderList(options = {}) {
    currentFilteredBirds = getFilteredBirds();
    renderedCount = 0;
    setupObservers();
    birdListEl.innerHTML = '';

    if (currentFilteredBirds.length === 0) {
      const q = searchQuery.trim();
      if (activeTab === 'mylist' && getSpottedCount() === 0) {
        showEmptyState(
          'Nog geen vogels gespot',
          'Tik in Ontdekken op het rondje naast een vogel. Hij verschijnt dan hier.'
        );
      } else if (q !== '') {
        showEmptyState(
          `Niets gevonden voor “${q}”`,
          'Probeer een deel van de naam, of zoek op de wetenschappelijke naam.'
        );
      } else if (activeTab === 'mylist') {
        showEmptyState(`Nog niets gespot in ${activeCategory}`, 'Kies een andere categorie of bekijk alles.');
      } else {
        showEmptyState('Geen vogels in deze categorie', 'Kies een andere categorie of bekijk alle soorten.');
      }
      updateScrubber();
      updateCountersAndTabs();
      return;
    }

    emptyStateEl.classList.add('hidden');
    emptyStateEl.classList.remove('flex');
    birdListEl.classList.remove('hidden');

    appendNextBatch();
    const target = Math.min(options.minCount || 0, currentFilteredBirds.length);
    while (renderedCount < target) appendNextBatch();

    if (options.fade && !prefersReducedMotion() && typeof birdListEl.animate === 'function') {
      birdListEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    }

    updateScrubber();
    updateCountersAndTabs();
  }

  /* ------------------------------------------------------------------ */
  /* Detail sheet                                                        */
  /* ------------------------------------------------------------------ */

  const sheet = {
    built: false,
    isOpen: false,
    birdId: null,
    returnFocusEl: null,
    token: 0,
    backdrop: null,
    el: null,
    dragZone: null,
    hero: null,
    heroImg: null,
    more: null,
    title: null,
    sci: null,
    meta: null,
    extract: null,
    primary: null,
    link: null,
    song: null,
    songCredit: null
  };

  function buildSheet() {
    if (sheet.built) return;
    sheet.built = true;

    sheet.backdrop = document.createElement('div');
    sheet.backdrop.className = 'vs-backdrop';
    sheet.backdrop.hidden = true;
    sheet.backdrop.addEventListener('click', closeSheet);

    sheet.el = document.createElement('section');
    sheet.el.className = 'vs-sheet';
    sheet.el.hidden = true;
    sheet.el.tabIndex = -1;
    sheet.el.setAttribute('role', 'dialog');
    sheet.el.setAttribute('aria-modal', 'true');
    sheet.el.setAttribute('aria-labelledby', 'vs-sheet-title');

    sheet.dragZone = document.createElement('div');
    sheet.dragZone.className = 'vs-drag-zone';
    const grabber = document.createElement('div');
    grabber.className = 'vs-grabber';
    sheet.hero = document.createElement('div');
    sheet.hero.className = 'vs-hero';
    const placeholder = document.createElement('div');
    placeholder.className = 'vs-hero-ph';
    placeholder.appendChild(createFallbackBirdSvg(''));
    sheet.hero.appendChild(placeholder);
    sheet.heroImg = document.createElement('img');
    sheet.heroImg.alt = '';
    sheet.heroImg.decoding = 'async';
    sheet.heroImg.className = 'vs-img';
    sheet.heroImg.draggable = false;
    sheet.heroImg.addEventListener('load', () => {
      sheet.heroImg.classList.add('is-loaded');
      sheet.hero.classList.add('has-photo');
    });
    sheet.heroImg.addEventListener('error', () => sheet.heroImg.classList.remove('is-loaded'));
    sheet.hero.append(sheet.heroImg);
    sheet.dragZone.appendChild(grabber);
    sheet.dragZone.appendChild(sheet.hero);

    sheet.title = document.createElement('h2');
    sheet.title.id = 'vs-sheet-title';
    sheet.title.className = 'vs-sheet-title';

    sheet.song = createSongButton();
    sheet.song.addEventListener('click', toggleSong);

    const titleRow = document.createElement('div');
    titleRow.className = 'vs-sheet-titlerow';
    titleRow.append(sheet.title, sheet.song);

    sheet.sci = document.createElement('p');
    sheet.sci.className = 'vs-sheet-sci';


    sheet.extract = document.createElement('div');
    sheet.extract.className = 'vs-sheet-extract';
    sheet.extract.addEventListener('click', expandExtract);

    sheet.more = document.createElement('button');
    sheet.more.type = 'button';
    sheet.more.className = 'vs-more';
    sheet.more.textContent = 'Meer';
    sheet.more.hidden = true;
    sheet.more.addEventListener('click', expandExtract);

    sheet.primary = document.createElement('button');
    sheet.primary.type = 'button';
    sheet.primary.className = 'vs-primary';
    sheet.primary.addEventListener('click', () => {
      if (sheet.birdId) toggleSpotted(sheet.birdId, sheet.primary);
      if (sheet.primary.getAttribute('aria-pressed') === 'true') ripple(sheet.primary);
    });

    sheet.link = document.createElement('a');
    sheet.link.className = 'vs-sheet-link';
    sheet.link.target = '_blank';
    sheet.link.rel = 'noopener';
    sheet.link.textContent = 'Wikipedia';
    sheet.link.hidden = true;

    sheet.songCredit = document.createElement('a');
    sheet.songCredit.className = 'vs-sheet-link';
    sheet.songCredit.target = '_blank';
    sheet.songCredit.rel = 'noopener';
    sheet.songCredit.textContent = 'Geluid: Wikimedia Commons';
    sheet.songCredit.hidden = true;

    const sources = document.createElement('div');
    sources.className = 'vs-sources';
    sources.append(sheet.link, sheet.songCredit);

    sheet.el.append(sheet.dragZone, titleRow, sheet.sci, sheet.extract, sheet.more, sheet.primary, sources);
    document.body.append(sheet.backdrop, sheet.el);

    setupSheetDrag();

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sheet.isOpen) closeSheet();
    });
  }

  function setupSheetDrag() {
    let drag = null;

    sheet.dragZone.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      drag = { startY: e.clientY, dy: 0, lastY: e.clientY, lastT: performance.now(), velocity: 0 };
      sheet.el.classList.add('is-dragging');
      sheet.dragZone.setPointerCapture(e.pointerId);
    });

    sheet.dragZone.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const now = performance.now();
      drag.velocity = (e.clientY - drag.lastY) / Math.max(1, now - drag.lastT);
      drag.lastY = e.clientY;
      drag.lastT = now;
      // Free movement downwards, gentle resistance upwards
      const raw = e.clientY - drag.startY;
      drag.dy = raw > 0 ? raw : raw / 6;
      sheet.el.style.transform = `translateY(${drag.dy}px)`;
      const progress = Math.max(0, drag.dy) / Math.max(1, sheet.el.offsetHeight);
      sheet.backdrop.style.opacity = String(1 - progress);
    });

    const endDrag = () => {
      if (!drag) return;
      const shouldClose = drag.dy > 110 || drag.velocity > 0.6;
      drag = null;
      sheet.el.classList.remove('is-dragging');
      sheet.el.style.transform = '';
      sheet.backdrop.style.opacity = '';
      if (shouldClose) closeSheet();
    };

    sheet.dragZone.addEventListener('pointerup', endDrag);
    sheet.dragZone.addEventListener('pointercancel', endDrag);
  }

  function expandExtract() {
    sheet.extract.classList.remove('is-clamped');
    sheet.more.hidden = true;
  }

  /** Long descriptions start as three lines; "Meer" opens the rest. */
  function clampExtract() {
    sheet.extract.classList.add('is-clamped');
    sheet.more.hidden = true;
    requestAnimationFrame(() => {
      if (sheet.extract.scrollHeight > sheet.extract.clientHeight + 1) sheet.more.hidden = false;
      else sheet.extract.classList.remove('is-clamped');
    });
  }

  function setSheetImage(url) {
    if (!url || sheet.heroImg.dataset.src === url) return;
    sheet.heroImg.classList.remove('is-loaded');
    sheet.heroImg.dataset.src = url;
    sheet.heroImg.src = url;

    // Quietly swap in a sharper version once it has loaded
    const sharp = sharperImageUrl(url, SHEET_IMAGE_WIDTH);
    if (!sharp) return;
    const token = sheet.token;
    const pre = new Image();
    pre.decoding = 'async';
    pre.onload = () => {
      if (sheet.token !== token) return;
      sheet.heroImg.dataset.src = sharp;
      sheet.heroImg.src = sharp;
    };
    pre.src = sharp;
  }

  function syncSheet() {
    if (!sheet.isOpen || !sheet.birdId) return;
    const entry = spottedMap[sheet.birdId];

    sheet.primary.setAttribute('aria-pressed', String(Boolean(entry)));
    sheet.primary.textContent = '';
    if (entry) {
      sheet.primary.appendChild(createCheckmarkSvg(''));
      sheet.primary.appendChild(document.createTextNode('Gespot'));
      sheet.primary.setAttribute('aria-label', 'Gespot. Tik om te verwijderen.');
    } else {
      sheet.primary.appendChild(document.createTextNode('Markeer als gespot'));
      sheet.primary.removeAttribute('aria-label');
    }
  }

  async function fetchSheetSummary(bird) {
    if (summaryCache.has(bird.id)) return summaryCache.get(bird.id);

    const slug = encodeURIComponent(bird.scientificName.trim().replace(/\s+/g, '_'));
    // Dutch Wikipedia usually redirects scientific names to the Dutch article
    for (const lang of ['nl', 'en']) {
      try {
        const res = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${slug}`);
        if (!res.ok) continue;
        const data = await res.json();
        if (!data || data.type === 'disambiguation' || !data.extract) continue;
        const result = {
          extract: data.extract,
          thumb: data.thumbnail && data.thumbnail.source ? data.thumbnail.source : null,
          pageUrl:
            (data.content_urls && data.content_urls.mobile && data.content_urls.mobile.page) ||
            (data.content_urls && data.content_urls.desktop && data.content_urls.desktop.page) ||
            null
        };
        summaryCache.set(bird.id, result);
        return result;
      } catch {
        // Try the next language
      }
    }
    return null;
  }

  function openSheet(birdId, returnFocusEl) {
    const bird = birdById.get(birdId);
    if (!bird) return;
    buildSheet();

    sheet.token += 1;
    const token = sheet.token;
    sheet.birdId = birdId;
    sheet.isOpen = true;
    sheet.returnFocusEl = returnFocusEl || document.activeElement;

    // Content
    sheet.title.textContent = bird.dutchName;
    sheet.sci.textContent = bird.scientificName;
    sheet.heroImg.classList.remove('is-loaded');
    sheet.heroImg.removeAttribute('src');
    delete sheet.heroImg.dataset.src;
    sheet.hero.classList.remove('has-photo');
    sheet.link.hidden = true;
    stopSong();
    sheet.song.hidden = true;
    sheet.songCredit.hidden = true;
    hideScrubber(true);
    sheet.extract.textContent = '';
    sheet.extract.classList.remove('is-clamped');
    sheet.more.hidden = true;
    for (const w of ['100%', '94%', '62%']) {
      const bar = document.createElement('span');
      bar.className = 'vs-skel';
      bar.style.width = w;
      sheet.extract.appendChild(bar);
    }
    syncSheet();

    const cached = getCachedImageUrl(birdId);
    if (cached) setSheetImage(cached);
    else if (cached === undefined) enqueueImageFetch(bird);

    // Show
    sheet.backdrop.hidden = false;
    sheet.el.hidden = false;
    sheet.el.scrollTop = 0;
    document.documentElement.style.overflow = 'hidden';
    void sheet.el.offsetHeight;
    sheet.backdrop.classList.add('is-open');
    sheet.el.classList.add('is-open');
    sheet.el.focus({ preventScroll: true });

    fetchSheetSummary(bird).then((summary) => {
      if (sheet.token !== token) return;
      sheet.extract.textContent = summary ? summary.extract : '';
      if (summary) clampExtract();
      if (summary && summary.pageUrl) {
        sheet.link.href = summary.pageUrl;
        sheet.link.hidden = false;
      }
      if (summary && summary.thumb && !sheet.heroImg.dataset.src) setSheetImage(summary.thumb);
    });

    findSong(bird).then((song) => {
      if (sheet.token !== token || !song) return;
      sheet.song.dataset.src = song.src;
      sheet.song.hidden = false;
      if (song.page) {
        sheet.songCredit.href = song.page;
        sheet.songCredit.hidden = false;
      }
    });
  }

  function closeSheet() {
    if (!sheet.isOpen) return;
    sheet.isOpen = false;
    sheet.token += 1;
    sheet.backdrop.classList.remove('is-open');
    sheet.el.classList.remove('is-open');
    document.documentElement.style.overflow = '';
    stopSong();

    const focusEl = sheet.returnFocusEl;
    sheet.returnFocusEl = null;
    if (focusEl && document.contains(focusEl)) focusEl.focus({ preventScroll: true });

    const closingToken = sheet.token;
    setTimeout(() => {
      if (sheet.isOpen || sheet.token !== closingToken) return;
      sheet.backdrop.hidden = true;
      sheet.el.hidden = true;
      sheet.birdId = null;
    }, prefersReducedMotion() ? 0 : 460);
  }

  /* ------------------------------------------------------------------ */
  /* Bird song (Wikimedia Commons, no account or key needed)             */
  /* ------------------------------------------------------------------ */

  const songCache = new Map();
  const SONG_RING_C = 2 * Math.PI * 19;
  const PLAY_ICON = '<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l11-6.8a.8.8 0 0 0 0-1.4l-11-6.8A.8.8 0 0 0 8 5.2Z" fill="currentColor" stroke="none" />';
  const PAUSE_ICON =
    '<rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none" />' +
    '<rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none" />';

  let songAudio = null;
  let songFrame = 0;
  let audioProbe = null;

  function createSongButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vs-song';
    btn.hidden = true;

    const ns = 'http://www.w3.org/2000/svg';
    const ring = document.createElementNS(ns, 'svg');
    ring.setAttribute('viewBox', '0 0 40 40');
    ring.setAttribute('class', 'vs-song-ring');
    ring.setAttribute('aria-hidden', 'true');
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '20');
    circle.setAttribute('cy', '20');
    circle.setAttribute('r', '19');
    circle.setAttribute('stroke-dasharray', String(SONG_RING_C));
    circle.setAttribute('stroke-dashoffset', String(SONG_RING_C));
    ring.appendChild(circle);

    btn.appendChild(ring);
    btn.appendChild(createSvg(PLAY_ICON, 0, 'vs-song-icon'));
    btn.dataset.state = 'idle';
    btn.setAttribute('aria-label', 'Speel de zang af');
    return btn;
  }

  function setSongState(state) {
    const btn = sheet.song;
    if (!btn || btn.dataset.state === state) return;
    btn.dataset.state = state;
    const icon = btn.querySelector('.vs-song-icon');
    icon.innerHTML = state === 'idle' ? PLAY_ICON : PAUSE_ICON;
    btn.setAttribute('aria-label', state === 'idle' ? 'Speel de zang af' : 'Pauzeer de zang');
    if (state === 'loading') setSongProgress(0.25);
  }

  function setSongProgress(fraction) {
    const circle = sheet.song && sheet.song.querySelector('.vs-song-ring circle');
    if (circle) circle.setAttribute('stroke-dashoffset', String(SONG_RING_C * (1 - fraction)));
  }

  function tickSongProgress() {
    cancelAnimationFrame(songFrame);
    const step = () => {
      if (!songAudio || songAudio.paused) return;
      if (songAudio.duration > 0 && sheet.song.dataset.state === 'playing') {
        setSongProgress(songAudio.currentTime / songAudio.duration);
      }
      songFrame = requestAnimationFrame(step);
    };
    songFrame = requestAnimationFrame(step);
  }

  function ensureAudio() {
    if (songAudio) return songAudio;
    songAudio = new Audio();
    songAudio.preload = 'none';
    songAudio.addEventListener('playing', () => {
      setSongState('playing');
      tickSongProgress();
    });
    songAudio.addEventListener('waiting', () => setSongState('loading'));
    songAudio.addEventListener('pause', () => {
      cancelAnimationFrame(songFrame);
      setSongState('idle');
    });
    songAudio.addEventListener('ended', () => {
      songAudio.currentTime = 0;
      setSongProgress(0);
    });
    songAudio.addEventListener('error', () => {
      if (!songAudio.getAttribute('src')) return;
      cancelAnimationFrame(songFrame);
      setSongState('idle');
      setSongProgress(0);
      if (sheet.isOpen) showToast('Deze opname kan niet worden afgespeeld');
    });
    return songAudio;
  }

  function toggleSong() {
    const src = sheet.song.dataset.src;
    if (!src) return;
    const audio = ensureAudio();
    haptic();

    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (audio.dataset.src !== src) {
      audio.dataset.src = src;
      audio.src = src;
      setSongProgress(0);
    }
    setSongState('loading');
    const played = audio.play();
    if (played && typeof played.catch === 'function') {
      played.catch(() => {
        setSongState('idle');
        setSongProgress(0);
      });
    }
  }

  function stopSong() {
    cancelAnimationFrame(songFrame);
    if (songAudio) {
      songAudio.pause();
      songAudio.removeAttribute('src');
      delete songAudio.dataset.src;
      songAudio.load();
    }
    if (sheet.song) {
      setSongState('idle');
      setSongProgress(0);
      delete sheet.song.dataset.src;
    }
  }

  function canPlayType(type) {
    if (!type) return false;
    if (!audioProbe) audioProbe = document.createElement('audio');
    return audioProbe.canPlayType(type) !== '';
  }

  /** Prefer MP3 (works everywhere, also on iPhone), then anything this browser can play. */
  function pickPlayableSource(info) {
    if (!info) return null;
    const derivatives = Array.isArray(info.derivatives) ? info.derivatives : [];
    if (info.mime === 'audio/mpeg') return info.url;
    const mp3 = derivatives.find((d) => /audio\/mpeg/.test(d.type || ''));
    if (mp3) return mp3.src;
    if (canPlayType(info.mime)) return info.url;
    const other = derivatives.find((d) => canPlayType(d.type));
    return other ? other.src : null;
  }

  async function findSong(bird) {
    if (songCache.has(bird.id)) return songCache.get(bird.id);

    const sci = bird.scientificName.trim();
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      origin: '*',
      generator: 'search',
      gsrnamespace: '6',
      gsrlimit: '15',
      gsrsearch: `"${sci}" filetype:audio`,
      prop: 'videoinfo',
      viprop: 'url|mime|derivatives'
    });

    try {
      const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params.toString()}`);
      if (!res.ok) return null; // not cached, so it retries next time
      const data = await res.json();
      const pages = Object.values((data && data.query && data.query.pages) || {});
      const sciNorm = normalizeText(sci).replace(/[\s_]+/g, ' ');

      const candidates = [];
      for (const page of pages) {
        const title = normalizeText(page.title || '').replace(/[\s_]+/g, ' ');
        if (!title.includes(sciNorm)) continue; // only recordings of this species
        const info = page.videoinfo && page.videoinfo[0];
        const src = pickPlayableSource(info);
        if (!src) continue;
        let score = typeof page.index === 'number' ? page.index : 50;
        if (/\b(song|zang|gesang|chant|canto)\b/.test(title)) score -= 100; // song before calls
        if (/\b(call|calls|roep|alarm|flight)\b/.test(title)) score += 20;
        candidates.push({ src, page: info.descriptionurl || null, score });
      }

      candidates.sort((a, b) => a.score - b.score);
      const result = candidates.length ? { src: candidates[0].src, page: candidates[0].page } : null;
      songCache.set(bird.id, result);
      return result;
    } catch {
      return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Alphabet scrubber                                                   */
  /* ------------------------------------------------------------------ */

  const scrub = {
    el: null,
    bubble: null,
    letters: [],
    indexByLetter: new Map(),
    enabled: false,
    active: false,
    current: null,
    hideTimer: 0
  };

  function buildScrubber() {
    scrub.el = document.createElement('div');
    scrub.el.className = 'vs-scrubber';
    scrub.el.setAttribute('aria-hidden', 'true'); // a touch shortcut; the list itself stays fully accessible

    scrub.bubble = document.createElement('div');
    scrub.bubble.className = 'vs-scrub-bubble';
    scrub.bubble.setAttribute('aria-hidden', 'true');

    document.body.append(scrub.el, scrub.bubble);

    scrub.el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      scrub.active = true;
      scrub.current = null;
      clearTimeout(scrub.hideTimer);
      scrub.el.classList.add('is-active');
      scrub.el.setPointerCapture(e.pointerId);
      handleScrub(e.clientY);
    });
    scrub.el.addEventListener('pointermove', (e) => {
      if (scrub.active) handleScrub(e.clientY);
    });
    const end = () => {
      if (!scrub.active) return;
      scrub.active = false;
      scrub.current = null;
      scrub.el.classList.remove('is-active');
      scrub.bubble.classList.remove('is-visible');
      scrub.hideTimer = setTimeout(() => hideScrubber(), 1000);
    };
    scrub.el.addEventListener('pointerup', end);
    scrub.el.addEventListener('pointercancel', end);

    window.addEventListener('scroll', showScrubber, { passive: true });
    window.addEventListener('resize', () => {
      if (scrub.el.classList.contains('is-visible')) layoutScrubber();
    });
  }

  function letterOf(bird) {
    const c = bird._nameNorm.charAt(0).toUpperCase();
    return c >= 'A' && c <= 'Z' ? c : '#';
  }

  function updateScrubber() {
    if (!scrub.el) return;
    const letters = [];
    const indexByLetter = new Map();

    // Only for the plain alphabetical list; search results are ranked by relevance
    if (!searchQuery.trim() && currentFilteredBirds.length >= 25) {
      currentFilteredBirds.forEach((bird, i) => {
        const l = letterOf(bird);
        if (!indexByLetter.has(l)) {
          indexByLetter.set(l, i);
          letters.push(l);
        }
      });
    }

    scrub.indexByLetter = indexByLetter;
    scrub.enabled = letters.length >= 4;

    if (letters.join('') !== scrub.letters.join('')) {
      scrub.letters = letters;
      scrub.el.textContent = '';
      for (const l of letters) {
        const span = document.createElement('span');
        span.dataset.letter = l;
        span.textContent = l;
        scrub.el.appendChild(span);
      }
    }

    if (!scrub.enabled) hideScrubber(true);
  }

  function findPositionedAncestor(el, positions) {
    let node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      if (positions.includes(getComputedStyle(node).position)) return node;
      node = node.parentElement;
    }
    return null;
  }

  function getHeaderBottom() {
    const header = findPositionedAncestor(searchInput, ['sticky', 'fixed']);
    return header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  }

  function getTabBarHeight() {
    const bar = findPositionedAncestor(tabDiscoverBtn, ['fixed', 'sticky']);
    return bar ? Math.max(0, window.innerHeight - bar.getBoundingClientRect().top) : 0;
  }

  function layoutScrubber() {
    const top = getHeaderBottom() + 8;
    const bottom = getTabBarHeight() + 8;
    scrub.el.style.top = `${top}px`;
    scrub.el.style.bottom = `${bottom}px`;
    const available = window.innerHeight - top - bottom - 12;
    const perLetter = Math.max(9, Math.min(16, available / Math.max(1, scrub.letters.length)));
    scrub.el.style.setProperty('--vs-letter-h', `${perLetter}px`);
  }

  function showScrubber() {
    if (!scrub.el || !scrub.enabled || sheet.isOpen) return;
    if (!scrub.el.classList.contains('is-visible')) {
      layoutScrubber();
      scrub.el.classList.add('is-visible');
    }
    clearTimeout(scrub.hideTimer);
    if (!scrub.active) scrub.hideTimer = setTimeout(() => hideScrubber(), 1400);
  }

  function hideScrubber(force) {
    if (!scrub.el || (scrub.active && !force)) return;
    clearTimeout(scrub.hideTimer);
    scrub.el.classList.remove('is-visible', 'is-active');
    scrub.bubble.classList.remove('is-visible');
    if (force) scrub.active = false;
  }

  function handleScrub(y) {
    const spans = scrub.el.children;
    if (!spans.length) return;
    let pick = spans[spans.length - 1];
    for (const span of spans) {
      if (y < span.getBoundingClientRect().bottom) {
        pick = span;
        break;
      }
    }

    const rect = pick.getBoundingClientRect();
    const letter = pick.dataset.letter;
    scrub.bubble.textContent = letter;
    scrub.bubble.style.top = `${rect.top + rect.height / 2}px`;
    scrub.bubble.classList.add('is-visible');

    if (letter !== scrub.current) {
      scrub.current = letter;
      haptic();
      jumpToLetter(letter);
    }
  }

  function jumpToLetter(letter) {
    const idx = scrub.indexByLetter.get(letter);
    if (idx === undefined) return;
    while (renderedCount <= idx && renderedCount < currentFilteredBirds.length) appendNextBatch();
    const card = findCard(currentFilteredBirds[idx].id);
    if (!card) return;
    const y = card.getBoundingClientRect().top + window.scrollY - getHeaderBottom() - 10;
    window.scrollTo({ top: Math.max(0, y), behavior: 'instant' });
  }

  /* ------------------------------------------------------------------ */
  /* Header, tabs, badge                                                 */
  /* ------------------------------------------------------------------ */

  function getSpottedCount() {
    let count = 0;
    for (const id of Object.keys(spottedMap)) {
      if (birdIdSet.has(id)) count += 1;
    }
    return count;
  }

  function createProgressRing(fraction) {
    const ns = 'http://www.w3.org/2000/svg';
    const r = 6;
    const c = 2 * Math.PI * r;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'vs-ring');
    svg.setAttribute('aria-hidden', 'true');
    const track = document.createElementNS(ns, 'circle');
    track.setAttribute('class', 'vs-ring-track');
    const fill = document.createElementNS(ns, 'circle');
    fill.setAttribute('class', 'vs-ring-fill');
    for (const circle of [track, fill]) {
      circle.setAttribute('cx', '8');
      circle.setAttribute('cy', '8');
      circle.setAttribute('r', String(r));
    }
    fill.setAttribute('stroke-dasharray', String(c));
    fill.setAttribute('stroke-dashoffset', String(c * (1 - Math.min(1, Math.max(0, fraction)))));
    svg.append(track, fill);
    return svg;
  }

  function setHeaderStatus(text, fraction) {
    headerStatusEl.textContent = '';
    if (fraction === undefined) {
      headerStatusEl.textContent = text;
      return;
    }
    const wrap = document.createElement('span');
    wrap.className = 'vs-status';
    wrap.appendChild(createProgressRing(fraction));
    const label = document.createElement('span');
    label.textContent = text;
    wrap.appendChild(label);
    headerStatusEl.appendChild(wrap);
  }

  function setTabActive(btn, isActive) {
    btn.classList.toggle('text-[#007AFF]', isActive);
    btn.classList.toggle('dark:text-[#0A84FF]', isActive);
    btn.classList.toggle('text-[#8E8E93]', !isActive);
    btn.classList.toggle('dark:text-[#636366]', !isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }

  function updateCountersAndTabs() {
    const spottedCount = getSpottedCount();
    const total = allBirds.length;
    const hasCategory = activeCategory !== 'Alles';
    const q = searchQuery.trim();
    const shown = currentFilteredBirds.length;

    // While a bird is still in the air, the badge shows the count from before it took off
    const badgeCount = Math.max(0, spottedCount - birdsInFlight);
    myListBadgeEl.textContent = numberFormat.format(badgeCount);
    const hasAny = badgeCount > 0;
    myListBadgeEl.classList.toggle('bg-[#34C759]', hasAny);
    myListBadgeEl.classList.toggle('dark:bg-[#30D158]', hasAny);
    myListBadgeEl.classList.toggle('bg-[#AEAEB2]', !hasAny);
    myListBadgeEl.classList.toggle('dark:bg-[#48484A]', !hasAny);

    if (total === 0) return; // still loading

    if (activeTab === 'discover') {
      let text;
      if (q) text = plural(shown, 'resultaat', 'resultaten') + (hasCategory ? ` in ${activeCategory}` : '');
      else if (hasCategory) text = `${plural(shown, 'soort', 'soorten')} in ${activeCategory}`;
      else text = plural(total, 'soort', 'soorten');
      setHeaderStatus(text);
    } else {
      let text;
      if (q) text = plural(shown, 'resultaat', 'resultaten') + (hasCategory ? ` in ${activeCategory}` : '');
      else if (hasCategory) text = `${numberFormat.format(shown)} gespot in ${activeCategory}`;
      else text = `${numberFormat.format(spottedCount)} van ${numberFormat.format(total)} gespot`;
      setHeaderStatus(text, spottedCount / total);
    }

    setTabActive(tabDiscoverBtn, activeTab === 'discover');
    setTabActive(tabMyListBtn, activeTab === 'mylist');
  }

  function switchTab(nextTab) {
    if (activeTab === nextTab) {
      // Tapping the active tab again scrolls back to the top, like iOS
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
      return;
    }
    activeTab = nextTab;
    haptic();
    window.scrollTo({ top: 0, behavior: 'instant' });
    renderList({ fade: true });
  }

  /* ------------------------------------------------------------------ */
  /* Events & init                                                       */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    let searchFrame = 0;

    const runSearch = () => {
      cancelAnimationFrame(searchFrame);
      searchFrame = requestAnimationFrame(() => {
        window.scrollTo({ top: 0, behavior: 'instant' });
        renderList();
      });
    };

    const clearSearch = () => {
      searchQuery = '';
      searchInput.value = '';
      clearSearchBtn.classList.add('hidden');
      runSearch();
    };

    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      clearSearchBtn.classList.toggle('hidden', searchQuery.length === 0);
      runSearch();
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        clearSearch();
      } else if (e.key === 'Enter') {
        searchInput.blur(); // close the iOS keyboard
      }
    });

    clearSearchBtn.addEventListener('click', () => {
      clearSearch();
      searchInput.focus();
    });

    tabDiscoverBtn.addEventListener('click', () => switchTab('discover'));
    tabMyListBtn.addEventListener('click', () => switchTab('mylist'));
  }

  /* ------------------------------------------------------------------ */
  /* Launch: the first rows settle in one by one, like birds on a wire    */
  /* ------------------------------------------------------------------ */

  function landCardsOnLaunch() {
    if (prefersReducedMotion() || typeof birdListEl.animate !== 'function') return;

    const viewportBottom = window.innerHeight;
    const cards = [];
    for (const card of birdListEl.children) {
      if (card.getBoundingClientRect().top > viewportBottom) break;
      cards.push(card);
    }

    cards.forEach((card, i) => {
      card.animate(
        [
          { opacity: 0, transform: 'translateY(-12px)' },
          { opacity: 1, transform: 'translateY(1.5px)', offset: 0.7 },
          { opacity: 1, transform: 'translateY(0)' }
        ],
        {
          duration: 460,
          delay: 60 + i * 45,
          easing: 'cubic-bezier(0.25, 0.8, 0.3, 1)',
          fill: 'backwards' // stays hidden until its turn
        }
      );
    });
  }

  async function init() {
    injectStyles();
    buildScrubber();
    initTheme();
    bindEvents();
    updateCountersAndTabs();

    try {
      const res = await fetch('./birds.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Ongeldig formaat in birds.json');

      allBirds = data.map((bird) => {
        const nameNorm = normalizeText(bird.dutchName);
        return {
          ...bird,
          _nameNorm: nameNorm,
          _wordsNorm: nameNorm.split(/[\s-]+/),
          _sciNorm: normalizeText(bird.scientificName),
          _catNorm: normalizeText(bird.category)
        };
      });

      birdById = new Map(allBirds.map((b) => [b.id, b]));
      birdIdSet = new Set(allBirds.map((b) => b.id));

      renderCategoryPills();
      renderList();
      landCardsOnLaunch();
    } catch (err) {
      headerStatusEl.textContent = 'Fout bij laden';
      showEmptyState(
        'Kan vogeldata niet laden',
        'Open de app via een lokale webserver (bijv. http://localhost:8080) zodat birds.json geladen kan worden.'
      );
      console.error('Fout bij laden van birds.json:', err);
    }
  }

  init();
})();
