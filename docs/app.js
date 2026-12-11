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
const PAGE_SIZE = 50; // 每批渲染条目数

let allEntries = [];          // 全部条目数据
let countMap = new Map();     // itemKey -> 下载次数
let localSubmissions = loadLocalSubmissions();
const selectedSet = new Set(); // 已选译名 key
let filteredEntries = [];     // 过滤+排序后的结果
let visibleCount = 0;         // 已渲染条数（末尾索引，不含）
let renderedStart = 0;        // 已渲染起始索引，前面的条目用顶部占位条代替
let spacerHeight = 0;         // 顶部占位条高度（像素），代表 [0, renderedStart) 的高度
let refreshTimer = null;
let currentQuery = '';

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
  allEntries = buildEntries(enUs, zhCn, communityData);
  applyFilters();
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
  li.innerHTML = `
    <div class="entry-left">
      <div class="key">${highlight(e.id)}</div>
      <div class="source">${highlight(e.source)}</div>
      <div class="official">${highlight(e.official)}</div>
    </div>
    <div class="entry-right">
      <div class="choices">${community.map(c => communityItemHtml(e.id, c)).join('')}</div>
      <div class="submit-row">
        <input type="text" class="new-translation" maxlength="2048" placeholder="输入新译名">
        <button type="button" class="submit-own">确定</button>
      </div>
    </div>`;
  return li;
}

function applyFilters() {
  // 记录滚动位置，重渲染后恢复，避免输入/选择导致页面跳动
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;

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
  if (filter === 'pending') {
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

  filteredEntries = entries;
  resetRenderedList();
  renderMore();
  updateSelectedCount();
  window.scrollTo(scrollX, scrollY);
}

// 清空已渲染列表并重置窗口状态
function resetRenderedList() {
  document.getElementById('entries-list').innerHTML = '';
  visibleCount = 0;
  renderedStart = 0;
  spacerHeight = 0;
  // 列表重建后旧条目已卸载，终止仍在进行的定位流程，避免用失效节点继续校准
  scrollJumpToken++;
  jumpInProgress = false;
}

function renderMore(size = PAGE_SIZE) {
  const list = document.getElementById('entries-list');
  const next = filteredEntries.slice(visibleCount, visibleCount + size);
  for (const e of next) list.appendChild(buildEntry(e));
  visibleCount += next.length;
}

// 分帧补渲染到目标条目，避免一次性插入大量 DOM 造成移动端长任务卡顿
function renderUntil(idx) {
  return new Promise(resolve => {
    const step = () => {
      if (visibleCount > idx || visibleCount >= filteredEntries.length) { resolve(); return; }
      renderMore(200);
      requestAnimationFrame(step);
    };
    step();
  });
}

function topSpacer() {
  const first = document.getElementById('entries-list').firstElementChild;
  return first && first.classList.contains('entries-spacer') ? first : null;
}

// 定位结束后裁剪上方已渲染条目，用等高占位条代替：
// 滑动区域 DOM 数量保持恒定，折叠动画等高频布局操作不再随条目数变慢
function trimAbove(keepFrom) {
  if (keepFrom <= renderedStart) return;
  const list = document.getElementById('entries-list');
  const spacer = topSpacer();
  const firstNode = spacer ? spacer.nextElementSibling : list.firstElementChild;
  if (!firstNode) return;

  // 找到要删除的最后一个节点及其后继节点，用两者顶部距离精确测量被移除区域高度（含间距）
  const removeCount = Math.min(keepFrom - renderedStart, visibleCount - renderedStart);
  let lastNode = firstNode;
  for (let i = 1; i < removeCount; i++) {
    if (!lastNode.nextElementSibling) break;
    lastNode = lastNode.nextElementSibling;
  }
  const nextNode = lastNode.nextElementSibling;
  if (!nextNode) return; // 没有后续条目，无法测量
  const span = nextNode.getBoundingClientRect().top - firstNode.getBoundingClientRect().top;

  for (let i = 0, node = firstNode; i < removeCount && node && node !== nextNode; i++) {
    const next = node.nextElementSibling;
    node.remove();
    node = next;
  }
  renderedStart += removeCount;

  let sp = spacer;
  if (sp) {
    spacerHeight += span;
  } else {
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    spacerHeight = Math.max(0, span - gap);
    sp = document.createElement('li');
    sp.className = 'entries-spacer';
    list.insertBefore(sp, list.firstElementChild);
  }
  sp.style.height = spacerHeight + 'px';
}

// 向上滚动接近占位条时，分批恢复其上方的真实条目并保持视觉位置不变
let lastRestoreAt = 0;
function maybeRestoreAbove() {
  const spacer = topSpacer();
  if (!spacer || renderedStart === 0) return;
  if (performance.now() - lastRestoreAt < 200) return; // 限流，避免自触发滚动连续恢复
  const section = document.getElementById('entries-section');
  const spacerBottom = spacer.getBoundingClientRect().bottom;
  const viewLimit = NARROW_LAYOUT.matches
    ? section.getBoundingClientRect().top + section.clientHeight + 600
    : window.innerHeight + 600;
  if (spacerBottom > viewLimit) return; // 占位条还远，无需恢复
  lastRestoreAt = performance.now();

  const list = document.getElementById('entries-list');
  const anchor = spacer.nextElementSibling;
  if (!anchor) return;
  const newStart = Math.max(0, renderedStart - 100);
  const frag = document.createDocumentFragment();
  for (let i = newStart; i < renderedStart; i++) frag.appendChild(buildEntry(filteredEntries[i]));

  const before = anchor.getBoundingClientRect().top;
  list.insertBefore(frag, anchor);
  const shift = anchor.getBoundingClientRect().top - before;
  if (NARROW_LAYOUT.matches) section.scrollTop += shift;
  else window.scrollBy(0, shift);

  spacerHeight -= shift;
  renderedStart = newStart;
  if (renderedStart === 0 || spacerHeight <= 1) {
    // 移除占位条会带走一个条目间距，补偿滚动位置避免跳动
    const first = spacer.nextElementSibling;
    const beforeTop = first ? first.getBoundingClientRect().top : 0;
    spacer.remove();
    if (first) {
      const delta = first.getBoundingClientRect().top - beforeTop;
      if (NARROW_LAYOUT.matches) section.scrollTop += delta;
      else window.scrollBy(0, delta);
    }
    spacerHeight = 0;
  } else {
    spacer.style.height = spacerHeight + 'px';
  }
}

// 拖动滚动条远距离滑动时，视口顶部可能直接落入上方占位区（该区域没有真实 DOM），
// 会看到大片空白；此处按占位区内的相对位置立即重建附近的真实条目
function ensureVisibleContent() {
  const spacer = topSpacer();
  if (!spacer || renderedStart === 0 || spacerHeight <= 1) return;
  const section = document.getElementById('entries-section');
  const viewTop = NARROW_LAYOUT.matches
    ? section.getBoundingClientRect().top + 1
    : (document.getElementById('top-bar')?.getBoundingClientRect().bottom || 0) + 1;
  const rect = spacer.getBoundingClientRect();
  if (rect.top >= viewTop || rect.bottom <= viewTop) return; // 视口顶部不在占位区内

  const offset = Math.min(spacerHeight, Math.max(0, viewTop - rect.top));
  const start = Math.max(0, Math.min(renderedStart - 1, Math.floor((offset / spacerHeight) * renderedStart)));
  // 占位条按被保留条目的比例收缩且略小于当前偏移，保证视口落在真实条目上而非占位条内
  const newSpacerHeight = Math.max(0, Math.min(
    Math.round(spacerHeight * (start / renderedStart)),
    Math.round(offset) - 2
  ));

  const list = document.getElementById('entries-list');
  list.innerHTML = '';
  const end = Math.min(filteredEntries.length, start + 150);
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) frag.appendChild(buildEntry(filteredEntries[i]));
  renderedStart = start;
  visibleCount = end;
  spacerHeight = start > 0 ? newSpacerHeight : 0;
  if (spacerHeight > 0) {
    const sp = document.createElement('li');
    sp.className = 'entries-spacer';
    sp.style.height = spacerHeight + 'px';
    list.appendChild(sp);
  }
  list.appendChild(frag);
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
// 定位流程进行中：暂停向上恢复占位条，避免其插入条目后的滚动补偿与定位抢滚动位置
let jumpInProgress = false;

// 滚动到指定条目：恒定速度滑动 100ms → 未到达则立即跳转 → 缓滑动微调并复核。
// 懒渲染条目（content-visibility）由估算高度变为真实高度会引起偏移，需要多轮校准
function scrollToEntry(target, flash = true) {
  const token = ++scrollJumpToken;
  jumpInProgress = true;
  const section = document.getElementById('entries-section');
  const narrow = NARROW_LAYOUT.matches;
  const alive = () => token === scrollJumpToken;

  // 返回「目标当前位置」与「居中期望位置」的差值：正值表示还需向下滚动
  const measure = () => {
    const rect = target.getBoundingClientRect();
    if (narrow) {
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

  const move = (delta, smooth) => {
    if (narrow) {
      if (smooth) section.scrollTo({ top: section.scrollTop + delta, behavior: 'smooth' });
      else section.scrollTop += delta;
    } else if (smooth) {
      window.scrollTo({ top: window.scrollY + delta, behavior: 'smooth' });
    } else {
      window.scrollBy(0, delta);
    }
  };

  // 1）以恒定速度滑向估算位置，最多 300ms；计时结束仍未到达则立即跳转
  const slowScroll = (done) => {
    const from = narrow ? section.scrollTop : window.scrollY;
    const distance = measure();
    const total = Math.abs(distance);
    if (total < 2) { done(); return; }
    const speed = 4000; // 恒定速度：像素/秒
    const sign = distance < 0 ? -1 : 1;
    const startTime = performance.now();
    const jumpToEnd = () => {
      if (narrow) section.scrollTop = from + distance;
      else window.scrollTo({ top: from + distance });
    };
    const step = (now) => {
      if (!alive()) return;
      const elapsed = now - startTime;
      const traveled = Math.min(total, (speed * elapsed) / 1000);
      if (narrow) section.scrollTop = from + sign * traveled;
      else window.scrollTo({ top: from + sign * traveled });
      if (traveled >= total) { done(); return; } // 已到达
      if (elapsed >= 300) { // 超时未到达：立即跳转，再进入微调
        jumpToEnd();
        done();
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // 定位流程结束：裁剪上方已渲染条目为占位条，让滑动区域 DOM 数量保持恒定
  const finish = () => {
    if (!alive()) return;
    jumpInProgress = false;
    const idx = filteredEntries.findIndex(en => en.id === target.dataset.entryId);
    if (idx > renderedStart + 100) trimAbove(idx - 80);
  };

  // 2）渲染稳定后缓滑动微调，最多两轮
  // 3）微调结束后连续多帧瞬时校正余差：懒渲染条目落位后真实高度与估算值不同，
  //    仅靠缓滑动会停在偏差处，需逐帧把余差直接补齐，保证最终落在目标位置
  const settle = (frames) => {
    if (!alive()) return;
    const delta = measure();
    if (Math.abs(delta) <= 1 || frames >= 10) { finish(); return; }
    move(delta, false);
    requestAnimationFrame(() => settle(frames + 1));
  };

  const nudge = (round) => {
    if (!alive()) return;
    const delta = measure();
    if (Math.abs(delta) <= 1 || round >= 2) { settle(0); return; }
    move(delta, true);
    setTimeout(() => nudge(round + 1), 450);
  };

  slowScroll(() => setTimeout(() => nudge(0), 150));

  if (flash) {
    target.classList.add('flash');
    setTimeout(() => target.classList.remove('flash'), 1200);
  }
}

document.addEventListener('click', (e) => {
  // 点击「已选改动」项：切换到条目列表并定位
  const changeItem = e.target.closest('.change-item');
  if (changeItem) {
    // 提交确认弹窗中的列表仅作展示，不参与定位跳转，也不闪红
    if (changeItem.closest('#submit-modal')) return;
    const entryId = changeItem.dataset.entryId;
    const jump = () => {
      const el = document.querySelector(`.entry[data-entry-id="${entryId}"]`);
      if (!el) return;
      showEntriesPanel(); // 确认能定位后再切换窄屏左右面板
      scrollToEntry(el);
    };
    const target = document.querySelector(`.entry[data-entry-id="${entryId}"]`);
    if (target) {
      jump();
    } else {
      // 目标条目可能因分页尚未渲染：分帧补渲染，避免阻塞主线程
      const idx = filteredEntries.findIndex(en => en.id === entryId);
      if (idx >= 0) {
        // 目标在已裁剪的占位区内，无法增量补渲染，需从列表头部重建
        if (idx < renderedStart) resetRenderedList();
        renderUntil(idx).then(jump);
      } else {
        // 条目被搜索/筛选排除在滚动区外，无法定位：闪红提示
        changeItem.classList.remove('flash-error');
        void changeItem.offsetWidth; // 强制重排以重启动画
        changeItem.classList.add('flash-error');
        setTimeout(() => changeItem.classList.remove('flash-error'), 1200);
      }
    }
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
    const newInput = document.querySelector(`.entry[data-entry-id="${entryId}"] .new-translation`);
    if (newInput) newInput.focus({ preventScroll: true });
  }
});

// 跟随滚动自动加载（滚动接近底部时加载下一批）
let scrollTicking = false;
const NARROW_LAYOUT = window.matchMedia('(max-width: 640px)');

function nearListBottom() {
  if (NARROW_LAYOUT.matches) {
    // 窄屏：列表区是独立滚动容器
    const section = document.getElementById('entries-section');
    return section.scrollTop + section.clientHeight >= section.scrollHeight - 800;
  }
  return window.innerHeight + window.scrollY >= document.body.scrollHeight - 800;
}

function handleListScroll() {
  if (scrollTicking) return;
  scrollTicking = true;
  requestAnimationFrame(() => {
    scrollTicking = false;
    if (!jumpInProgress) {
      ensureVisibleContent();
      maybeRestoreAbove();
    }
    updateViewAnchor();
    if (visibleCount < filteredEntries.length && nearListBottom()) renderMore();
  });
}

// 记录当前视野顶部条目：宽窄屏切换时以它为锚点重建列表，保证切换前后位置一致
let lastAnchorId = null;

function updateViewAnchor() {
  const children = document.getElementById('entries-list').children;
  if (!children.length) return;
  const viewTop = NARROW_LAYOUT.matches
    ? document.getElementById('entries-section').getBoundingClientRect().top
    : (document.getElementById('top-bar')?.getBoundingClientRect().bottom || 0);
  // 二分查找第一个底边越过视野顶部的条目（首个节点可能是上方占位条）
  let lo = 0;
  let hi = children.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const node = children[mid];
    if (node.classList.contains('entries-spacer')) { lo = mid + 1; continue; }
    if (node.getBoundingClientRect().bottom > viewTop) { found = mid; hi = mid - 1; }
    else { lo = mid + 1; }
  }
  if (found < 0) return;
  const id = children[found].dataset.entryId;
  if (id) lastAnchorId = id;
}

// 宽窄屏切换：滚动容器、条目宽度（进而高度）和上方占位条高度都按旧布局算的，
// 直接沿用旧状态会位置错乱，需要按锚点条目重建列表并重新定位
let layoutModeTimer = 0;
NARROW_LAYOUT.addEventListener('change', () => {
  clearTimeout(layoutModeTimer);
  layoutModeTimer = setTimeout(restoreAfterLayoutModeChange, 0);
});

function restoreAfterLayoutModeChange() {
  scrollJumpToken++; // 终止仍在进行的定位流程
  jumpInProgress = false;
  const anchorId = lastAnchorId;
  resetRenderedList();
  const mainEl = document.querySelector('main');
  if (mainEl) mainEl.scrollLeft = 0; // 回到条目列表面板，避免残留横向偏移
  document.getElementById('entries-section').scrollTop = 0;
  window.scrollTo(0, 0);
  renderMore();
  const idx = anchorId ? filteredEntries.findIndex(en => en.id === anchorId) : -1;
  if (idx <= 0) return; // 锚点在首屏内，重建后已在视野中
  renderUntil(idx).then(() => {
    const el = document.querySelector(`.entry[data-entry-id="${anchorId}"]`);
    if (!el) return;
    showEntriesPanel();
    scrollToEntry(el, false);
  });
}

window.addEventListener('scroll', handleListScroll, { passive: true });
document.getElementById('entries-section').addEventListener('scroll', handleListScroll, { passive: true });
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
