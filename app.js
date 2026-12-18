(() => {
  'use strict';

  const SPOTTED_STORAGE_KEY = 'vogelspotter_spotted_v1';
  const IMAGE_CACHE_KEY = 'vogelspotter_img_cache_v1';
  const THEME_STORAGE_KEY = 'vogelspotter_theme_v1';
  const NULL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const MAX_CONCURRENT_IMAGE_FETCHES = 4;
  const RENDER_BATCH_SIZE = 50;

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

  /** @type {Array<{id: string, dutchName: string, scientificName: string, category: string, _nameNorm: string, _wordsNorm: string[], _sciNorm: string, _catNorm: string}>} */
  let allBirds = [];
  let birdById = new Map();
  let birdIdSet = new Set();

  /** @type {Record<string, {spottedAt: string}>} */
  let spottedMap = loadJSON(SPOTTED_STORAGE_KEY, {});
  /** @type {Record<string, {url: string|null, fetchedAt: number}>} */
  let imageCache = loadJSON(IMAGE_CACHE_KEY, {});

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

  function applyTheme(isDark, persist) {
    document.documentElement.classList.toggle('dark', isDark);
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', isDark ? '#000000' : '#F8F9FA');
    }
    if (themeToggleBtn) {
      themeToggleBtn.setAttribute(
        'aria-label',
        isDark ? 'Schakel naar lichte modus' : 'Schakel naar donkere modus'
      );
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, isDark ? 'dark' : 'light');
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
        const nextDark = !document.documentElement.classList.contains('dark');
        applyTheme(nextDark, true);
      });
    }
  }

  function normalizeText(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }

  function getCachedImageUrl(birdId) {
    const entry = imageCache[birdId];
    if (!entry) return undefined; // not yet fetched
    if (entry.url) return entry.url;
    if (Date.now() - entry.fetchedAt < NULL_CACHE_TTL_MS) return null; // known missing
    return undefined; // expired null cache, retry
  }

  function updateCardImage(birdId, url) {
    if (!url) return;
    const img = birdListEl.querySelector(`img[data-bird-id="${CSS.escape(birdId)}"]`);
    if (!img) return;
    if (img.dataset.loadedSrc === url) return;
    img.dataset.loadedSrc = url;
    img.src = url;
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

      imageCache[bird.id] = {
        url: thumbUrl,
        fetchedAt: Date.now()
      };
      saveJSON(IMAGE_CACHE_KEY, imageCache);

      if (thumbUrl) {
        updateCardImage(bird.id, thumbUrl);
      }
    } catch {
      // Network error: leave uncached so it can retry later
    }
  }

  function setupObservers() {
    if (imageObserver) {
      imageObserver.disconnect();
    }
    if (loadMoreObserver) {
      loadMoreObserver.disconnect();
    }

    if ('IntersectionObserver' in window) {
      imageObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const card = entry.target;
            const birdId = card.dataset.birdId;
            imageObserver.unobserve(card);
            const bird = birdById.get(birdId);
            if (bird) enqueueImageFetch(bird);
          }
        },
        { rootMargin: '260px 0px' }
      );

      loadMoreObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            if (renderedCount < currentFilteredBirds.length) {
              appendNextBatch();
            }
          }
        },
        { rootMargin: '320px 0px' }
      );
      loadMoreObserver.observe(loadMoreSentinelEl);
    }
  }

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

      if (!q) {
        matched.push({ bird, rank: 0 });
      } else {
        const rank = getMatchRank(bird, q);
        if (rank !== -1) matched.push({ bird, rank });
      }
    }

    if (q) {
      matched.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (isMyList) {
          const ta = spottedMap[a.bird.id]?.spottedAt || '';
          const tb = spottedMap[b.bird.id]?.spottedAt || '';
          if (ta !== tb) return tb.localeCompare(ta);
        }
        return a.bird.dutchName.localeCompare(b.bird.dutchName, 'nl');
      });
    } else if (isMyList) {
      matched.sort((a, b) => {
        const ta = spottedMap[a.bird.id]?.spottedAt || '';
        const tb = spottedMap[b.bird.id]?.spottedAt || '';
        if (ta !== tb) return tb.localeCompare(ta);
        return a.bird.dutchName.localeCompare(b.bird.dutchName, 'nl');
      });
    } else {
      matched.sort((a, b) => a.bird.dutchName.localeCompare(b.bird.dutchName, 'nl'));
    }

    return matched.map((entry) => entry.bird);
  }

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

  function createCategoryIconSvg(cat) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.className.baseVal = 'h-[17px] w-[17px]';
    svg.innerHTML = CATEGORY_ICONS[cat] || CATEGORY_ICONS.Alles;
    return svg;
  }

  function renderCategoryPills() {
    const categories = getCategories();
    categoryPillsEl.innerHTML = '';

    for (const cat of categories) {
      const isActive = cat === activeCategory;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = cat;
      btn.setAttribute('aria-label', cat);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(isActive));
      btn.className = isActive
        ? 'flex h-8 items-center justify-center rounded-xl bg-white text-[#111827] shadow-[0_1px_2px_rgba(0,0,0,0.08)] transition active:scale-95 dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:shadow-none'
        : 'flex h-8 items-center justify-center rounded-xl text-[#8E8E93] transition hover:text-[#111827] active:scale-95 dark:text-[#8E8E93] dark:hover:text-[#F5F5F7]';

      btn.appendChild(createCategoryIconSvg(cat));

      btn.addEventListener('click', () => {
        if (activeCategory === cat) return;
        activeCategory = cat;
        window.scrollTo({ top: 0, behavior: 'instant' });
        renderCategoryPills();
        renderList();
      });

      categoryPillsEl.appendChild(btn);
    }
  }

  function createFallbackBirdSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.className.baseVal = 'h-6 w-6 text-[#C7C7CC] dark:text-[#636366]';
    svg.innerHTML =
      '<path d="M16 7h.01" />' +
      '<path d="M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20" />' +
      '<path d="m20 7 2 .5-2 .5" />' +
      '<path d="M10 18v3" />' +
      '<path d="M14 17.75V21" />' +
      '<path d="M7 18a6 6 0 0 0 3.84-10.61" />';
    return svg;
  }

  function createCheckmarkSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.className.baseVal = 'h-4 w-4';
    svg.innerHTML = '<polyline points="20 6 9 17 4 12" />';
    return svg;
  }

  function toggleSpotted(birdId, buttonEl) {
    const currentlySpotted = Boolean(spottedMap[birdId]);

    if (currentlySpotted) {
      delete spottedMap[birdId];
    } else {
      spottedMap[birdId] = { spottedAt: new Date().toISOString() };
    }

    saveJSON(SPOTTED_STORAGE_KEY, spottedMap);
    updateCountersAndTabs();

    if (activeTab === 'mylist') {
      renderList();
      return;
    }

    const nowSpotted = Boolean(spottedMap[birdId]);
    applyCheckButtonStyle(buttonEl, nowSpotted, true);
  }

  function applyCheckButtonStyle(btn, isSpotted, animate) {
    btn.setAttribute('aria-pressed', String(isSpotted));
    btn.setAttribute(
      'aria-label',
      isSpotted ? 'Verwijder uit gespotte vogels' : 'Markeer als gespot'
    );

    if (isSpotted) {
      btn.className =
        'flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#34C759] bg-[#34C759] text-white shadow-[0_2px_6px_rgba(52,199,89,0.28)] transition active:scale-90 dark:border-[#30D158] dark:bg-[#30D158] dark:shadow-[0_2px_8px_rgba(48,209,88,0.25)]' +
        (animate ? ' animate-check-pop' : '');
      btn.innerHTML = '';
      btn.appendChild(createCheckmarkSvg());
    } else {
      btn.className =
        'flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-[1.75px] border-[#D1D5DB] bg-white text-transparent transition hover:border-[#34C759]/60 active:scale-90 dark:border-[#48484A] dark:bg-[#1C1C1E] dark:hover:border-[#30D158]/60';
      btn.innerHTML = '';
    }
  }

  function createBirdCard(bird) {
    const isSpotted = Boolean(spottedMap[bird.id]);
    const cachedUrl = getCachedImageUrl(bird.id);

    const card = document.createElement('article');
    card.dataset.birdId = bird.id;
    card.setAttribute('role', 'listitem');
    card.className =
      'flex items-center gap-3.5 rounded-2xl border border-black/[0.05] bg-white px-3 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors dark:border-white/[0.08] dark:bg-[#1C1C1E] dark:shadow-none';

    // Left: 1:1 rounded square image container with fallback bird icon
    const thumbWrap = document.createElement('div');
    thumbWrap.className =
      'relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#F2F3F5] dark:bg-[#2C2C2E]';
    thumbWrap.appendChild(createFallbackBirdSvg());

    const img = document.createElement('img');
    img.dataset.birdId = bird.id;
    img.alt = bird.dutchName;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.className =
      'absolute inset-0 h-full w-full object-cover opacity-0 transition-opacity duration-300';

    img.addEventListener('load', () => {
      img.classList.remove('opacity-0');
      img.classList.add('opacity-100');
    });
    img.addEventListener('error', () => {
      img.classList.remove('opacity-100');
      img.classList.add('opacity-0');
    });

    if (cachedUrl) {
      img.dataset.loadedSrc = cachedUrl;
      img.src = cachedUrl;
    }

    thumbWrap.appendChild(img);

    // Center: Dutch name and scientific name
    const infoWrap = document.createElement('div');
    infoWrap.className = 'min-w-0 flex-1';

    const nameEl = document.createElement('h2');
    nameEl.className =
      'truncate text-[16px] font-semibold leading-snug text-[#111827] dark:text-[#F5F5F7]';
    nameEl.textContent = bird.dutchName;

    const sciEl = document.createElement('p');
    sciEl.className = 'mt-0.5 truncate text-[13px] italic text-[#8E8E93] dark:text-[#98989D]';
    sciEl.textContent = bird.scientificName;

    infoWrap.appendChild(nameEl);
    infoWrap.appendChild(sciEl);

    // Right: Circular checkmark toggle button
    const checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    applyCheckButtonStyle(checkBtn, isSpotted, false);
    checkBtn.addEventListener('click', () => toggleSpotted(bird.id, checkBtn));

    card.appendChild(thumbWrap);
    card.appendChild(infoWrap);
    card.appendChild(checkBtn);

    return card;
  }

  function updateLoadMoreSentinel() {
    const remaining = currentFilteredBirds.length - renderedCount;
    if (remaining <= 0) {
      loadMoreSentinelEl.classList.add('hidden');
      loadMoreSentinelEl.innerHTML = '';
      return;
    }

    loadMoreSentinelEl.classList.remove('hidden');
    loadMoreSentinelEl.innerHTML = '';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'rounded-full border border-black/[0.06] bg-white px-4 py-1.5 text-[12px] font-medium text-[#6B7280] shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition hover:text-[#111827] active:scale-95 dark:border-white/[0.08] dark:bg-[#1C1C1E] dark:text-[#98989D] dark:hover:text-[#F5F5F7]';
    btn.textContent = `Meer vogels laden (${remaining} resterend)`;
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
        if (i < start + 10 || !imageObserver) {
          enqueueImageFetch(bird);
        } else {
          imageObserver.observe(card);
        }
      }
    }

    birdListEl.appendChild(fragment);
    renderedCount = end;
    updateLoadMoreSentinel();
  }

  function renderList() {
    currentFilteredBirds = getFilteredBirds();
    renderedCount = 0;
    setupObservers();

    birdListEl.innerHTML = '';

    if (currentFilteredBirds.length === 0) {
      birdListEl.classList.add('hidden');
      loadMoreSentinelEl.classList.add('hidden');
      emptyStateEl.classList.remove('hidden');
      emptyStateEl.classList.add('flex');

      if (activeTab === 'mylist' && getSpottedCount() === 0) {
        emptyTitleEl.textContent = 'Nog geen vogels gespot';
        emptySubtitleEl.textContent =
          'Ga naar Ontdekken en tik op het vinkje naast een vogel om je eerste waarneming toe te voegen.';
      } else if (searchQuery.trim() !== '') {
        emptyTitleEl.textContent = 'Geen vogels gevonden';
        emptySubtitleEl.textContent = `Geen resultaten voor "${searchQuery.trim()}". Probeer een andere zoekterm.`;
      } else {
        emptyTitleEl.textContent = 'Geen vogels in deze categorie';
        emptySubtitleEl.textContent = 'Kies een andere categorie of bekijk alle soorten.';
      }
      updateCountersAndTabs();
      return;
    }

    emptyStateEl.classList.add('hidden');
    emptyStateEl.classList.remove('flex');
    birdListEl.classList.remove('hidden');

    appendNextBatch();
    updateCountersAndTabs();
  }

  function getSpottedCount() {
    let count = 0;
    for (const id of Object.keys(spottedMap)) {
      if (birdIdSet.has(id)) count += 1;
    }
    return count;
  }

  function updateCountersAndTabs() {
    const spottedCount = getSpottedCount();

    myListBadgeEl.textContent = String(spottedCount);
    if (spottedCount === 0) {
      myListBadgeEl.classList.remove('bg-[#34C759]', 'dark:bg-[#30D158]');
      myListBadgeEl.classList.add('bg-[#AEAEB2]', 'dark:bg-[#48484A]');
    } else {
      myListBadgeEl.classList.add('bg-[#34C759]', 'dark:bg-[#30D158]');
      myListBadgeEl.classList.remove('bg-[#AEAEB2]', 'dark:bg-[#48484A]');
    }

    const catPrefix = activeCategory !== 'Alles' ? `${activeCategory} · ` : '';

    if (activeTab === 'discover') {
      const q = searchQuery.trim();
      headerStatusEl.textContent =
        q || activeCategory !== 'Alles'
          ? `${catPrefix}${currentFilteredBirds.length} van ${allBirds.length}`
          : `${allBirds.length} soorten`;

      tabDiscoverBtn.classList.add('text-[#007AFF]', 'dark:text-[#0A84FF]');
      tabDiscoverBtn.classList.remove('text-[#8E8E93]', 'dark:text-[#636366]');
      tabDiscoverBtn.setAttribute('aria-pressed', 'true');

      tabMyListBtn.classList.remove('text-[#007AFF]', 'dark:text-[#0A84FF]');
      tabMyListBtn.classList.add('text-[#8E8E93]', 'dark:text-[#636366]');
      tabMyListBtn.setAttribute('aria-pressed', 'false');
    } else {
      headerStatusEl.textContent = `${catPrefix}${spottedCount} van ${allBirds.length} gespot`;

      tabMyListBtn.classList.add('text-[#007AFF]', 'dark:text-[#0A84FF]');
      tabMyListBtn.classList.remove('text-[#8E8E93]', 'dark:text-[#636366]');
      tabMyListBtn.setAttribute('aria-pressed', 'true');

      tabDiscoverBtn.classList.remove('text-[#007AFF]', 'dark:text-[#0A84FF]');
      tabDiscoverBtn.classList.add('text-[#8E8E93]', 'dark:text-[#636366]');
      tabDiscoverBtn.setAttribute('aria-pressed', 'false');
    }
  }

  function switchTab(nextTab) {
    if (activeTab === nextTab) return;
    activeTab = nextTab;
    window.scrollTo({ top: 0, behavior: 'instant' });
    renderList();
  }

  function bindEvents() {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      clearSearchBtn.classList.toggle('hidden', searchQuery.length === 0);
      window.scrollTo({ top: 0, behavior: 'instant' });
      renderList();
    });

    clearSearchBtn.addEventListener('click', () => {
      searchQuery = '';
      searchInput.value = '';
      clearSearchBtn.classList.add('hidden');
      searchInput.focus();
      window.scrollTo({ top: 0, behavior: 'instant' });
      renderList();
    });

    tabDiscoverBtn.addEventListener('click', () => switchTab('discover'));
    tabMyListBtn.addEventListener('click', () => switchTab('mylist'));
  }

  async function init() {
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
          _wordsNorm: nameNorm.split(/\s+/),
          _sciNorm: normalizeText(bird.scientificName),
          _catNorm: normalizeText(bird.category)
        };
      });

      birdById = new Map(allBirds.map((b) => [b.id, b]));
      birdIdSet = new Set(allBirds.map((b) => b.id));

      renderCategoryPills();
      renderList();
    } catch (err) {
      headerStatusEl.textContent = 'Fout bij laden';
      birdListEl.classList.add('hidden');
      emptyStateEl.classList.remove('hidden');
      emptyStateEl.classList.add('flex');
      emptyTitleEl.textContent = 'Kan vogeldata niet laden';
      emptySubtitleEl.textContent =
        'Open de app via een lokale webserver (bijv. http://localhost:8080) zodat birds.json geladen kan worden.';
      console.error('Fout bij laden van birds.json:', err);
    }
  }

  init();
})();
