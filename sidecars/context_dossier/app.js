/*
 * 《海沙风云 · Far Away》 Bedjan Context Dossier Frontend
 * Polls the read-only local sidecar API for the active Antigravity window's
 * live context tokens, prompt cache hit rate, turn history, and item-by-item
 * context composition.
 */
(() => {
  const POLL_MS = 1800;
  const HIDDEN_POLL_MS = 15000;
  const CONV_LIST_TTL_MS = 8000;

  const $ = (id) => document.getElementById(id);

  const CAT_COLORS = {
    system: 'var(--cat-system)',
    compacted: 'var(--cat-compacted)',
    user: 'var(--cat-user)',
    media: 'var(--cat-media)',
    files: 'var(--cat-files)',
    commands: 'var(--cat-commands)',
    tools_other: 'var(--cat-tools_other)',
    assistant: 'var(--cat-assistant)',
  };

  const CAT_LABELS = {
    system: '系统与工具',
    compacted: '历史压缩摘要',
    user: '用户输入',
    media: '附件图像',
    files: '文件读写',
    commands: '命令与输出',
    tools_other: '其他工具',
    assistant: '模型回复与思考',
  };

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const params = new URLSearchParams(rawSearch);

  const hostConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  const state = {
    selectedConvId: '', // '' means follow hostConvId()
    etag: '',
    snapshot: null,
    conversations: [],
    lastConvFetch: 0,
    activeTab: 'overview',
    filterCat: 'all',
    filterCache: 'all',
    searchQuery: '',
    sortBy: 'tokens', // 'tokens' | 'order'
    expandedIds: new Set(),
    stepCache: new Map(), // `${convId}:${stepIndex}` -> full detail
    schemeOverride: 'auto', // 'auto' | 'dark' | 'light'
    pollTimer: null,
    lastTabTitle: '',
  };

  // ---------- Host Theme Synchronization ----------
  function detectHostTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #19100E)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return 'dark';
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum < 0.5 ? 'dark' : 'light';
  }

  function applyTheme() {
    const mode = state.schemeOverride === 'auto' ? detectHostTheme() : state.schemeOverride;
    if (document.documentElement.dataset.theme !== mode) {
      document.documentElement.dataset.theme = mode;
    }
  }

  applyTheme();
  new MutationObserver(() => applyTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Helpers ----------
  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
    if (v >= 100000) return `${(v / 1000).toFixed(0)}K`;
    if (v >= 10000) return `${(v / 1000).toFixed(1)}K`;
    if (v >= 1000) return `${(v / 1000).toFixed(2)}K`;
    return String(Math.round(v));
  }

  function fmtExact(n) {
    return Math.round(Number(n) || 0).toLocaleString('en-US');
  }

  function fmtPct(r, digits = 1) {
    const v = (Number(r) || 0) * 100;
    return `${v.toFixed(digits)}%`;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function apiGet(path, { background = false } = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const init = background
      ? { method: 'GET', headers: { 'X-Sidecar-Background-Poll': '1' } }
      : { method: 'GET' };
    const res = await f(path, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function activeConvId() {
    return state.selectedConvId || hostConvId();
  }

  function updateHostTabTitle(summary) {
    if (!window.sidecar?.ui?.setTabTitle) return;
    let title = '上下文档案';
    if (summary && summary.contextTokens > 0) {
      const hitPct = Math.round((summary.lastCacheHitRate || 0) * 100);
      title = `档案 ${fmtTokens(summary.contextTokens)} · ${hitPct}%⚡`;
    }
    if (title !== state.lastTabTitle) {
      state.lastTabTitle = title;
      try {
        window.sidecar.ui.setTabTitle(title);
      } catch {
        // ignore if unsupported
      }
    }
  }

  // ---------- Conversation Picker ----------
  async function refreshConversations(force = false) {
    const now = Date.now();
    if (!force && now - state.lastConvFetch < CONV_LIST_TTL_MS) return;
    state.lastConvFetch = now;
    try {
      const data = await apiGet('/api/conversations', { background: true });
      state.conversations = Array.isArray(data?.conversations) ? data.conversations : [];
      renderConvSelect();
    } catch {
      // non-fatal
    }
  }

  function renderConvSelect() {
    const sel = $('conv-select');
    const hostId = hostConvId();
    const curId = activeConvId();

    const opts = [];
    if (hostId) {
      const match = state.conversations.find((c) => c.conversationId === hostId);
      const label = match?.title ? `★ 当前: ${match.title.slice(0, 22)}` : `★ 当前窗口 (${hostId.slice(0, 8)})`;
      opts.push({ value: '', label });
    }
    for (const c of state.conversations) {
      if (c.conversationId === hostId) continue;
      const tok = c.contextTokens ? ` [${fmtTokens(c.contextTokens)}]` : '';
      const ttl = (c.title || c.conversationId.slice(0, 8)).slice(0, 20);
      opts.push({ value: c.conversationId, label: `${ttl}${tok}` });
    }
    if (!opts.length) {
      opts.push({ value: '', label: '等待当前对话…' });
    }

    const sig = opts.map((o) => `${o.value}|${o.label}`).join('\n');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = opts
        .map((o) => `<option value="${escHtml(o.value)}">${escHtml(o.label)}</option>`)
        .join('');
    }
    sel.value = state.selectedConvId || '';

    const isDetached = Boolean(state.selectedConvId && hostId && state.selectedConvId !== hostId);
    $('btn-back-current').classList.toggle('hidden', !isDetached);
  }

  // ---------- Data Polling ----------
  async function poll({ background = false, force = false } = {}) {
    const convId = activeConvId();
    const livePill = $('live-pill');
    const liveLabel = $('live-label');

    refreshConversations(force);

    if (!convId) {
      // If standalone without conversationId, pick newest conversation automatically
      if (!hostConvId() && state.conversations.length > 0) {
        state.selectedConvId = state.conversations[0].conversationId;
        renderConvSelect();
        return poll({ background, force: true });
      }
      $('state-loading').classList.add('hidden');
      $('dashboard').classList.add('hidden');
      $('state-empty').classList.remove('hidden');
      $('live-pill').className = 'live-status';
      $('live-label').textContent = '待命中';
      updateHostTabTitle(null);
      return;
    }

    try {
      const qs = new URLSearchParams({ conversationId: convId });
      if (!force && state.etag && state.snapshot?.conversationId === convId) {
        qs.set('etag', state.etag);
      }
      const data = await apiGet(`/api/context?${qs.toString()}`, { background });

      if (data.unchanged) {
        livePill.classList.remove('stale');
        return;
      }

      state.etag = data.etag || '';
      state.snapshot = data;
      renderAll(data);
    } catch (err) {
      livePill.className = 'live-status stale';
      liveLabel.textContent = '重连中';
      if (!state.snapshot) {
        $('state-loading').classList.add('hidden');
        $('state-empty').classList.remove('hidden');
        $('empty-title').textContent = '暂无法读取上下文档案';
        $('empty-desc').textContent = String(err.message || err);
      }
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    const delay = document.hidden ? HIDDEN_POLL_MS : POLL_MS;
    state.pollTimer = setTimeout(async () => {
      await poll({ background: true });
      schedulePoll();
    }, delay);
  }

  // ---------- Render All ----------
  function renderAll(data) {
    const serial = (data.conversationId || '----').slice(0, 8).toUpperCase();
    $('serial-code').textContent = `NO.${serial}`;

    if (!data.found || !data.summary || data.summary.stepCount === 0) {
      $('state-loading').classList.add('hidden');
      $('dashboard').classList.add('hidden');
      $('state-empty').classList.remove('hidden');
      $('model-chip').textContent = '待首轮响应';
      $('live-pill').className = 'live-status';
      $('live-label').textContent = '监听中';
      updateHostTabTitle(null);
      return;
    }

    $('state-loading').classList.add('hidden');
    $('state-empty').classList.add('hidden');
    $('dashboard').classList.remove('hidden');

    const s = data.summary;
    const livePill = $('live-pill');
    const liveLabel = $('live-label');
    if (s.isRunning) {
      livePill.className = 'live-status running';
      liveLabel.textContent = '运行中';
    } else {
      livePill.className = 'live-status';
      liveLabel.textContent = '实时同步';
    }

    const modelChip = $('model-chip');
    modelChip.textContent = s.modelLabel || s.model || 'Unknown Model';
    modelChip.title = s.model ? `模型 ID: ${s.model}` : '';

    updateHostTabTitle(s);
    renderHero(s, data.categories || [], data.turns || []);
    renderMetaStrip(s, data.items || []);
    renderSubagents(data.subagents || []);
    renderOverview(s, data.categories || [], data.items || []);
    renderLedger(data.categories || [], data.items || []);
    renderTimeline(data.turns || []);

    $('footer-source').textContent = `源: ${s.sourceFile || 'transcript.jsonl'}`;
    $('footer-updated').textContent = `同步 ${fmtTime(s.lastUpdatedAt)}`;
  }

  function renderHero(s, categories, turns) {
    // Context card
    $('ctx-tokens').textContent = fmtTokens(s.contextTokens);
    $('ctx-tokens').title = `精确当前上下文: ${fmtExact(s.contextTokens)} tokens`;
    $('ctx-limit').textContent = `/ ${fmtTokens(s.contextLimit)}`;

    const pct = s.usageRatio || 0;
    const pctBadge = $('ctx-pct-badge');
    pctBadge.textContent = fmtPct(pct, 1);
    pctBadge.className = 'pane-pct' + (pct >= 0.8 ? ' danger' : pct >= 0.55 ? ' warn' : '');

    // Multi-segment meter bar (scaled against contextLimit, with min visible width)
    const segHost = $('ctx-meter-segments');
    const fillRatio = Math.min(1, Math.max(pct, s.contextTokens > 0 ? 0.025 : 0));
    segHost.style.width = `${(fillRatio * 100).toFixed(2)}%`;
    const totalCatTok = categories.reduce((a, c) => a + (c.tokens || 0), 0) || 1;
    segHost.innerHTML = categories
      .filter((c) => c.tokens > 0)
      .map((c) => {
        const w = (c.tokens / totalCatTok) * 100;
        const color = CAT_COLORS[c.key] || 'var(--fa-brass)';
        return `<div class="ctx-seg" style="width:${w.toFixed(2)}%;background:${color}" title="${escHtml(c.label)}: ${fmtExact(c.tokens)} (${fmtPct(c.pct)})"></div>`;
      })
      .join('');

    const lastTurn = turns.length ? turns[turns.length - 1] : null;
    const delta = lastTurn ? lastTurn.delta : s.lastUncachedInput;
    const deltaEl = $('ctx-delta');
    deltaEl.textContent = `${delta >= 0 ? '+' : ''}${fmtTokens(delta)} 本轮`;

    const pendEl = $('ctx-pending');
    if ((s.pendingEstimatedTokens || 0) > 20) {
      pendEl.textContent = `· 待发 +~${fmtTokens(s.pendingEstimatedTokens)}`;
      pendEl.classList.remove('hidden');
    } else {
      pendEl.classList.add('hidden');
    }

    const compEl = $('ctx-compact');
    if ((s.compactionCount || 0) > 0) {
      compEl.textContent = `· 已压缩 ${s.compactionCount} 次`;
      compEl.classList.remove('hidden');
    } else {
      compEl.classList.add('hidden');
    }

    // Soft Cache Ring Card (r=30 -> circumference 188.50)
    const hitRate = s.lastCacheHitRate || 0;
    const circ = 2 * Math.PI * 30;
    const ring = $('cache-ring');
    ring.style.strokeDashoffset = (circ * (1 - Math.min(1, Math.max(0, hitRate)))).toFixed(2);
    ring.style.stroke = hitRate >= 0.65 ? 'var(--fa-accent)' : hitRate >= 0.3 ? 'var(--fa-gold)' : 'var(--fa-rose)';

    $('cache-hit-pct').textContent = `${Math.round(hitRate * 100)}%`;
    $('cache-hit-pct').title = `精确命中率: ${fmtPct(hitRate, 2)}`;
    $('cache-grade').textContent =
      hitRate >= 0.8 ? '高效复用' : hitRate >= 0.5 ? '良好命中' : hitRate > 0 ? '部分命中' : '冷启动';

    $('cache-read-val').textContent = `${fmtTokens(s.lastCacheRead)}`;
    $('cache-read-val').title = `${fmtExact(s.lastCacheRead)} tokens`;
    $('uncached-val').textContent = `${fmtTokens(s.lastUncachedInput)}`;
    $('uncached-val').title = `${fmtExact(s.lastUncachedInput)} tokens`;
    $('cum-cache-val').textContent = `${fmtPct(s.cumulativeCacheHitRate || 0, 1)}`;
    $('cum-cache-val').title = `累计缓存复用 ${fmtExact(s.totalCacheRead)} / 总输入 ${fmtExact(s.totalInputAllTurns)} tokens (${fmtPct(s.cumulativeCacheHitRate || 0, 2)})`;
  }

  function renderMetaStrip(s, items) {
    const activeItems = items.filter((it) => it.inWindow);
    $('stat-last-out').textContent = fmtTokens(s.lastOutputTokens);
    $('stat-total-out').textContent = fmtTokens(s.totalOutputTokens);
    $('stat-turns').textContent = String(s.turnCount || 0);
    $('stat-items').textContent = String(activeItems.length);
    $('tab-badge-items').textContent = String(items.filter((it) => !it.compacted).length);
    $('tab-badge-turns').textContent = String(s.turnCount || 0);
  }

  function renderSubagents(subagents) {
    const toggleBtn = $('btn-subagents-toggle');
    const toggleLabel = $('subagents-toggle-label');
    const drawer = $('subagents-drawer');
    const list = $('subagents-list');
    if (!subagents.length) {
      toggleBtn.classList.add('hidden');
      drawer.classList.add('hidden');
      toggleBtn.setAttribute('aria-expanded', 'false');
      return;
    }
    toggleBtn.classList.remove('hidden');
    toggleLabel.textContent = `子代理 ${subagents.length}`;
    list.innerHTML = subagents
      .map(
        (sa) =>
          `<button type="button" class="subagent-chip" data-conv="${escHtml(sa.conversationId)}" title="切换到子代理 ${escHtml(sa.role)} (${escHtml(sa.conversationId)})">${escHtml(sa.role || sa.conversationId.slice(0, 8))}</button>`
      )
      .join('');
    list.querySelectorAll('.subagent-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedConvId = btn.dataset.conv || '';
        state.etag = '';
        state.expandedIds.clear();
        drawer.classList.add('hidden');
        toggleBtn.setAttribute('aria-expanded', 'false');
        renderConvSelect();
        poll({ force: true });
      });
    });
  }

  function renderOverview(s, categories, items) {
    const ribbon = $('comp-ribbon');
    const nonEmpty = categories.filter((c) => c.tokens > 0);
    const total = nonEmpty.reduce((a, c) => a + c.tokens, 0) || 1;

    ribbon.innerHTML = nonEmpty
      .map((c) => {
        const w = (c.tokens / total) * 100;
        const color = CAT_COLORS[c.key] || 'var(--fa-brass)';
        return `<div class="ribbon-seg" data-cat="${escHtml(c.key)}" style="width:${w.toFixed(2)}%;background:${color}" title="${escHtml(c.label)}: ${fmtExact(c.tokens)} tok (${fmtPct(c.pct)})"></div>`;
      })
      .join('');

    ribbon.querySelectorAll('.ribbon-seg').forEach((el) => {
      el.addEventListener('click', () => jumpToCategory(el.dataset.cat));
    });

    const catList = $('cat-list');
    catList.innerHTML = nonEmpty
      .map((c) => {
        const color = CAT_COLORS[c.key] || 'var(--fa-gold)';
        const barW = Math.max(2, (c.pct || 0) * 100);
        return `
          <div class="cat-row" data-cat="${escHtml(c.key)}" role="button" tabindex="0">
            <span class="cat-dot" style="background:${color}"></span>
            <div class="cat-main">
              <div class="cat-name-line">
                <span class="cat-label">${escHtml(c.label)}</span>
                <span class="cat-count">${c.count} 项</span>
              </div>
              <div class="cat-bar-bg">
                <div class="cat-bar-fill" style="width:${barW.toFixed(1)}%;background:${color}"></div>
              </div>
            </div>
            <div class="cat-nums">
              <span class="cat-tok">${fmtTokens(c.tokens)}</span>
              <span class="cat-pct">${fmtPct(c.pct)}</span>
            </div>
          </div>
        `;
      })
      .join('');

    catList.querySelectorAll('.cat-row').forEach((row) => {
      const go = () => jumpToCategory(row.dataset.cat);
      row.addEventListener('click', go);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      });
    });

    // Top 8 heavyweights inside current window
    const topItems = items
      .filter((it) => it.inWindow && it.tokens > 0)
      .slice()
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 8);

    const heavyEl = $('heavy-list');
    heavyEl.innerHTML = topItems.map((it) => renderItemCardHtml(it, 'heavy')).join('');
    wireItemCards(heavyEl, topItems);
  }

  function jumpToCategory(catKey) {
    state.filterCat = catKey || 'all';
    state.filterCache = 'all';
    switchTab('ledger');
    if (state.snapshot) {
      renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
    }
  }

  function renderLedger(categories, items) {
    // Category pills
    const pillsEl = $('ledger-cat-pills');
    const activeCount = items.filter((i) => !i.compacted).length;
    const pills = [
      `<button type="button" class="cat-pill ${state.filterCat === 'all' ? 'active' : ''}" data-cat="all">全部 (${activeCount})</button>`,
      ...categories
        .filter((c) => c.count > 0)
        .map((c) => {
          const color = CAT_COLORS[c.key] || 'var(--fa-brass)';
          return `<button type="button" class="cat-pill ${state.filterCat === c.key ? 'active' : ''}" data-cat="${escHtml(c.key)}"><span class="cat-pill-dot" style="background:${color}"></span>${escHtml(CAT_LABELS[c.key] || c.label)} (${c.count})</button>`;
        }),
    ];
    pillsEl.innerHTML = pills.join('');
    pillsEl.querySelectorAll('.cat-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filterCat = btn.dataset.cat || 'all';
        renderLedger(categories, items);
      });
    });

    // Filter items
    const q = state.searchQuery.trim().toLowerCase();
    let list = items.filter((it) => !it.compacted);
    if (state.filterCat !== 'all') {
      list = list.filter((it) => it.category === state.filterCat);
    }
    if (state.filterCache !== 'all') {
      list = list.filter((it) => it.cacheState === state.filterCache);
    }
    if (q) {
      list = list.filter((it) => {
        const hay = `${it.title || ''} ${it.subtitle || ''} ${it.toolName || ''} ${it.preview || ''}`.toLowerCase();
        return hay.includes(q);
      });
    }

    list = list.slice().sort((a, b) => {
      if (state.sortBy === 'tokens') return (b.tokens || 0) - (a.tokens || 0);
      return (a.stepIndex ?? 0) - (b.stepIndex ?? 0);
    });

    const sumTok = list.reduce((acc, it) => acc + (it.tokens || 0), 0);
    $('ledger-count-label').textContent = `${list.length} 项 · ${fmtTokens(sumTok)}`;

    const host = $('ledger-list');
    if (!list.length) {
      host.innerHTML = `<div class="state-card" style="margin:6px 0;padding:18px"><p class="state-desc">没有匹配当前筛选条件的上下文条目</p></div>`;
      return;
    }

    host.innerHTML = list.map((it) => renderItemCardHtml(it, 'ledger')).join('');
    wireItemCards(host, list);
  }

  function renderItemCardHtml(it, prefix) {
    const key = `${prefix}:${it.id}`;
    const isExp = state.expandedIds.has(key);
    const color = CAT_COLORS[it.category] || 'var(--fa-gold)';
    const stepLabel = it.stepIndex >= 0 ? `#${it.stepIndex}` : '基础';
    const cacheBadge =
      it.cacheState === 'cached'
        ? `<span class="cache-tag cached">已缓存</span>`
        : it.cacheState === 'pending'
        ? `<span class="cache-tag pending">待发送</span>`
        : `<span class="cache-tag uncached">新增</span>`;
    const toolBadge = it.toolName ? `<span class="tool-tag">${escHtml(it.toolName)}</span>` : '';

    return `
      <div class="item-card ${isExp ? 'expanded' : ''}" data-key="${escHtml(key)}">
        <button type="button" class="item-header" aria-expanded="${isExp}">
          <span class="item-dot" style="background:${color}"></span>
          <div class="item-title-block">
            <div class="item-title" title="${escHtml(it.title)}">${escHtml(it.title)}</div>
            <div class="item-sub-row">
              <span class="step-tag">${escHtml(stepLabel)}</span>
              ${toolBadge}
              ${cacheBadge}
              ${it.subtitle ? `<span class="item-sub" title="${escHtml(it.subtitle)}">${escHtml(it.subtitle)}</span>` : ''}
            </div>
          </div>
          <div class="item-metrics">
            <span class="item-tok" title="${fmtExact(it.tokens)} tokens">${it.pending ? '~' : ''}${fmtTokens(it.tokens)}</span>
            <span class="item-pct">${it.pending ? '待计入' : fmtPct(it.pct)}</span>
          </div>
        </button>
        ${isExp ? `<div class="item-detail" data-detail-for="${escHtml(key)}">${renderDetailContentHtml(it)}</div>` : ''}
      </div>
    `;
  }

  function renderDetailContentHtml(it) {
    const convId = state.snapshot?.conversationId || '';
    const cacheKey = `${convId}:${it.stepIndex}`;
    const full = it.stepIndex >= 0 ? state.stepCache.get(cacheKey) : null;
    const bodyText = full ? full.text : it.preview || '（此为模型首轮自动注入的系统提示词、工具定义与环境上下文基线，不含于用户可见步骤文本中。）';
    const openBtn = it.fileUri
      ? `<button type="button" class="action-btn btn-open-file" data-uri="${escHtml(it.fileUri)}">打开文件</button>`
      : '';
    return `
      <div class="detail-actions">
        <span class="detail-meta">${fmtExact(it.tokens)} tok · ${fmtExact(it.chars || 0)} 字符 · ${fmtTime(it.createdAt)}</span>
        <div class="detail-btns">
          ${openBtn}
          <button type="button" class="action-btn btn-copy-detail">复制</button>
        </div>
      </div>
      <pre class="detail-pre">${escHtml(bodyText)}</pre>
    `;
  }

  function wireItemCards(container, items) {
    const byId = new Map(items.map((it) => [it.id, it]));
    container.querySelectorAll('.item-card').forEach((card) => {
      const key = card.dataset.key;
      const itemId = key.slice(key.indexOf(':') + 1);
      const it = byId.get(itemId);
      if (!it) return;

      const btn = card.querySelector('.item-header');
      btn.addEventListener('click', async () => {
        if (state.expandedIds.has(key)) {
          state.expandedIds.delete(key);
        } else {
          state.expandedIds.add(key);
          // Lazy fetch full untruncated step detail if real step
          const convId = state.snapshot?.conversationId || '';
          const cacheKey = `${convId}:${it.stepIndex}`;
          if (it.stepIndex >= 0 && !state.stepCache.has(cacheKey)) {
            fetchStepDetail(convId, it.stepIndex, key);
          }
        }
        // Re-render only current tab cleanly
        if (state.snapshot) {
          if (state.activeTab === 'overview') {
            renderOverview(state.snapshot.summary, state.snapshot.categories || [], state.snapshot.items || []);
          } else {
            renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
          }
        }
      });

      wireDetailButtons(card, it);
    });
  }

  function wireDetailButtons(card, it) {
    const openBtn = card.querySelector('.btn-open-file');
    if (openBtn) {
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const uri = openBtn.dataset.uri;
        if (uri && window.sidecar?.ui?.toggleAuxPane) {
          window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
        }
      });
    }
    const copyBtn = card.querySelector('.btn-copy-detail');
    if (copyBtn) {
      copyBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const pre = card.querySelector('.detail-pre');
        const txt = pre ? pre.textContent : it.preview || '';
        try {
          await navigator.clipboard.writeText(txt);
          copyBtn.textContent = '已复制';
          setTimeout(() => (copyBtn.textContent = '复制'), 1200);
        } catch {
          copyBtn.textContent = '复制失败';
        }
      });
    }
  }

  async function fetchStepDetail(convId, stepIndex, domKey) {
    try {
      const qs = new URLSearchParams({ conversationId: convId, stepIndex: String(stepIndex) });
      const data = await apiGet(`/api/step?${qs.toString()}`);
      const parts = [];
      if (data.thinking) parts.push(`【思考 / Thinking】\n${data.thinking}`);
      if (data.toolCalls && data.toolCalls.length) {
        parts.push(`【工具调用 / Tool Calls】\n${JSON.stringify(data.toolCalls, null, 2)}`);
      }
      if (data.media && data.media.length) {
        parts.push(`【附件 / Media】\n${data.media.map((m) => `${m.mime_type || 'file'}: ${m.uri || ''}`).join('\n')}`);
      }
      if (data.content) parts.push(data.content);
      const text = parts.join('\n\n') || '(空内容)';
      state.stepCache.set(`${convId}:${stepIndex}`, { text });

      const detailBox = document.querySelector(`[data-detail-for="${CSS.escape(domKey)}"] .detail-pre`);
      if (detailBox) detailBox.textContent = text;
    } catch {
      // keep preview fallback
    }
  }

  // ---------- Tab 3: SVG Stacked Area + Cache Curve Timeline ----------
  function renderTimeline(turns) {
    const svg = $('timeline-svg');
    const tbody = $('turns-tbody');
    const note = $('timeline-total-note');

    if (!turns.length) {
      svg.innerHTML = `<text x="210" y="88" text-anchor="middle" fill="var(--fa-ink-subtle)" font-size="11">暂无多轮模型调用记录</text>`;
      tbody.innerHTML = '';
      note.textContent = '';
      return;
    }

    const totalIn = turns.reduce((a, t) => a + (t.totalContext || 0), 0);
    const totalCache = turns.reduce((a, t) => a + (t.cacheRead || 0), 0);
    note.textContent = `累计输入 ${fmtTokens(totalIn)} · 复用 ${fmtTokens(totalCache)}`;

    const W = 420;
    const H = 168;
    const padL = 40;
    const padR = 34;
    const padT = 14;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxCtx = Math.max(1000, ...turns.map((t) => t.totalContext || 0));
    const xAt = (i) => (turns.length === 1 ? padL + plotW / 2 : padL + (i / (turns.length - 1)) * plotW);
    const yCtx = (v) => padT + plotH * (1 - (v || 0) / maxCtx);
    const yRate = (r) => padT + plotH * (1 - Math.min(1, Math.max(0, r || 0)));
    const baseY = padT + plotH;

    // Horizontal grid lines
    const gridLines = [0, 0.25, 0.5, 0.75, 1]
      .map((f) => {
        const y = padT + plotH * (1 - f);
        return `
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--fa-paper-rule)" stroke-width="1"/>
          <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--fa-ink-subtle)" font-size="9" font-family="var(--fa-font-mono)">${fmtTokens(maxCtx * f)}</text>
          <text x="${W - padR + 5}" y="${(y + 3).toFixed(1)}" text-anchor="start" fill="var(--fa-ink-subtle)" font-size="8.5" font-family="var(--fa-font-mono)">${Math.round(f * 100)}%</text>
        `;
      })
      .join('');

    let shapes = '';
    if (turns.length === 1) {
      const t = turns[0];
      const cx = xAt(0);
      const yTot = yCtx(t.totalContext);
      const yC = yCtx(t.cacheRead);
      shapes = `
        <rect x="${cx - 16}" y="${yTot}" width="32" height="${Math.max(1, yC - yTot)}" rx="3" fill="var(--fa-gold)" opacity="0.65"/>
        <rect x="${cx - 16}" y="${yC}" width="32" height="${Math.max(1, baseY - yC)}" rx="3" fill="var(--fa-accent)" opacity="0.55"/>
      `;
    } else {
      // Total context area (uncached top slice in brass)
      const totPts = turns.map((t, i) => `${xAt(i).toFixed(1)},${yCtx(t.totalContext).toFixed(1)}`);
      const cachePts = turns.map((t, i) => `${xAt(i).toFixed(1)},${yCtx(t.cacheRead).toFixed(1)}`);
      const ratePts = turns.map((t, i) => `${xAt(i).toFixed(1)},${yRate(t.cacheHitRate).toFixed(1)}`);

      const totalArea = `M${xAt(0).toFixed(1)},${baseY} L${totPts.join(' L')} L${xAt(turns.length - 1).toFixed(1)},${baseY} Z`;
      const cacheArea = `M${xAt(0).toFixed(1)},${baseY} L${cachePts.join(' L')} L${xAt(turns.length - 1).toFixed(1)},${baseY} Z`;

      shapes = `
        <path d="${totalArea}" fill="var(--fa-gold)" opacity="0.28"/>
        <path d="${cacheArea}" fill="var(--fa-accent)" opacity="0.30"/>
        <polyline points="${totPts.join(' ')}" fill="none" stroke="var(--fa-gold)" stroke-width="1.6"/>
        <polyline points="${cachePts.join(' ')}" fill="none" stroke="var(--fa-accent)" stroke-width="1.5"/>
        <polyline points="${ratePts.join(' ')}" fill="none" stroke="var(--fa-rose)" stroke-width="1.3" stroke-dasharray="3.5 2.5"/>
      `;
    }

    // Compaction markers & interactive turn dots
    const markers = turns
      .map((t, i) => {
        const x = xAt(i);
        const y = yCtx(t.totalContext);
        const compLine = t.compacted
          ? `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${baseY}" stroke="var(--fa-rose)" stroke-width="1.2" stroke-dasharray="2 2"/>`
          : '';
        const xLabel =
          i === 0 || i === turns.length - 1 || i % Math.max(1, Math.ceil(turns.length / 5)) === 0
            ? `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--fa-ink-subtle)" font-size="9" font-family="var(--fa-font-mono)">T${t.turn}</text>`
            : '';
        return `
          ${compLine}
          ${xLabel}
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.8" fill="var(--fa-surface-solid)" stroke="var(--fa-gold)" stroke-width="1.4"/>
          <rect class="turn-hit" data-idx="${i}" x="${(x - 10).toFixed(1)}" y="${padT}" width="20" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
        `;
      })
      .join('');

    svg.innerHTML = `${gridLines}${shapes}${markers}`;

    const tip = $('chart-tooltip');
    svg.querySelectorAll('.turn-hit').forEach((hit) => {
      hit.addEventListener('mouseenter', () => {
        const t = turns[Number(hit.dataset.idx)];
        if (!t) return;
        tip.innerHTML = [
          `<strong>Turn #${t.turn}</strong>${t.compacted ? ' · <span style="color:var(--fa-crimson)">已压缩</span>' : ''}`,
          `总上下文: ${fmtExact(t.totalContext)}`,
          `缓存复用: ${fmtExact(t.cacheRead)} (${fmtPct(t.cacheHitRate)})`,
          `新增输入: ${fmtExact(t.uncachedInput)}`,
          `本轮输出: ${fmtExact(t.outputTokens)}`,
        ].join('<br>');
        tip.classList.remove('hidden');
      });
      hit.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    });

    // Reverse chronological table (latest turn at top)
    tbody.innerHTML = turns
      .slice()
      .reverse()
      .map((t) => {
        const hitCls = t.cacheHitRate >= 0.7 ? 'hit-hi' : t.cacheHitRate >= 0.35 ? 'hit-mid' : 'hit-lo';
        return `
          <tr class="${t.compacted ? 'compact-row' : ''}">
            <td>T${t.turn}${t.compacted ? ' ✂' : ''}</td>
            <td title="${fmtExact(t.totalContext)}">${fmtTokens(t.totalContext)}</td>
            <td class="${hitCls}" title="${fmtExact(t.cacheRead)} cached">${fmtPct(t.cacheHitRate, 0)}</td>
            <td title="${fmtExact(t.uncachedInput)} uncached">+${fmtTokens(t.uncachedInput)}</td>
            <td title="${fmtExact(t.outputTokens)} output">${fmtTokens(t.outputTokens)}</td>
          </tr>
        `;
      })
      .join('');
  }

  // ---------- UI Interactions ----------
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.ed-tab').forEach((btn) => {
      const on = btn.dataset.tab === tabName;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
  }

  document.querySelectorAll('.ed-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-subagents-toggle').addEventListener('click', () => {
    const drawer = $('subagents-drawer');
    const isHidden = drawer.classList.toggle('hidden');
    $('btn-subagents-toggle').setAttribute('aria-expanded', String(!isHidden));
  });

  $('btn-view-all-ledger').addEventListener('click', () => {
    state.filterCat = 'all';
    state.filterCache = 'all';
    switchTab('ledger');
    if (state.snapshot) renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
  });

  $('btn-refresh').addEventListener('click', () => {
    state.etag = '';
    poll({ force: true });
  });

  $('btn-scheme').addEventListener('click', () => {
    const order = ['auto', 'dark', 'light'];
    const next = order[(order.indexOf(state.schemeOverride) + 1) % order.length];
    state.schemeOverride = next;
    applyTheme();
    const names = { auto: '跟随主题', dark: '暗夜剧场', light: '羊皮纸档案' };
    $('btn-scheme').title = `当前配色：${names[next]}（点击切换）`;
  });

  $('conv-select').addEventListener('change', (e) => {
    state.selectedConvId = e.target.value || '';
    state.etag = '';
    state.expandedIds.clear();
    renderConvSelect();
    poll({ force: true });
  });

  $('btn-back-current').addEventListener('click', () => {
    state.selectedConvId = '';
    state.etag = '';
    state.expandedIds.clear();
    renderConvSelect();
    poll({ force: true });
  });

  $('ledger-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    if (state.snapshot) renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
  });

  $('btn-sort').addEventListener('click', () => {
    state.sortBy = state.sortBy === 'tokens' ? 'order' : 'tokens';
    $('btn-sort').textContent = state.sortBy === 'tokens' ? '按大小 ↓' : '按顺序 ↑';
    if (state.snapshot) renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
  });

  document.querySelectorAll('.cache-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filterCache = btn.dataset.cache || 'all';
      document.querySelectorAll('.cache-pill').forEach((b) => b.classList.toggle('active', b === btn));
      if (state.snapshot) renderLedger(state.snapshot.categories || [], state.snapshot.items || []);
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      poll({ background: true });
    }
    schedulePoll();
  });

  // Boot!
  poll({ force: true }).then(() => schedulePoll());
})();
