// 官方数据（键/英文/中文）直读 minecraft-bilin，本地仅存社区译名
// 数据源按顺序尝试：GitHub raw 直连失败时回退到 jsDelivr CDN 镜像
const EN_US_URLS = [
  'https://raw.githubusercontent.com/QingGo/minecraft-bilin/main/_export/en_us.json',
  'https://cdn.jsdelivr.net/gh/QingGo/minecraft-bilin@main/_export/en_us.json'
];
const ZH_CN_URLS = [
  'https://raw.githubusercontent.com/QingGo/minecraft-bilin/main/_export/zh_cn.json',
  'https://cdn.jsdelivr.net/gh/QingGo/minecraft-bilin@main/_export/zh_cn.json'
];
// 社区译名：优先线上仓库，失败回退 jsDelivr CDN 镜像
const COMMUNITY_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/translations.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/translations.json'
];
const WORKER_BASE = 'https://minegloss-worker.1483644841.workers.dev'; // 仅用于下载计数 + 提交
const FETCH_TIMEOUT = 12000; // 单次请求超时（毫秒）
const CACHE_PREFIX = 'minegloss_cache:'; // localStorage 缓存前缀，弱网时兜底
const COOKIE_NAME = 'local_submissions';
const REFRESH_INTERVAL = 5 * 60 * 1000; // 5 分钟
const WINDOW_SIZE = 30; // 滚动区域最多同时挂载的条目数，超出范围直接卸载
const OVERSCAN_ABOVE = 5; // 窗口顶部额外保留的条目数，减少向上滚动时的重建频率

let allEntries = [];          // 全部条目数据
let countMap = new Map();     // itemKey -> 下载次数
let localSubmissions = loadLocalSubmissions();
const selectedSet = new Set(); // 已选译名 key
let filteredEntries = [];     // 过滤+排序后的结果
let refreshTimer = null;
let currentQuery = '';
const inputDrafts = new Map(); // entryId -> 输入框未提交的内容，重渲染后恢复

// ---------- 虚拟滚动状态 ----------
// 条目高度按布局模式分别缓存（宽/窄屏条目高度差异较大），未测量的条目用平均值估算
const heightCache = { wide: new Map(), narrow: new Map() };
const heightStats = { wide: { sum: 0, count: 0 }, narrow: { sum: 0, count: 0 } };
let renderStart = 0; // 当前挂载窗口 [renderStart, renderEnd)
let renderEnd = 0;
let prefixOffsets = new Float64Array(0); // prefixOffsets[i]：第 i 条顶部相对列表内容顶部的偏移
let prefixDirty = true;

function loadLocalSubmissions() {
  try {
    const raw = document.cookie.split('; ').find(r => r.startsWith(COOKIE_NAME + '='));
    if (!raw) return [];
    return JSON.parse(decodeURIComponent(raw.slice(COOKIE_NAME.length + 1)));
  } catch {
    return [];
  }
}

function saveLocalSubmissions(subs) {
  document.cookie = `${COOKIE_NAME}=${encodeURIComponent(JSON.stringify(subs))}; path=/; max-age=31536000`;
}

function itemKey(entryId, translation) {
  return entryId + '\0' + translation;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function highlight(text) {
  if (!currentQuery) return escapeHtml(text);
  const safe = escapeHtml(text);
  const esc = currentQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return safe.replace(new RegExp(esc, 'gi'), m => `<mark>${m}</mark>`);
  } catch {
    return safe;
  }
}

function findEntry(entryId) {
  return allEntries.find(e => e.id === entryId);
}

function findCommunity(entryId, translation) {
  const entry = findEntry(entryId);
  return entry ? (entry.community || []).find(c => c.translation === translation) : null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 带超时与重试的 JSON 请求，避免弱网下长时间挂起
async function fetchJson(url, { timeout = FETCH_TIMEOUT, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + url);
      return await res.json();
    } catch (err) {
      lastError = err;
      if (attempt < retries) await sleep(600 * Math.pow(2, attempt)); // 指数退避后重试
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('fetch failed: ' + url);
}

// 依次尝试多个镜像/回退地址，任一成功即返回
async function fetchFirstAvailable(urls, options) {
  let lastError;
  for (const url of urls) {
    try {
      return await fetchJson(url, options);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('no available source');
}

function readCache(key) {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeCache(key, data) {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ time: Date.now(), data }));
  } catch {}
}

// 网络请求失败时回退到上一次成功缓存的数据
async function loadWithCache(key, urls, options) {
  try {
    const data = await fetchFirstAvailable(urls, options);
    writeCache(key, data);
    return data;
  } catch (err) {
    const cached = readCache(key);
    if (cached) return cached;
    throw err;
  }
}

// 社区译名数据：优先线上仓库，失败回退本地，最后使用缓存
async function fetchCommunity() {
  try {
    return await loadWithCache('community', COMMUNITY_URLS, { retries: 1 });
  } catch {
    return { community: {} };
  }
}

// 从 Worker 获取下载计数（失败不影响主流程）
async function fetchStats() {
  try {
    const obj = await fetchJson(`${WORKER_BASE}/stats`, { timeout: 6000, retries: 1 });
    if (obj && typeof obj === 'object') countMap = new Map(Object.entries(obj));
  } catch {}
}

function showLoadError(message) {
  const el = document.getElementById('load-error');
  if (!el) return;
  const text = el.querySelector('.load-error-text');
  if (text) text.textContent = message;
  el.hidden = false;
}

function hideLoadError() {
  const el = document.getElementById('load-error');
  if (el) el.hidden = true;
}

function setLoading(on) {
  const el = document.getElementById('loading-indicator');
  if (el) el.hidden = !on;
}

// 由原始数据构建条目列表，并合并 cookie 中的本地提交
function buildEntries(enUs, zhCn, communityData) {
  const community = (communityData && communityData.community) || {};
  const entries = [];
  for (const key of Object.keys(enUs)) {
    entries.push({
      id: key,
      source: enUs[key],
      official: zhCn[key] || '',
      community: (community[key] || []).map(c => ({
        ...c,
        downloads: countMap.get(itemKey(key, c.translation)) || 0,
        state: undefined
      }))
    });
  }

  // 比对 cookie 中的本地提交与最新数据
  const remaining = [];
  for (const sub of localSubmissions) {
    const entry = entries.find(e => e.id === sub.entry_id);
    if (!entry) continue; // 条目已不存在
    const exists = entry.community.some(c => c.translation === sub.translation);
    if (exists) continue; // 已入库，删除标签
    remaining.push(sub);
    entry.community.push({ translation: sub.translation, downloads: 0, state: sub.state });
  }

  localSubmissions = remaining;
  saveLocalSubmissions(remaining);
  return entries;
}

function renderData(enUs, zhCn, communityData) {
  // 刷新前记录视野锚点：数据更新后按锚点重建窗口，保证滚动位置不变
  const anchor = captureAnchor();
  allEntries = buildEntries(enUs, zhCn, communityData);
  filteredEntries = computeFilteredEntries();
  invalidatePrefix();
  if (anchor) restoreAnchor(anchor);
  else resetToTop();
  updateSelectedCount();
  updateViewAnchor();
}

// 首屏优先用浏览器缓存（localStorage）立即渲染，减少白屏等待
function renderFromCache() {
  const enUs = readCache('en_us');
  if (!enUs) return false;
  const zhCn = readCache('zh_cn') || {};
  const communityData = readCache('community') || { community: {} };
  renderData(enUs, zhCn, communityData);
  return true;
}

// 刷新数据：直读官方数据 + 社区译名 + 计数，比对 cookie 本地提交
async function refreshData() {
  const hasData = allEntries.length > 0;
  if (!hasData) {
    // 有缓存先秒开，无缓存才显示加载提示
    if (!renderFromCache()) setLoading(true);
  }

  // 各数据源独立加载，单一失败不影响其他部分
  const [enUsRes, zhCnRes, communityRes] = await Promise.allSettled([
    loadWithCache('en_us', EN_US_URLS),
    loadWithCache('zh_cn', ZH_CN_URLS),
    fetchCommunity()
  ]);

  setLoading(false);

  if (enUsRes.status !== 'fulfilled') {
    if (!allEntries.length) showLoadError('数据加载失败，请检查网络后重试');
    return;
  }
  hideLoadError();

  try {
    const enUs = enUsRes.value || {};
    const zhCn = zhCnRes.status === 'fulfilled'
      ? (zhCnRes.value || {})
      : (readCache('zh_cn') || {});
    const communityData = communityRes.status === 'fulfilled'
      ? communityRes.value
      : (readCache('community') || { community: {} });
    await fetchStats();
    renderData(enUs, zhCn, communityData);
  } catch {}
}

// 社区译名项 HTML：批量渲染时用字符串拼接，比逐个 createElement 快得多
function communityItemHtml(entryId, c) {
  const selected = selectedSet.has(itemKey(entryId, c.translation)) ? ' selected' : '';
  let tagHtml = '';
  if (c.state === 'pending' || c.state === 'review') {
    const pending = c.state === 'pending';
    tagHtml = `<span class="tag ${pending ? 'tag-pending' : 'tag-review'}">${pending ? '待提交' : '待审核'}</span>`;
    if (pending) tagHtml += '<button type="button" class="del-btn" title="删除">×</button>';
  }
  return `<div class="community-item${selected}"`
    + ` data-entry-id="${escapeHtml(entryId)}" data-translation="${escapeHtml(c.translation)}">`
    + '<span class="check">✓</span>'
    + `<span class="text">${highlight(c.translation)}</span>`
    + tagHtml
    + `<span class="dl-count">已下载 ${c.downloads || 0} 次</span>`
    + '</div>';
}

function buildCommunityItem(entryId, c) {
  const wrap = document.createElement('div');
  wrap.innerHTML = communityItemHtml(entryId, c);
  return wrap.firstElementChild;
}

function buildEntry(e) {
  const li = document.createElement('li');
  li.className = 'entry';
  li.dataset.entryId = e.id;

  const community = (e.community || []).slice().sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
  const draft = inputDrafts.get(e.id) || '';
  li.innerHTML = `
    <div class="entry-left">
      <div class="key">${highlight(e.id)}</div>
      <div class="source">${highlight(e.source)}</div>
      <div class="official">${highlight(e.official)}</div>
    </div>
    <div class="entry-right">
      <div class="choices">${community.map(c => communityItemHtml(e.id, c)).join('')}</div>
      <div class="submit-row">
        <input type="text" class="new-translation" maxlength="2048" placeholder="输入新译名" value="${escapeHtml(draft)}">
        <button type="button" class="submit-own">确定</button>
      </div>
    </div>`;
  return li;
}

// 计算过滤+排序后的条目（不触碰 DOM）
function computeFilteredEntries() {
  let entries = allEntries.slice();

  currentQuery = (document.getElementById('search-input').value || '').trim();
  const q = currentQuery.toLowerCase();
  if (q) {
    entries = entries.filter(e =>
      e.id.toLowerCase().includes(q) ||
      e.source.toLowerCase().includes(q) ||
      e.official.toLowerCase().includes(q) ||
      (e.community || []).some(c => c.translation.toLowerCase().includes(q))
    );
  }

  const filter = document.getElementById('filter-select').value;
  if (filter === 'has-community') {
    entries = entries.filter(e => (e.community || []).length > 0);
  } else if (filter === 'pending') {
    entries = entries.filter(e => (e.community || []).some(c => c.state === 'pending'));
  } else if (filter === 'review') {
    entries = entries.filter(e => (e.community || []).some(c => c.state === 'review'));
  }

  const sort = document.getElementById('sort-select').value;
  if (sort === 'community-count') {
    entries.sort((a, b) => (b.community?.length || 0) - (a.community?.length || 0));
  } else if (sort === 'total-downloads') {
    const sum = e => (e.community || []).reduce((s, c) => s + (c.downloads || 0), 0);
    entries.sort((a, b) => sum(b) - sum(a));
  }

  return entries;
}

function applyFilters() {
  filteredEntries = computeFilteredEntries();
  scrollJumpToken++; // 终止进行中的定位流程
  jumpInProgress = false;
  invalidatePrefix();
  resetToTop();
  updateSelectedCount();
  updateViewAnchor();
}

// ---------- 虚拟滚动 ----------
// 滚动区域只挂载可视位置附近的少量条目，其余条目的高度由上下占位条承担，
// DOM 数量恒定后，折叠动画、自动刷新等操作不再随条目总数变慢
function isNarrow() {
  return NARROW_LAYOUT.matches;
}

function activeHeights() {
  return isNarrow() ? heightCache.narrow : heightCache.wide;
}

function activeStats() {
  return isNarrow() ? heightStats.narrow : heightStats.wide;
}

let cachedListGap = null;
function listGap() {
  if (cachedListGap == null) {
    const list = document.getElementById('entries-list');
    cachedListGap = parseFloat(getComputedStyle(list).rowGap) || 0;
  }
  return cachedListGap;
}

// 未测量条目的高度估算：优先用同布局下已测量条目的平均值
function defaultEntryHeight() {
  const stats = activeStats();
  return stats.count > 0 ? stats.sum / stats.count : (isNarrow() ? 260 : 96);
}

function entryHeight(entry) {
  const h = activeHeights().get(entry.id);
  return h == null ? defaultEntryHeight() : h;
}

function invalidatePrefix() {
  prefixDirty = true;
}

// 前缀偏移：prefixOffsets[i] 为第 i 条顶部相对列表内容顶部的距离（含条目间距）
function rebuildPrefix() {
  const n = filteredEntries.length;
  const gap = listGap();
  prefixOffsets = new Float64Array(n + 1);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    prefixOffsets[i] = acc;
    acc += entryHeight(filteredEntries[i]) + gap;
  }
  prefixOffsets[n] = acc;
  prefixDirty = false;
}

// 当前滚动视口顶部在「列表内容坐标系」中的位置
function viewportPosInList() {
  const list = document.getElementById('entries-list');
  const section = document.getElementById('entries-section');
  return isNarrow()
    ? -(list.getBoundingClientRect().top - section.getBoundingClientRect().top)
    : -list.getBoundingClientRect().top;
}

// 可见区域顶部参考线（宽屏扣除吸顶顶栏，窄屏为列表区顶部）
function viewTopLine() {
  if (isNarrow()) return document.getElementById('entries-section').getBoundingClientRect().top;
  return document.getElementById('top-bar')?.getBoundingClientRect().bottom || 0;
}

// 二分查找包含指定内容位置的条目索引
function indexAtPos(pos) {
  const n = filteredEntries.length;
  if (!n) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (prefixOffsets[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function scrollByPx(delta) {
  if (!delta) return;
  if (isNarrow()) document.getElementById('entries-section').scrollTop += delta;
  else window.scrollBy(0, delta);
}

// 挂载 [start, end) 区间条目，用上下占位条补齐其余部分的高度
function mountWindow(start, end) {
  const list = document.getElementById('entries-list');
  const n = filteredEntries.length;
  start = Math.max(0, Math.min(start, n));
  end = Math.max(start, Math.min(end, n));

  const frag = document.createDocumentFragment();
  let topSpacer = null;
  let bottomSpacer = null;
  if (start > 0) {
    topSpacer = document.createElement('li');
    topSpacer.className = 'entries-spacer';
    frag.appendChild(topSpacer);
  }
  for (let i = start; i < end; i++) frag.appendChild(buildEntry(filteredEntries[i]));
  if (end < n) {
    bottomSpacer = document.createElement('li');
    bottomSpacer.className = 'entries-spacer';
    frag.appendChild(bottomSpacer);
  }
  list.innerHTML = '';
  list.appendChild(frag);

  // 实测本窗口条目高度并更新缓存，供前缀偏移与占位条高度使用
  const heights = activeHeights();
  const stats = activeStats();
  for (const node of list.querySelectorAll('.entry')) {
    const h = node.getBoundingClientRect().height;
    if (!h) continue;
    const id = node.dataset.entryId;
    const prev = heights.get(id);
    if (prev == null) { stats.sum += h; stats.count++; }
    else stats.sum += h - prev;
    heights.set(id, h);
  }
  renderStart = start;
  renderEnd = end;
  rebuildPrefix();

  const gap = listGap();
  if (topSpacer) topSpacer.style.height = Math.max(0, prefixOffsets[start] - gap) + 'px';
  if (bottomSpacer) bottomSpacer.style.height = Math.max(0, prefixOffsets[n] - prefixOffsets[end] - gap) + 'px';
  updateListScrollbar();
}

// 已挂载窗口是否完整覆盖当前视口（上不露占位空白、下不露占位空白）
function windowCoversViewport() {
  const entries = document.querySelectorAll('#entries-list .entry');
  if (!entries.length) return false;
  const last = entries[entries.length - 1];
  const bottom = isNarrow()
    ? document.getElementById('entries-section').getBoundingClientRect().bottom
    : window.innerHeight;
  return last.getBoundingClientRect().bottom >= bottom;
}

// 根据当前滚动位置调整挂载窗口；跨越窗口时保持视觉位置连续，避免跳动
function updateWindow() {
  const n = filteredEntries.length;
  if (!n) return;
  if (prefixDirty) rebuildPrefix();

  const pos = viewportPosInList();
  const idx = indexAtPos(pos);
  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  const end = Math.min(n, start + WINDOW_SIZE);

  if (start === renderStart && end === renderEnd) return; // 窗口无需变化
  if (renderEnd > renderStart && idx >= renderStart && windowCoversViewport()) return; // 窗口已覆盖视口

  const list = document.getElementById('entries-list');
  // 旧窗口中某个条目的视觉位置，重建后按它对齐
  let anchorEl = null;
  let anchorTop = 0;
  if (renderEnd > renderStart) {
    const aIdx = Math.min(Math.max(idx, renderStart), renderEnd - 1);
    const node = list.querySelector(`.entry[data-entry-id="${CSS.escape(filteredEntries[aIdx].id)}"]`);
    if (node) { anchorEl = node; anchorTop = node.getBoundingClientRect().top; }
  }
  const anchorId = anchorEl ? anchorEl.dataset.entryId : null;

  mountWindow(start, end);

  const anchor = anchorId
    ? list.querySelector(`.entry[data-entry-id="${CSS.escape(anchorId)}"]`)
    : null;
  if (anchor) {
    scrollByPx(anchor.getBoundingClientRect().top - anchorTop);
    return;
  }

  // 直接拖动滚动条跨过整个窗口时没有共同锚点：把目标条目对齐到视口顶部。
  // 注意不能用挂载前的位置估算做基准——新窗口测量会更新平均高度，
  // 前缀偏移随之变化，按旧基准对齐会把内容顶到视口之外
  const el = list.querySelector(`.entry[data-entry-id="${CSS.escape(filteredEntries[idx].id)}"]`);
  if (el) scrollByPx(el.getBoundingClientRect().top - viewTopLine());
}

// 记录视野顶部条目及其相对视口顶部的偏移，供数据刷新后还原
function captureAnchor() {
  if (!filteredEntries.length || renderEnd <= renderStart) return null;
  if (prefixDirty) rebuildPrefix();
  const base = isNarrow() ? document.getElementById('entries-section').getBoundingClientRect().top : 0;
  const idx = indexAtPos(viewportPosInList());
  let el = document.querySelector(`.entry[data-entry-id="${CSS.escape(filteredEntries[idx].id)}"]`);
  if (!el) {
    // 兜底：取第一条底边越过视口顶部的已挂载条目
    for (const node of document.querySelectorAll('#entries-list .entry')) {
      if (node.getBoundingClientRect().bottom > base) { el = node; break; }
    }
  }
  if (!el) return null;
  return { id: el.dataset.entryId, offset: el.getBoundingClientRect().top - base };
}

// 按锚点重建窗口并把锚点放回原视觉位置（自动刷新后保持滚动位置）
function restoreAnchor(anchor) {
  const idx = filteredEntries.findIndex(e => e.id === anchor.id);
  if (idx < 0) { resetToTop(); return; }
  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  mountWindow(start, Math.min(filteredEntries.length, start + WINDOW_SIZE));
  const el = document.querySelector(`.entry[data-entry-id="${CSS.escape(anchor.id)}"]`);
  if (!el) return;
  const base = isNarrow() ? document.getElementById('entries-section').getBoundingClientRect().top : 0;
  scrollByPx(el.getBoundingClientRect().top - base - anchor.offset);
}

function resetToTop() {
  mountWindow(0, Math.min(filteredEntries.length, WINDOW_SIZE));
  if (isNarrow()) document.getElementById('entries-section').scrollTop = 0;
  else window.scrollTo(0, 0);
}

function updateSelectedCount() {
  document.getElementById('selected-count').textContent = selectedSet.size;
  renderChangesPanel();
}

// 渲染右侧「已选改动」列表
function renderChangesPanel() {
  const list = document.getElementById('changes-list');
  list.innerHTML = '';
  const items = Array.from(selectedSet).map(k => {
    const idx = k.indexOf('\0');
    return { entry_id: k.slice(0, idx), translation: k.slice(idx + 1) };
  });
  for (const { entry_id, translation } of items) {
    const entry = findEntry(entry_id);
    if (!entry) continue;
    const li = document.createElement('li');
    li.className = 'change-item';
    li.dataset.entryId = entry_id;
    li.innerHTML = `
      <div class="change-source">${escapeHtml(entry.source)}</div>
      <div class="change-arrow">${escapeHtml(entry.official)} → <strong>${escapeHtml(translation)}</strong></div>
    `;
    list.appendChild(li);
  }
}

function addPendingTranslation(entryId, translation) {
  const entry = findEntry(entryId);
  if (!entry) return;
  if (!entry.community) entry.community = [];
  entry.community.push({ translation, downloads: 0, state: 'pending' });

  if (!localSubmissions.some(s => s.entry_id === entryId && s.translation === translation)) {
    localSubmissions.push({ entry_id: entryId, translation, state: 'pending' });
    saveLocalSubmissions(localSubmissions);
  }
}

// 局部插入待提交项到当前 DOM（不触发全量重渲染，避免滚动跳动）
function insertPendingIntoDom(entryId, translation) {
  const entryLi = document.querySelector(`.entry[data-entry-id="${entryId}"]`);
  if (!entryLi) return;
  const choices = entryLi.querySelector('.choices');
  const item = buildCommunityItem(entryId, { translation, downloads: 0, state: 'pending' });
  choices.appendChild(item);
}

function removePending(entryId, translation) {
  const entry = findEntry(entryId);
  if (!entry) return;
  entry.community = (entry.community || []).filter(c => !(c.translation === translation && c.state === 'pending'));
  selectedSet.delete(itemKey(entryId, translation));
  localSubmissions = localSubmissions.filter(s => !(s.entry_id === entryId && s.translation === translation && s.state === 'pending'));
  saveLocalSubmissions(localSubmissions);
  // 局部移除 DOM，避免全量重渲染导致滚动跳动
  const item = document.querySelector(`.community-item[data-entry-id="${entryId}"][data-translation="${CSS.escape(translation)}"]`);
  if (item) item.remove();
  updateSelectedCount();
}

function setReview(entryId, translation) {
  const c = findCommunity(entryId, translation);
  if (c) c.state = 'review';
  const sub = localSubmissions.find(s => s.entry_id === entryId && s.translation === translation);
  if (sub) sub.state = 'review';
}

// 窄屏：立即把横向滑动面板切回条目列表（不播放动画，避免等待）
function showEntriesPanel() {
  if (!NARROW_LAYOUT.matches) return;
  const section = document.getElementById('entries-section');
  const mainEl = document.querySelector('main');
  if (!mainEl) return;
  mainEl.scrollLeft = mainEl.scrollLeft
    + section.getBoundingClientRect().left - mainEl.getBoundingClientRect().left;
}

// 定位流程进行期间忽略用户手动滚动（滚轮/触摸/按键不打断）；
// 仅每次新的定位会递增令牌，取消上一轮尚未完成的流程
let scrollJumpToken = 0;
// 定位流程进行中：暂停滚动驱动的窗口重建，避免重建后的对齐校正与定位抢滚动位置
let jumpInProgress = false;

// 定位到指定条目：按索引挂载目标附近窗口 → 居中 → 逐帧校正余差
function scrollToEntry(idx, flash = true) {
  const entry = filteredEntries[idx];
  if (!entry) return;
  const token = ++scrollJumpToken;
  jumpInProgress = true;
  const section = document.getElementById('entries-section');

  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  mountWindow(start, Math.min(filteredEntries.length, start + WINDOW_SIZE));
  const el = document.querySelector(`.entry[data-entry-id="${CSS.escape(entry.id)}"]`);
  if (!el) { jumpInProgress = false; return; }

  // 返回「目标当前位置」与「居中期望位置」的差值：正值表示还需向下滚动
  const measure = () => {
    const rect = el.getBoundingClientRect();
    if (isNarrow()) {
      const sRect = section.getBoundingClientRect();
      return rect.top - sRect.top - Math.max(0, (section.clientHeight - rect.height) / 2);
    }
    const header = document.getElementById('top-bar');
    const footer = document.getElementById('site-footer');
    const headerH = header ? header.getBoundingClientRect().height : 0;
    const footerH = footer ? footer.getBoundingClientRect().height : 0;
    const inset = headerH
      + Math.max(0, (window.innerHeight - headerH - footerH - rect.height) / 2);
    return rect.top - inset;
  };

  scrollByPx(measure());

  if (flash) {
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }

  // 挂载后字体/换行可能微调高度，连续多帧校正余差
  let frames = 0;
  const settle = () => {
    if (token !== scrollJumpToken) return;
    const delta = measure();
    if (Math.abs(delta) <= 1 || frames++ >= 10) { jumpInProgress = false; return; }
    scrollByPx(delta);
    requestAnimationFrame(settle);
  };
  requestAnimationFrame(settle);
}

document.addEventListener('click', (e) => {
  // 点击「已选改动」项：切换到条目列表并定位
  const changeItem = e.target.closest('.change-item');
  if (changeItem) {
    // 提交确认弹窗中的列表仅作展示，不参与定位跳转，也不闪红
    if (changeItem.closest('#submit-modal')) return;
    const entryId = changeItem.dataset.entryId;
    const idx = filteredEntries.findIndex(en => en.id === entryId);
    if (idx < 0) {
      // 条目被搜索/筛选排除在滚动区外，无法定位：闪红提示
      changeItem.classList.remove('flash-error');
      void changeItem.offsetWidth; // 强制重排以重启动画
      changeItem.classList.add('flash-error');
      setTimeout(() => changeItem.classList.remove('flash-error'), 1200);
      return;
    }
    showEntriesPanel(); // 确认条目存在后再切换窄屏左右面板
    scrollToEntry(idx);
    return;
  }

  const delBtn = e.target.closest('.del-btn');
  if (delBtn) {
    const item = delBtn.closest('.community-item');
    removePending(item.dataset.entryId, item.dataset.translation);
    return;
  }

  // 点击译名项：同一原文单选，再点取消（局部改 DOM）
  const item = e.target.closest('.community-item');
  if (item) {
    const entryId = item.dataset.entryId;
    const translation = item.dataset.translation;
    const key = itemKey(entryId, translation);
    if (selectedSet.has(key)) {
      selectedSet.delete(key);
      item.classList.remove('selected');
    } else {
      const entryLi = item.closest('.entry');
      entryLi.querySelectorAll('.community-item').forEach(it => it.classList.remove('selected'));
      for (const k of Array.from(selectedSet)) {
        if (k.startsWith(entryId + '\0')) selectedSet.delete(k);
      }
      selectedSet.add(key);
      item.classList.add('selected');
    }
    updateSelectedCount();
    return;
  }

  // 确定按钮：校验重名后加入
  const submitBtn = e.target.closest('.submit-own');
  if (submitBtn) {
    const entryLi = submitBtn.closest('.entry');
    const entryId = entryLi.dataset.entryId;
    const input = entryLi.querySelector('.new-translation');
    const val = input.value.trim();
    if (!val) { input.focus(); return; }

    const entry = findEntry(entryId);
    if (entry.official === val || (entry.community || []).some(c => c.translation === val)) {
      alert('译名已存在，不能重复');
      return;
    }

    addPendingTranslation(entryId, val);
    insertPendingIntoDom(entryId, val);
    inputDrafts.delete(entryId);
    input.value = ''; // 提交后清空输入框，方便继续输入下一个译名
    input.focus({ preventScroll: true });
  }
});

// 滚动监听：按滚动位置重建挂载窗口，并记录视野锚点
let scrollTicking = false;
const NARROW_LAYOUT = window.matchMedia('(max-width: 640px)');

function handleListScroll() {
  if (scrollTicking) return;
  scrollTicking = true;
  requestAnimationFrame(() => {
    scrollTicking = false;
    if (!jumpInProgress) updateWindow();
    updateViewAnchor();
    updateListScrollbar();
  });
}

// 记录当前视野顶部条目：宽窄屏切换时以它为锚点重建列表，保证切换前后位置一致
let lastAnchorId = null;

function updateViewAnchor() {
  const entries = document.querySelectorAll('#entries-list .entry');
  if (!entries.length) return;
  const line = viewTopLine();
  for (const node of entries) {
    if (node.getBoundingClientRect().bottom > line) {
      lastAnchorId = node.dataset.entryId;
      return;
    }
  }
  lastAnchorId = entries[entries.length - 1].dataset.entryId;
}

// ---------- 自制滚动条 ----------
// 宽屏固定在视口最右侧，窄屏用 sticky 容器贴在列表区右侧；
// 容器本身零宽、滑块绝对定位，不占用任何布局空间，也不影响窄屏横向滑动对齐
const listScrollbar = document.getElementById('list-scrollbar');
const listScrollbarThumb = document.getElementById('list-scrollbar-thumb');
let scrollbarDrag = null;

// 当前滚动容器的度量与滚动设置：宽屏用页面滚动，窄屏用列表区滚动
function scrollbarTarget() {
  if (NARROW_LAYOUT.matches) {
    const section = document.getElementById('entries-section');
    return {
      view: section.clientHeight,
      total: section.scrollHeight,
      pos: section.scrollTop,
      scrollTo: (v) => { section.scrollTop = v; }
    };
  }
  const view = window.innerHeight;
  const total = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
  return {
    view,
    total,
    pos: window.scrollY,
    scrollTo: (v) => window.scrollTo(0, v)
  };
}

function updateListScrollbar() {
  if (!listScrollbar || !listScrollbarThumb) return;
  const target = scrollbarTarget();
  // 窄屏容器随列表内容滚动，用 transform 抵消滚动量，始终贴住列表可视区顶部
  listScrollbar.style.transform = NARROW_LAYOUT.matches ? `translateY(${target.pos}px)` : '';
  const trackH = Math.max(0, target.view - 16); // 上下各留 8px
  const maxScroll = Math.max(0, target.total - target.view);
  if (target.total <= target.view + 4 || trackH < 40) {
    listScrollbar.classList.remove('active');
    return;
  }
  listScrollbar.classList.add('active');
  const thumbH = Math.max(36, Math.round(trackH * target.view / target.total));
  const maxTravel = Math.max(1, trackH - thumbH);
  const top = 8 + (maxScroll > 0 ? (target.pos / maxScroll) * maxTravel : 0);
  listScrollbarThumb.style.height = thumbH + 'px';
  listScrollbarThumb.style.transform = `translateY(${top}px)`;
}

if (listScrollbarThumb) {
  listScrollbarThumb.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const target = scrollbarTarget();
    const trackH = Math.max(0, target.view - 16);
    const thumbH = listScrollbarThumb.offsetHeight || 36;
    scrollbarDrag = {
      startY: e.clientY,
      startScroll: target.pos,
      maxTravel: Math.max(1, trackH - thumbH),
      maxScroll: Math.max(0, target.total - target.view),
      scrollTo: target.scrollTo
    };
    listScrollbarThumb.setPointerCapture(e.pointerId);
  });

  listScrollbarThumb.addEventListener('pointermove', (e) => {
    if (!scrollbarDrag) return;
    const dy = e.clientY - scrollbarDrag.startY;
    scrollbarDrag.scrollTo(
      scrollbarDrag.startScroll + (dy / scrollbarDrag.maxTravel) * scrollbarDrag.maxScroll
    );
  });

  const endScrollbarDrag = () => { scrollbarDrag = null; };
  listScrollbarThumb.addEventListener('pointerup', endScrollbarDrag);
  listScrollbarThumb.addEventListener('pointercancel', endScrollbarDrag);
}

// 列表区尺寸变化（折叠顶栏、旋转屏幕等）或页面内容高度变化时重新计算滑块几何
const scrollbarResizeObserver = new ResizeObserver(() => requestAnimationFrame(updateListScrollbar));
scrollbarResizeObserver.observe(document.getElementById('entries-section'));
scrollbarResizeObserver.observe(document.body);
window.addEventListener('resize', () => requestAnimationFrame(updateListScrollbar));


// 宽窄屏切换：条目宽度与高度估算都按旧布局算的，
// 直接沿用旧状态会位置错乱，需要按锚点条目重建窗口并重新对齐
let layoutModeTimer = 0;
NARROW_LAYOUT.addEventListener('change', () => {
  clearTimeout(layoutModeTimer);
  layoutModeTimer = setTimeout(restoreAfterLayoutModeChange, 0);
});

function restoreAfterLayoutModeChange() {
  scrollJumpToken++; // 终止仍在进行的定位流程
  jumpInProgress = false;
  const anchorId = lastAnchorId;
  const mainEl = document.querySelector('main');
  if (mainEl) mainEl.scrollLeft = 0; // 回到条目列表面板，避免残留横向偏移
  document.getElementById('entries-section').scrollTop = 0;
  window.scrollTo(0, 0);
  invalidatePrefix(); // 新布局使用独立的高度缓存

  const idx = anchorId ? filteredEntries.findIndex(en => en.id === anchorId) : -1;
  if (idx <= 0) {
    resetToTop();
    return;
  }
  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  mountWindow(start, Math.min(filteredEntries.length, start + WINDOW_SIZE));
  const el = document.querySelector(`.entry[data-entry-id="${CSS.escape(anchorId)}"]`);
  if (!el) return;
  showEntriesPanel();
  scrollByPx(el.getBoundingClientRect().top - viewTopLine());
  updateViewAnchor();
  updateListScrollbar();
}

window.addEventListener('scroll', handleListScroll, { passive: true });
document.getElementById('entries-section').addEventListener('scroll', handleListScroll, { passive: true });
// 记录输入框草稿：自动刷新重渲染后恢复，避免用户已输入内容被清空
document.addEventListener('input', (e) => {
  const input = e.target.closest?.('.new-translation');
  if (!input) return;
  const entryId = input.closest('.entry')?.dataset.entryId;
  if (!entryId) return;
  if (input.value) inputDrafts.set(entryId, input.value);
  else inputDrafts.delete(entryId);
});

// 输入框按 Enter 相当于点击确定
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const input = e.target.closest('.new-translation');
  if (!input) return;
  e.preventDefault();
  const btn = input.closest('.entry').querySelector('.submit-own');
  if (btn) btn.click();
});

document.getElementById('search-input').addEventListener('input', applyFilters);
document.getElementById('sort-select').addEventListener('change', applyFilters);
document.getElementById('filter-select').addEventListener('change', applyFilters);

// 提交确认弹窗：展示当前待提交内容（列表不可点击跳转），确认返回 true
function promptSubmitConfirm(pending) {
  const overlay = document.getElementById('submit-modal');
  const list = document.getElementById('submit-modal-list');
  const empty = document.getElementById('submit-modal-empty');
  const confirmBtn = document.getElementById('submit-confirm');
  const cancelBtn = document.getElementById('submit-cancel');

  list.innerHTML = '';
  // 按条目聚合：同一英文原文只展示一次，多条待提交译名合并到同一行
  const groups = new Map();
  for (const p of pending) {
    if (!groups.has(p.id)) groups.set(p.id, []);
    groups.get(p.id).push(p.translation);
  }
  for (const [entryId, translations] of groups) {
    const entry = findEntry(entryId);
    if (!entry) continue;
    const li = document.createElement('li');
    li.className = 'change-item submit-preview-item';
    li.innerHTML = `
      <div class="change-source">${escapeHtml(entry.source)}</div>
      <div class="change-arrow">${escapeHtml(entry.official)} → ${translations.map(t => `<strong>${escapeHtml(t)}</strong>`).join(' / ')}</div>
    `;
    list.appendChild(li);
  }
  empty.hidden = pending.length > 0;
  overlay.hidden = false;
  cancelBtn.focus();

  return new Promise(resolve => {
    function cleanup() {
      overlay.hidden = true;
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKey);
    }
    function onConfirm() { cleanup(); resolve(true); }
    function onCancel() { cleanup(); resolve(false); }
    function onOverlay(e) { if (e.target === overlay) onCancel(); }
    function onKey(e) { if (e.key === 'Escape') onCancel(); }
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKey);
  });
}

// 提交所有待提交译名给 Worker（合并创建 Issue）
document.getElementById('submit-all-btn').addEventListener('click', async () => {
  const pending = [];
  for (const e of allEntries) {
    for (const c of (e.community || [])) {
      if (c.state === 'pending') {
        pending.push({ id: e.id, translation: c.translation });
      }
    }
  }
  if (!pending.length) { alert('没有待提交的译名'); return; }

  const confirmed = await promptSubmitConfirm(pending);
  if (!confirmed) return;

  const btn = document.getElementById('submit-all-btn');
  btn.disabled = true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    let res;
    try {
      res = await fetch(`${WORKER_BASE}/api/submit-translations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submissions: pending }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(`提交失败：${data.error || res.status}`);
      return;
    }

    for (const p of pending) setReview(p.id, p.translation);
    saveLocalSubmissions(localSubmissions);
    applyFilters();
    alert(`提交成功：${data.total ?? pending.length} 条译名已提交`);
  } catch (err) {
    if (err.name === 'AbortError') {
      alert(`提交超时：${WORKER_BASE} 在 ${FETCH_TIMEOUT / 1000} 秒内未响应`);
    } else if (err instanceof TypeError) {
      alert(`无法连接 Worker（${WORKER_BASE}），请检查网络后重试`);
    } else {
      alert(`网络错误：${err.message}`);
    }
  }
  btn.disabled = false;
});

// 下载前弹窗：填写 zip 文件名（必填）与描述（可选），取消返回 null
function promptDownloadOptions() {
  const overlay = document.getElementById('download-modal');
  const nameInput = document.getElementById('zip-name-input');
  const descInput = document.getElementById('zip-desc-input');
  const error = document.getElementById('zip-name-error');
  const confirmBtn = document.getElementById('download-confirm');
  const cancelBtn = document.getElementById('download-cancel');

  nameInput.value = '';
  descInput.value = '';
  error.hidden = true;
  overlay.hidden = false;
  nameInput.focus();
  nameInput.select();

  return new Promise(resolve => {
    function cleanup() {
      overlay.hidden = true;
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKey);
    }
    function onConfirm() {
      // 去掉用户可能输入的 .zip 后缀，统一由程序补全
      const name = nameInput.value.trim().replace(/\.zip$/i, '');
      if (!name) { error.hidden = false; nameInput.focus(); return; }
      const description = descInput.value.trim();
      cleanup();
      resolve({ name: name + '.zip', description });
    }
    function onCancel() { cleanup(); resolve(null); }
    function onOverlay(e) { if (e.target === overlay) onCancel(); }
    function onKey(e) {
      if (e.key === 'Escape') { onCancel(); }
      else if (e.key === 'Enter') { onConfirm(); }
    }
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKey);
  });
}

// 打包下载：生成资源包 zip（pack.mcmeta + zh_cn.json）+ 计数
document.getElementById('download-btn').addEventListener('click', async () => {
  const selected = Array.from(selectedSet).map(k => {
    const idx = k.indexOf('\0');
    return { entry_id: k.slice(0, idx), translation: k.slice(idx + 1) };
  });
  if (!selected.length) { alert('请先选择译名'); return; }

  const options = await promptDownloadOptions();
  if (!options) return;

  const map = {};
  const items = [];
  for (const { entry_id, translation } of selected) {
    map[entry_id] = translation;
    items.push({ entry_id, translation });
  }

  // 生成资源包 zip
  try {
    if (typeof JSZip === 'undefined') { alert('JSZip 未加载'); return; }
    const zip = new JSZip();
    zip.file('pack.mcmeta', JSON.stringify({
      pack: {
        pack_format: 42,
        supported_formats: [16, 999],
        min_format: [16],
        max_format: [999],
        description: options.description
      }
    }, null, 2));
    zip.file('assets/minecraft/lang/zh_cn.json', JSON.stringify(map, null, 2));
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = options.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert('生成 zip 失败：' + err.message);
    return;
  }

  // 批量计数 +1
  try {
    const res = await fetch(`${WORKER_BASE}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items })
    });
    const data = await res.json();
    for (const r of (data.results || [])) {
      const k = itemKey(r.entry_id, r.translation);
      countMap.set(k, r.count);
      const c = findCommunity(r.entry_id, r.translation);
      if (c) c.downloads = r.count;
    }
    applyFilters();
  } catch {}
});

function startRefreshTimer() {
  stopRefreshTimer();
  refreshTimer = setInterval(refreshData, REFRESH_INTERVAL);
}

function stopRefreshTimer() {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refreshData();
    startRefreshTimer();
  } else {
    stopRefreshTimer();
  }
});

// 折叠动画进行期间暂停尺寸同步：写入 :root 自定义属性会触发全量样式重算，
// 列表内容越多越慢，因此改为动画结束后统一同步一次
let collapseAnimating = false;
let collapseSyncTimer = null;
let lastPanelOffset = 0;
let lastFooterH = 0;

// 右侧面板的 sticky 偏移同步为顶部栏实际高度，避免页面滚动时面板跟随滑动
function syncPanelStickyOffset() {
  if (collapseAnimating) return;
  const header = document.getElementById('top-bar');
  const main = document.querySelector('main');
  if (!header || !main) return;
  const padTop = parseFloat(getComputedStyle(main).paddingTop) || 0;
  const offset = Math.ceil(header.getBoundingClientRect().height + padTop);
  if (offset === lastPanelOffset) return;
  lastPanelOffset = offset;
  document.documentElement.style.setProperty('--panel-sticky-top', offset + 'px');
}
syncPanelStickyOffset();
new ResizeObserver(syncPanelStickyOffset).observe(document.getElementById('top-bar'));

// 同步固定页脚高度，供内容底部留白与右侧面板高度计算使用
function syncFooterHeight() {
  if (collapseAnimating) return;
  const footer = document.getElementById('site-footer');
  if (!footer) return;
  if (footer.classList.contains('collapsed')) return; // 折叠态高度由切换逻辑统一设置
  const h = Math.ceil(footer.getBoundingClientRect().height);
  if (h === lastFooterH) return;
  lastFooterH = h;
  document.documentElement.style.setProperty('--site-footer-h', h + 'px');
}
syncFooterHeight();
new ResizeObserver(syncFooterHeight).observe(document.getElementById('site-footer'));

// 窄屏折叠顶部工具栏：仅隐藏下面三行，标题行保留；页脚同步折叠
const topBar = document.getElementById('top-bar');
const siteFooter = document.getElementById('site-footer');
const topBarToggle = document.getElementById('topbar-toggle');
if (topBarToggle) {
  topBarToggle.addEventListener('click', () => {
    const collapsed = topBar.classList.toggle('collapsed');
    if (siteFooter) siteFooter.classList.toggle('collapsed', collapsed);
    topBarToggle.setAttribute('aria-expanded', String(!collapsed));
    topBarToggle.setAttribute('aria-label', collapsed ? '展开工具栏' : '收起工具栏');

    // 动画期间不逐帧同步尺寸（避免每帧全量样式重算导致长列表卡顿），
    // 页脚占位高度直接切到目标值，动画结束后再统一校准一次
    collapseAnimating = true;
    clearTimeout(collapseSyncTimer);
    document.documentElement.style.setProperty('--site-footer-h', (collapsed ? 0 : lastFooterH) + 'px');
    collapseSyncTimer = setTimeout(() => {
      collapseAnimating = false;
      syncPanelStickyOffset();
      syncFooterHeight();
      updateListScrollbar();
    }, 320);
  });
}

// 加载失败提示的「重试」按钮
const loadRetryBtn = document.getElementById('load-retry');
if (loadRetryBtn) {
  loadRetryBtn.addEventListener('click', () => {
    hideLoadError();
    refreshData();
  });
}

refreshData();
startRefreshTimer();
