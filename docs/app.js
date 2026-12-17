// 官方数据（键/英文/中文）由 .github/scripts/update-official-data.mjs 从 Mojang 官方同步到本仓库 data/official/
// 数据源按顺序尝试：GitHub raw 直连失败时回退到 jsDelivr CDN 镜像
const EN_US_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/official/en_us.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/official/en_us.json'
];
const ZH_CN_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/official/zh_cn.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/official/zh_cn.json'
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
const SELECTED_STORAGE_KEY = 'minegloss_selected';

function loadSelectedSet() {
  try {
    const list = JSON.parse(localStorage.getItem(SELECTED_STORAGE_KEY) || '[]');
    if (!Array.isArray(list)) return;
    for (const k of list) if (typeof k === 'string') selectedSet.add(k);
  } catch {}
}

function saveSelectedSet() {
  try {
    localStorage.setItem(SELECTED_STORAGE_KEY, JSON.stringify(Array.from(selectedSet)));
  } catch {}
}

// 清理已不存在条目 / 译名的选项，避免刷新后计数与实际不符
function pruneSelectedSet() {
  let changed = false;
  for (const k of Array.from(selectedSet)) {
    const idx = k.indexOf('\0');
    if (idx < 0) { selectedSet.delete(k); changed = true; continue; }
    const entry = findEntry(k.slice(0, idx));
    const translation = k.slice(idx + 1);
    if (!entry || !(entry.community || []).some(c => c.translation === translation)) {
      selectedSet.delete(k);
      changed = true;
    }
  }
  if (changed) saveSelectedSet();
}

loadSelectedSet();
let filteredEntries = [];     // 过滤+排序后的结果
let refreshTimer = null;
let currentQuery = '';
// 搜索范围：键 / 英文原文 / 官方译名 / 社区译名，至少保留一个
let searchScopes = new Set(['key', 'source', 'official', 'community']);
// 搜索选项：前三项可自由组合，正则表达式启用时前三项全部禁用并忽略
const searchOptions = { caseSensitive: false, wholeWord: false, fuzzy: false, regex: false };
let currentSearchRegex = null; // 当前查询编译出的匹配正则
let currentSearchInvalid = false; // 正则表达式非法时为 true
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

// ---------- 英文断词：为两端对齐时过大的单词间距提供拆分机会 ----------
// 浏览器 hyphens:auto 不会拆分首字母大写的英文单词，这里按 en-US 断词规则插入软连字符（U+00AD），
// 由浏览器在行尾按需断行并显示连字符；软连字符外包一层 span 便于样式控制（半透明显示系统添加的连字符）；
// 该字符不可见且复制时会被移除，不影响复制内容
const SOFT_HYPHEN = '\u00AD';
const HYPHEN_BREAK = `<span class="hyph">${SOFT_HYPHEN}</span>`;
const hyphenator = window.Hypher && window.HyphenationEnUs
  ? new window.Hypher(window.HyphenationEnUs)
  : null;
const hyphenWordCache = new Map();

function hyphenateWord(word) {
  let cached = hyphenWordCache.get(word);
  if (cached !== undefined) return cached;
  let result = word;
  if (hyphenator && word.length >= 5) {
    const parts = hyphenator.hyphenate(word);
    if (parts.length > 1) result = parts.join(HYPHEN_BREAK);
  }
  hyphenWordCache.set(word, result);
  return result;
}

// 仅处理 HTML 中的文本片段：跳过标签、实体和已含软连字符的文本，避免破坏高亮标记
function hyphenateHtml(html) {
  if (!hyphenator || !html) return html;
  return html.split(/(<[^>]*>)/g).map(part => {
    if (!part || part[0] === '<' || part.includes(SOFT_HYPHEN)) return part;
    return part.split(/(&[#A-Za-z0-9]+;)/g).map(seg => (
      seg && seg[0] !== '&' ? seg.replace(/[A-Za-z]{5,}/g, hyphenateWord) : seg
    )).join('');
  }).join('');
}

document.addEventListener('copy', e => {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !e.clipboardData) return;
  const text = selection.toString();
  if (!text.includes(SOFT_HYPHEN)) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', text.replace(/\u00AD/g, ''));
});

// ---------- 折角尺寸分组：a/b/c 固定值 + 滑动区元素按宽度自适应 ----------
const PX_BOX_FOLD_A = '2.5px'; // 卡片、已选改动外框、各类弹窗等大容器
const PX_BOX_FOLD_B = '1.5px';   // 窄屏折叠按钮、右下角悬浮按钮
const PX_BOX_FOLD_C = '2px'; // 其余按钮、输入框、选择框
const PX_BOX_WIDTH_RATIO = 0.01; // 滑动区元素：每格约为宽度的 1%
const PX_BOX_WIDTH_MIN = 1.25;   // 滑动区元素最小 1.25px
const PX_BOX_WIDTH_MAX = 2.5;    // 滑动区元素最大 2.5px（与 a 对齐）
const PX_BOX_GROUP_A = '.entry, #changes-panel, .changes-inner, .modal, .auto-panel, .toast, .load-error';
const PX_BOX_GROUP_B = '#topbar-toggle, .auto-fab, .mc-tip, .del-btn, .auto-panel-close';
const PX_BOX_GROUP_C = 'button, .input-box, .search-box, .cs-trigger, .cs-menu, .ms-menu, .so-menu, .sh';

function pxBoxCellValue(el) {
  if (el.matches(PX_BOX_GROUP_B)) return PX_BOX_FOLD_B;
  if (el.matches(PX_BOX_GROUP_A)) return PX_BOX_FOLD_A;
  if (el.matches(PX_BOX_GROUP_C)) return PX_BOX_FOLD_C;
  // 滑动区其余元素（社区译名 chip、标签、已选改动条目）：按宽度决定
  const w = el.getBoundingClientRect().width;
  const cell = Math.max(PX_BOX_WIDTH_MIN, Math.min(PX_BOX_WIDTH_MAX, w * PX_BOX_WIDTH_RATIO));
  return (Math.round(cell * 100) / 100) + 'px';
}
function applyPxBoxCell(el) {
  const value = pxBoxCellValue(el);
  if (el.style.getPropertyValue('--px-cs') !== value) el.style.setProperty('--px-cs', value);
}

const trackedPxBoxes = new Set();
const pxBoxResizeObserver = new ResizeObserver(entries => {
  for (const entry of entries) applyPxBoxCell(entry.target);
});
function trackPxBox(el) {
  if (!el.classList || !el.classList.contains('px-box') || trackedPxBoxes.has(el)) return;
  trackedPxBoxes.add(el);
  applyPxBoxCell(el);
  pxBoxResizeObserver.observe(el);
}
function untrackPxBox(el) {
  if (!trackedPxBoxes.has(el)) return;
  trackedPxBoxes.delete(el);
  pxBoxResizeObserver.unobserve(el);
}
function trackPxBoxTree(node) {
  if (node.nodeType !== 1) return;
  trackPxBox(node);
  node.querySelectorAll('.px-box').forEach(trackPxBox);
}
function untrackPxBoxTree(node) {
  if (node.nodeType !== 1) return;
  untrackPxBox(node);
  node.querySelectorAll('.px-box').forEach(untrackPxBox);
}
document.querySelectorAll('.px-box').forEach(trackPxBox);
// 动态创建 / 虚拟列表卸载的折角元素自动纳入或移出监听
new MutationObserver(mutations => {
  for (const m of mutations) {
    for (const node of m.removedNodes) untrackPxBoxTree(node);
    for (const node of m.addedNodes) trackPxBoxTree(node);
  }
}).observe(document.body, { childList: true, subtree: true });

// ---------- 右上角消息提示：替代原生 alert，像素风浮层，3 秒后自动退场 ----------
const TOAST_ICONS = { success: './images/accept.png', error: './images/fail.png', info: './images/log.png' };
// 首屏即预加载提示图标，避免消息浮层出现 / 退场时图片才加载导致闪烁或缺失
for (const src of Object.values(TOAST_ICONS)) {
  const img = new Image();
  img.src = src;
}
const TOAST_TITLES = { success: '成功', error: '失败', info: '提示' };
const TOAST_DURATION = 3000; // 自动退场时间（毫秒）
const TOAST_EXIT_FALLBACK = 420; // 退场动画未触发 transitionend 时的兜底移除时长
let toastNode = null;    // 当前展示中的浮层
let toastTimer = null;
let toastExiting = false; // 浮层正在退场（尚未移除）
let toastPending = null;  // 退场结束后需要立刻补弹的最新提示

function showToast(message, type = 'info', options = {}) {
  const next = {
    message: String(message),
    type: TOAST_ICONS[type] ? type : 'info',
    sticky: !!options.sticky // 常驻提示：不自动消失，直到被新的提示替换
  };
  // 同一时间最多一个浮层：已有浮层时先让它退场，退场结束后再弹出新提示
  if (toastNode || toastExiting) {
    toastPending = next;
    if (toastNode) hideToast();
    return;
  }
  const layer = document.getElementById('toast-layer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'toast px-box';
  el.setAttribute('role', 'status');
  el.innerHTML = `<img class="toast-icon" src="${TOAST_ICONS[next.type]}" alt="" aria-hidden="true">`
    + '<div class="toast-body">'
    + `<p class="toast-title">${TOAST_TITLES[next.type]}</p>`
    + `<p class="toast-text">${escapeHtml(next.message)}</p>`
    + '</div>';
  layer.appendChild(el);
  toastNode = el;
  void el.offsetWidth; // 强制回流，让初始位置先生效，再切换到进场位置播放动画
  el.classList.add('toast-in');
  if (!next.sticky) toastTimer = setTimeout(hideToast, TOAST_DURATION);
}

function hideToast() {
  if (!toastNode) return;
  const el = toastNode;
  toastNode = null;
  toastExiting = true;
  clearTimeout(toastTimer);
  toastTimer = null;
  el.classList.remove('toast-in');
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    toastExiting = false;
    el.remove();
    if (toastPending) {
      const next = toastPending;
      toastPending = null;
      showToast(next.message, next.type, { sticky: next.sticky });
    }
  };
  el.addEventListener('transitionend', finish, { once: true });
  setTimeout(finish, TOAST_EXIT_FALLBACK);
}

// ---------- 按钮提示气泡：替代原生 title，MC 物品提示风格 ----------
// 文字来源优先 data-tip，其次 aria-label；初始化时把 title 转成 data-tip，关闭浏览器原生提示
const TIP_SELECTOR = '[data-tip], button[aria-label], a[aria-label]';
const TIP_OFFSET_X = 6; // 气泡相对光标的水平偏移
const TIP_OFFSET_Y = 8; // 气泡相对光标的垂直偏移
const TIP_EDGE = 8;      // 气泡与视口边缘的最小距离
let tipEl = null;
let tipTarget = null;
let tipW = 0; // 气泡尺寸在显示时缓存，跟随鼠标时不再重复测量
let tipH = 0;
let tipX = 0; // 气泡当前锚点坐标（气泡坐标系原点，触摸时为手指上方）
let tipY = 0;
let lastMouseX = null; // 最近一次鼠标位置，用于切回页面时重新判断悬停提示
let lastMouseY = null;

function initTooltips() {
  document.querySelectorAll('[title]').forEach(el => {
    if (!el.dataset.tip) el.dataset.tip = el.getAttribute('title');
    el.removeAttribute('title');
  });
}

function tipText(el) {
  return (el.dataset.tip || el.getAttribute('aria-label') || '').trim();
}

// x/y 为当前光标坐标；键盘聚焦没有光标，用元素中心代替
function showTip(target, x, y) {
  const text = tipText(target);
  if (!text) return;
  clearTimeout(tipTouchTimer);
  tipTouchTimer = 0;
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.className = 'mc-tip px-box';
    document.body.appendChild(tipEl);
  }
  tipTarget = target;
  tipEl.textContent = text;
  tipEl.classList.remove('is-fading');
  tipEl.classList.add('is-open');
  tipW = tipEl.offsetWidth;
  tipH = tipEl.offsetHeight;
  if (typeof x === 'number' && typeof y === 'number') {
    tipX = x;
    tipY = y;
  } else {
    const rect = target.getBoundingClientRect();
    tipX = rect.left + rect.width / 2;
    tipY = rect.top + rect.height / 2;
  }
  placeTip(tipX, tipY);
}

// 跟随光标：默认落在光标右下方，右侧或下方空间不足时翻到另一侧，并始终夹在视口内
function placeTip(x, y) {
  if (!tipEl) return;
  const maxLeft = window.innerWidth - tipW - TIP_EDGE;
  const maxTop = window.innerHeight - tipH - TIP_EDGE;
  let left = x + TIP_OFFSET_X;
  if (left > maxLeft) left = x - tipW - TIP_OFFSET_X;
  let top = y + TIP_OFFSET_Y;
  if (top > maxTop) top = y - tipH - TIP_OFFSET_Y;
  tipEl.style.left = Math.round(Math.max(TIP_EDGE, Math.min(left, maxLeft))) + 'px';
  tipEl.style.top = Math.round(Math.max(TIP_EDGE, Math.min(top, maxTop))) + 'px';
}

function hideTip() {
  clearTimeout(tipTouchTimer);
  tipTouchTimer = 0;
  tipTarget = null;
  if (tipEl) tipEl.classList.remove('is-open', 'is-fading');
}

// 右下角等按钮切换后会更新 data-tip / aria-label，气泡仍显示时同步刷新文字与位置
function refreshTip() {
  if (!tipTarget || !tipEl || !tipEl.classList.contains('is-open')) return;
  if (!tipTarget.isConnected) { hideTip(); return; }
  const text = tipText(tipTarget);
  if (!text) { hideTip(); return; }
  if (tipEl.textContent === text) return;
  tipEl.textContent = text;
  tipW = tipEl.offsetWidth;
  tipH = tipEl.offsetHeight;
  placeTip(tipX, tipY);
}

// 读取实际处于悬停链上的提示目标，避免标签页切回后沿用已失效的旧鼠标坐标
function hoveredTipTarget() {
  const hovered = document.querySelectorAll(':hover');
  for (let i = hovered.length - 1; i >= 0; i--) {
    const el = hovered[i];
    if (el.matches && el.matches(TIP_SELECTOR)) return el;
  }
  return null;
}

// 切回页面时鼠标位置可能对应的元素已变化，按当前实际悬停元素重新判断应显示的提示内容
function syncTipWithPointer() {
  if (!window.matchMedia('(hover: hover)').matches) return;
  if (touchTipGuard()) return;
  const el = hoveredTipTarget();
  if (el && tipText(el)) {
    const x = lastMouseX == null ? undefined : lastMouseX;
    const y = lastMouseY == null ? undefined : lastMouseY;
    if (el === tipTarget && tipEl && tipEl.classList.contains('is-open')) refreshTip();
    else showTip(el, x, y);
  } else {
    hideTip();
  }
}
let tipSyncFrame = 0;
function scheduleTipSync() {
  if (tipSyncFrame) return;
  tipSyncFrame = requestAnimationFrame(() => {
    tipSyncFrame = 0;
    syncTipWithPointer();
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hideTip(); return; }
  scheduleTipSync();
});
window.addEventListener('focus', scheduleTipSync);
window.addEventListener('pageshow', scheduleTipSync);

// 触摸屏点按也显示提示：气泡放在手指上方，并随时间渐隐消失；
// 触摸后浏览器会补发鼠标事件与 click，用 guard 避免刚显示就被立刻收起
const TIP_TOUCH_OFFSET_Y = 44;
const TIP_TOUCH_FADE = 1000;
const TIP_TOUCH_GUARD = 700;
let tipTouchTimer = 0;
let tipTouchGuardUntil = 0;
let lastTipPointerType = 'mouse';

function touchTipGuard() {
  return performance.now() < tipTouchGuardUntil;
}

function showTouchTip(target, x, y) {
  if (!tipText(target)) return;
  tipTouchGuardUntil = performance.now() + TIP_TOUCH_GUARD;
  showTip(target, x, y - TIP_TOUCH_OFFSET_Y);
  clearTimeout(tipTouchTimer);
  // 重新触发渐隐动画，保证连续触摸时每次都从完全不透明开始
  tipEl.classList.remove('is-fading');
  void tipEl.offsetWidth;
  tipEl.classList.add('is-fading');
  tipTouchTimer = setTimeout(hideTip, TIP_TOUCH_FADE);
}

initTooltips();
document.addEventListener('pointerdown', e => {
  lastTipPointerType = e.pointerType || 'mouse';
  if (e.pointerType === 'mouse') return;
  const el = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
  if (el && tipText(el)) {
    showTouchTip(el, e.clientX, e.clientY);
  } else if (tipTarget) {
    hideTip();
  }
}, { passive: true });
// 目标随滚动/窗口变化会移位，直接收起，避免气泡与元素错位；
// 固定在视口上的控件不随滚动移位，保留提示，由点击后的 refreshTip 更新文字
window.addEventListener('scroll', () => {
  if (tipTarget && tipTarget.closest && tipTarget.closest('#top-bar, .auto-fabs, #back-top-btn')) return;
  hideTip();
}, true);
window.addEventListener('resize', hideTip);
document.addEventListener('click', () => {
  if (touchTipGuard()) return;
  // 鼠标点击后保留悬停提示，由下方 refreshTip 刷新内容；触摸/触控笔点击再收起
  if (lastTipPointerType === 'mouse') return;
  hideTip();
}, true);
document.addEventListener('click', () => {
  if (!tipTarget) return;
  refreshTip();
  setTimeout(refreshTip, 0);
});
document.addEventListener('pointermove', e => {
  if (e.pointerType && e.pointerType !== 'mouse') return;
  lastMouseX = e.clientX;
  lastMouseY = e.clientY;
}, { passive: true });
if (window.matchMedia('(hover: hover)').matches) {
  document.addEventListener('mouseover', e => {
    if (touchTipGuard()) return;
    const el = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (el && el !== tipTarget) showTip(el, e.clientX, e.clientY);
  });
  document.addEventListener('mousemove', e => {
    if (!tipTarget || touchTipGuard()) return;
    // 光标已不在当前提示目标上（例如从其他标签页切回后实际鼠标在别处），按当前位置重新判断并收起或切换
    const el = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (el !== tipTarget) {
      if (el && tipText(el)) showTip(el, e.clientX, e.clientY);
      else hideTip();
      return;
    }
    placeTip(e.clientX, e.clientY);
  });
  document.addEventListener('mouseout', e => {
    if (touchTipGuard() || !tipTarget) return;
    const el = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (!el) return;
    // 光标只是移到目标元素的子节点上，不隐藏气泡
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hideTip();
  });
  document.addEventListener('focusin', e => {
    if (touchTipGuard()) return;
    const el = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (el) showTip(el);
  });
  document.addEventListener('focusout', hideTip);
}

// 按搜索选项把查询编译为正则；正则表达式非法时返回 invalid 标记
function buildSearchRegex(query) {
  // 正则模式忽略前三个被禁用的选项
  const flags = searchOptions.caseSensitive && !searchOptions.regex ? '' : 'i';
  let source;
  if (searchOptions.regex) {
    source = query;
  } else {
    const esc = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    source = searchOptions.wholeWord
      ? `(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`
      : esc;
  }
  try {
    return { regex: new RegExp(source, flags), invalid: false };
  } catch {
    return { regex: null, invalid: true };
  }
}

// 模糊匹配允许的编辑距离：短查询最多容错 1 处，较长查询最多 2 处
function fuzzyThreshold(len, wholeWord) {
  if (len <= 1) return 0;
  // 两字查询做全词比对时允许 1 处错别字；子串比对范围太宽，不做容错
  if (len === 2) return wholeWord ? 1 : 0;
  if (len <= 5) return 1;
  return 2;
}

// 完整字符串的 Damerau-Levenshtein 距离（相邻字符换位记 1 次），超过阈值提前返回
function damerauWithin(a, b, k) {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > k) return false;
  let prev2 = null;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i >= 2 && j >= 2 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
    }
    if (cur[m] <= k) return true;
    prev2 = prev;
    prev = cur;
  }
  return false;
}

// 计算 Damerau-Levenshtein 距离，仅用于高亮时定位近似匹配片段
function damerauDistance(a, b, limit) {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > limit) return limit + 1;
  if (!n) return m <= limit ? m : limit + 1;
  if (!m) return n <= limit ? n : limit + 1;
  let prev2 = null;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i >= 2 && j >= 2 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[m];
}

// 文本任意子串与查询的近似匹配（允许错别字）
function approxSubstring(text, q, k) {
  const m = q.length;
  if (text.length < m - k) return false;
  let prev2 = null;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= text.length; i++) {
    const cur = new Array(m + 1);
    cur[0] = 0;
    const tc = text[i - 1];
    for (let j = 1; j <= m; j++) {
      const cost = tc === q[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i >= 2 && j >= 2 && tc === q[j - 2] && text[i - 2] === q[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
    }
    if (cur[m] <= k) return true;
    prev2 = prev;
    prev = cur;
  }
  return false;
}

const CJK_TOKEN_RE = /^[\u3400-\u9fff\uf900-\ufaff]+$/;

function tokenizeSearch(str) {
  const list = [];
  const re = /[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9_]+/g;
  let m;
  while ((m = re.exec(str))) list.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  return list;
}

// 单个词元的模糊比对：英文等词按整词编辑距离，较长中文词允许词内近似子串
function tokenFuzzyMatch(textTok, qTok) {
  const k = fuzzyThreshold(qTok.length, true);
  if (!k) return textTok === qTok;
  if (qTok.length >= 3 && CJK_TOKEN_RE.test(qTok)) return approxSubstring(textTok, qTok, k);
  return damerauWithin(textTok, qTok, k);
}

// 整词近似匹配：查询按词切分后，与文本中连续的同数量词元逐一近似比对
function fuzzyWholeWordSpans(t, q) {
  const spans = [];
  const qTokens = tokenizeSearch(q);
  if (!qTokens.length) return spans;
  const textTokens = tokenizeSearch(t);
  const p = qTokens.length;
  for (let s = 0; s + p <= textTokens.length; s++) {
    let ok = true;
    for (let j = 0; j < p; j++) {
      if (!tokenFuzzyMatch(textTokens[s + j].text, qTokens[j].text)) { ok = false; break; }
    }
    if (ok) {
      for (let j = 0; j < p; j++) spans.push([textTokens[s + j].start, textTokens[s + j].end]);
      s += p - 1;
    }
  }
  return spans;
}

// 模糊匹配：容错查询中的错别字，可叠加大小写与全词开关
function fuzzyMatches(text, query) {
  const raw = text || '';
  const t = searchOptions.caseSensitive ? raw : raw.toLowerCase();
  const q = searchOptions.caseSensitive ? query : query.toLowerCase();
  if (!t) return false;
  if (searchOptions.wholeWord) {
    // 已经精确命中整词则直接通过
    const exact = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${exact}(?![A-Za-z0-9_])`).test(t)) return true;
    return fuzzyWholeWordSpans(t, q).length > 0;
  }
  if (t.includes(q)) return true;
  const k = fuzzyThreshold(q.length, false);
  if (!k) return false;
  return approxSubstring(t, q, k);
}

// 模糊匹配命中的片段位置（允许错别字），与 fuzzyMatches 的规则保持一致
function findFuzzySpans(text, query) {
  const spans = [];
  const t = searchOptions.caseSensitive ? text : text.toLowerCase();
  const q = searchOptions.caseSensitive ? query : query.toLowerCase();
  if (!q) return spans;
  const m = q.length;
  const n = t.length;
  const k = fuzzyThreshold(m, searchOptions.wholeWord);
  if (searchOptions.wholeWord) {
    // 精确命中的整词
    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'g');
    let match;
    while ((match = re.exec(t))) {
      if (!match[0]) { re.lastIndex++; continue; }
      spans.push([match.index, match.index + match[0].length]);
    }
    // 近似命中的词元（支持多词查询逐词近似）
    for (const [s, e] of fuzzyWholeWordSpans(t, q)) spans.push([s, e]);
    return spans;
  }
  if (k === 0) {
    let idx = 0;
    while ((idx = t.indexOf(q, idx)) !== -1) {
      spans.push([idx, idx + m]);
      idx += m;
    }
    return spans;
  }
  const minL = Math.max(1, m - k);
  const maxL = m + k;
  let i = 0;
  while (i <= n - minL) {
    if (t.startsWith(q, i)) {
      spans.push([i, i + m]);
      i += m;
      continue;
    }
    let bestDist = k + 1;
    let bestLen = 0;
    let bestDiff = Infinity;
    const limit = Math.min(maxL, n - i);
    for (let L = minL; L <= limit; L++) {
      const d = damerauDistance(t.slice(i, i + L), q, k);
      if (d > k) continue;
      const diff = Math.abs(L - m);
      if (d < bestDist || (d === bestDist && diff < bestDiff)
        || (d === bestDist && diff === bestDiff && L > bestLen)) {
        bestDist = d;
        bestLen = L;
        bestDiff = diff;
      }
    }
    if (bestLen) {
      spans.push([i, i + bestLen]);
      i += bestLen;
    } else {
      i++;
    }
  }
  return spans;
}

function spansToHighlightedHtml(text, spans) {
  if (!spans.length) return escapeHtml(text);
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '';
  let last = 0;
  for (const [s0, e0] of spans) {
    const s = Math.max(s0, last);
    const e = Math.max(e0, last);
    if (e <= s) continue;
    out += escapeHtml(text.slice(last, s));
    out += `<mark>${escapeHtml(text.slice(s, e))}</mark>`;
    last = e;
  }
  out += escapeHtml(text.slice(last));
  return out;
}

function highlight(text, field) {
  if (!currentQuery) return hyphenateHtml(escapeHtml(text));
  // 不在搜索范围内的字段不做高亮，保持结果与筛选范围一致
  if (field && !searchScopes.has(field)) return hyphenateHtml(escapeHtml(text));
  if (searchOptions.fuzzy && !searchOptions.regex) {
    return hyphenateHtml(spansToHighlightedHtml(text, findFuzzySpans(text, currentQuery)));
  }
  if (currentSearchInvalid || !currentSearchRegex) return hyphenateHtml(escapeHtml(text));
  const re = new RegExp(currentSearchRegex.source, currentSearchRegex.flags + 'g');
  const spans = [];
  let m;
  while ((m = re.exec(text))) {
    // 零长度匹配：避免死循环，也不生成空高亮
    if (!m[0]) { re.lastIndex++; continue; }
    spans.push([m.index, m.index + m[0].length]);
  }
  return hyphenateHtml(spansToHighlightedHtml(text, spans));
}

// 社区译名与官方译名的字符级差异：返回标记数组，true 表示该字符在官方译名中找不到对应
function diffMask(translation, official) {
  const a = Array.from(translation);
  const b = Array.from(official);
  const n = a.length;
  const m = b.length;
  const mask = new Array(n).fill(false);
  if (!n || !m) return mask;
  // 超长文本放弃逐字符比对，避免 O(n*m) 计算拖慢渲染
  if (n * m > 250000) return mask;
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w;
    const nextRow = row + w;
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = a[i] === b[j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { mask[i] = true; i++; }
    else { j++; }
  }
  for (; i < n; i++) mask[i] = true;
  return mask;
}

// 社区译名文本：差异高亮与搜索高亮可叠加，差异部分仅在卡片聚焦时显色（样式控制）
function communityTextHtml(translation, official) {
  const mask = official ? diffMask(translation, official) : null;
  if (!mask || !mask.includes(true)) return highlight(translation, 'community');
  const chars = Array.from(translation);
  let html = '';
  let buf = '';
  let bufDiff = false;
  const flush = () => {
    if (!buf) return;
    const part = highlight(buf, 'community');
    html += bufDiff ? `<span class="diff">${part}</span>` : part;
    buf = '';
  };
  for (let i = 0; i < chars.length; i++) {
    if (mask[i] !== bufDiff) { flush(); bufDiff = mask[i]; }
    buf += chars[i];
  }
  flush();
  return html;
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
  pruneSelectedSet();
  filteredEntries = computeFilteredEntries();
  invalidatePrefix();
  if (anchor) restoreAnchor(anchor);
  else resetToTop();
  updateSelectedCount();
  // 数据刷新会重建条目 DOM，正在等待选择的候选需要重新闪烁
  if (batchSelect && batchSelect.waiting) flashCandidates(batchSelect.entryId, batchSelect.candidates);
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
function communityItemHtml(entryId, c, official) {
  const selected = selectedSet.has(itemKey(entryId, c.translation)) ? ' selected' : '';
  let tagHtml = '';
  const isPendingState = c.state === 'pending' || c.state === 'review';
  if (isPendingState) {
    const pending = c.state === 'pending';
    tagHtml = `<span class="tag px-box ${pending ? 'tag-pending' : 'tag-review'}">${pending ? '待提交' : '待审核'}</span>`;
    if (pending) tagHtml += '<button type="button" class="del-btn px-box" data-tip="删除"><span class="x-mark" aria-hidden="true"></span></button>';
  }
  const dlCountHtml = isPendingState ? '' : `<span class="dl-count">已下载 ${c.downloads || 0} 次</span>`;
  return `<div class="community-item px-box${selected}"`
    + ` data-entry-id="${escapeHtml(entryId)}" data-translation="${escapeHtml(c.translation)}">`
    + `<input type="checkbox" class="check" tabindex="-1" aria-hidden="true"${selected ? ' checked' : ''}>`
    + `<span class="text">${communityTextHtml(c.translation, official || '')}</span>`
    + tagHtml
    + dlCountHtml
    + '</div>';
}

function buildCommunityItem(entryId, c) {
  const entry = findEntry(entryId);
  const wrap = document.createElement('div');
  wrap.innerHTML = communityItemHtml(entryId, c, entry ? entry.official : '');
  return wrap.firstElementChild;
}

function buildEntry(e) {
  const li = document.createElement('li');
  li.className = 'entry px-box';
  li.dataset.entryId = e.id;

  const community = (e.community || []).slice().sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
  const draft = inputDrafts.get(e.id) || '';
  li.innerHTML = `
    <div class="entry-left">
      <div class="key">${highlight(e.id, 'key')}</div>
      <div class="source">${highlight(e.source, 'source')}</div>
      <div class="official">${highlight(e.official, 'official')}</div>
    </div>
    <div class="entry-right">
      <div class="choices">${community.map(c => communityItemHtml(e.id, c, e.official)).join('')}</div>
      <div class="submit-row">
        <span class="input-box px-box"><input type="text" class="new-translation" maxlength="2048" placeholder="输入新译名" enterkeyhint="done" value="${escapeHtml(draft)}"></span>
        <button type="button" class="submit-own px-box">确定</button>
      </div>
    </div>`;
  return li;
}

// 计算过滤+排序后的条目（不触碰 DOM）
function computeFilteredEntries() {
  let entries = allEntries.slice();

  currentQuery = (document.getElementById('search-input').value || '').trim();
  currentSearchRegex = null;
  currentSearchInvalid = false;
  if (currentQuery) {
    const built = buildSearchRegex(currentQuery);
    currentSearchRegex = built.regex;
    currentSearchInvalid = built.invalid;
    if (currentSearchInvalid) {
      entries = [];
    } else {
      const re = currentSearchRegex;
      const hit = searchOptions.fuzzy && !searchOptions.regex
        ? s => fuzzyMatches(s, currentQuery)
        : s => re.test(s || '');
      entries = entries.filter(e =>
        (searchScopes.has('key') && hit(e.id)) ||
        (searchScopes.has('source') && hit(e.source)) ||
        (searchScopes.has('official') && hit(e.official)) ||
        (searchScopes.has('community') && (e.community || []).some(c => hit(c.translation)))
      );
    }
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

function applyFilters(options = {}) {
  const keepScroll = !!(options && options.keepScroll);
  const scrollState = keepScroll ? captureScrollPosition() : null;
  // 列表重新过滤后批量选取的进度下标失效，先终止
  if (batchSelect) stopBatchSelect('筛选条件已变化，批量选取已取消');
  filteredEntries = computeFilteredEntries();
  scrollJumpToken++; // 终止进行中的定位流程
  jumpInProgress = false;
  invalidatePrefix();
  if (keepScroll) restoreScrollPosition(scrollState);
  else resetToTop();
  resetBackTopState();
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

// 过滤条件切换时记录当前滚动位置，避免列表跳回顶部
function captureScrollPosition() {
  const raw = isNarrow()
    ? document.getElementById('entries-section').scrollTop
    : window.scrollY;
  return { pos: viewportPosInList(), raw };
}

function restoreScrollPosition(state) {
  const n = filteredEntries.length;
  if (!state || !n) { resetToTop(); return; }
  if (prefixDirty) rebuildPrefix();
  const idx = indexAtPos(state.pos);
  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  mountWindow(start, Math.min(n, start + WINDOW_SIZE));
  // 恢复原滚动偏移；过滤后内容变短时浏览器会夹紧，再按实际位置修正挂载窗口
  if (isNarrow()) document.getElementById('entries-section').scrollTop = state.raw;
  else window.scrollTo(0, state.raw);
  updateWindow();
  updateListScrollbar();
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
    li.className = 'change-item px-box';
    li.dataset.entryId = entry_id;
    li.innerHTML = `
      <div class="change-source">${hyphenateHtml(escapeHtml(entry.source))}</div>
      <div class="change-arrow">${hyphenateHtml(escapeHtml(entry.official))} → <strong>${hyphenateHtml(escapeHtml(translation))}</strong></div>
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
// 输入重复译名时让已存在的同译名项闪黄，效果与批量选取的候选闪烁一致
function flashDuplicateTranslation(entryId, translation) {
  const item = document.querySelector(`.community-item[data-entry-id="${CSS.escape(entryId)}"][data-translation="${CSS.escape(translation)}"]`);
  if (!item) return null;
  item.classList.remove('flash-duplicate');
  void item.offsetWidth; // 强制重排，重复触发时重新播放闪烁
  item.classList.add('flash-duplicate');
  clearTimeout(item.dataset.flashTimer || 0);
  const timer = setTimeout(() => item.classList.remove('flash-duplicate'), 1800);
  item.dataset.flashTimer = String(timer);
  return item;
}

function insertPendingIntoDom(entryId, translation) {
  const entryLi = document.querySelector(`.entry[data-entry-id="${entryId}"]`);
  if (!entryLi) return null;
  const choices = entryLi.querySelector('.choices');
  const item = buildCommunityItem(entryId, { translation, downloads: 0, state: 'pending' });
  choices.appendChild(item);
  return item;
}

function removePending(entryId, translation) {
  const entry = findEntry(entryId);
  if (!entry) return;
  entry.community = (entry.community || []).filter(c => !(c.translation === translation && c.state === 'pending'));
  selectedSet.delete(itemKey(entryId, translation));
  saveSelectedSet();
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
      // 批量选取正停在该条目等待选择时，点选「已是当前选择」的候选视为确认，不能取消
      if (batchSelectWaitingFor(entryId)) {
        resumeBatchSelectAfterPick(entryId);
        return;
      }
      selectedSet.delete(key);
      saveSelectedSet();
      item.classList.remove('selected');
      const box = item.querySelector('.check');
      if (box) box.checked = false;
    } else {
      markCommunitySelected(entryId, item);
    }
    updateSelectedCount();
    resumeBatchSelectAfterPick(entryId); // 批量选取正在等待该条目时，点选后自动继续
    return;
  }

  // 确定按钮：校验重名后加入，并选中新建的译名
  const submitBtn = e.target.closest('.submit-own');
  if (submitBtn) {
    submitNewTranslation(submitBtn.closest('.entry'), true);
  }
});

// 将同一原文下的社区译名设为单选，并选中指定项（不负责计数与批量选取恢复）
function markCommunitySelected(entryId, item) {
  const entryLi = item.closest('.entry');
  entryLi.querySelectorAll('.community-item').forEach(it => {
    it.classList.remove('selected');
    const box = it.querySelector('.check');
    if (box) box.checked = false;
  });
  for (const k of Array.from(selectedSet)) {
    if (k.startsWith(entryId + '\0')) selectedSet.delete(k);
  }
  selectedSet.add(itemKey(entryId, item.dataset.translation));
  saveSelectedSet();
  item.classList.add('selected');
  const box = item.querySelector('.check');
  if (box) box.checked = true;
}

function submitNewTranslation(entryLi, selectNew = false) {
  if (!entryLi) return;
  const entryId = entryLi.dataset.entryId;
  const input = entryLi.querySelector('.new-translation');
  const val = input.value.trim();
  if (!val) return;

  const entry = findEntry(entryId);
  if (entry.official === val) {
    showToast('译名与官方译名相同，无需修改', 'error');
    return;
  }
  const duplicate = (entry.community || []).find(c => c.translation === val);
  if (duplicate) {
    const item = flashDuplicateTranslation(entryId, val);
    if (selectNew && item) {
      markCommunitySelected(entryId, item);
      updateSelectedCount();
      resumeBatchSelectAfterPick(entryId);
      inputDrafts.delete(entryId);
      input.value = '';
      input.focus({ preventScroll: true });
    }
    return;
  }

  addPendingTranslation(entryId, val);
  const item = insertPendingIntoDom(entryId, val);
  if (selectNew && item) {
    markCommunitySelected(entryId, item);
    updateSelectedCount();
    resumeBatchSelectAfterPick(entryId);
  }
  inputDrafts.delete(entryId);
  input.value = ''; // 提交后清空输入框，方便继续输入下一个译名
  input.focus({ preventScroll: true });
}

// 触屏点击「确定」：在 pointerdown 阶段直接提交并阻止默认失焦，
// 避免第一下只收起软键盘而没有创建译名，同时保持输入框聚焦方便连续输入
let suppressTouchSubmitClick = false;
document.addEventListener('pointerdown', (e) => {
  suppressTouchSubmitClick = false; // 新的一次触摸开始，取消上一次点击抑制
  if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
  const submitBtn = e.target.closest?.('.submit-own');
  if (!submitBtn) return;
  e.preventDefault();
  // 新建译名会插入到按钮上方导致按钮位移，浏览器随后补发的 click 可能落到新译名项上；
  // 抑制这次由本次触摸产生的 click，避免刚选中又被切换/取消
  suppressTouchSubmitClick = true;
  submitNewTranslation(submitBtn.closest('.entry'), true);
});
document.addEventListener('click', (e) => {
  if (!suppressTouchSubmitClick) return;
  suppressTouchSubmitClick = false;
  e.preventDefault();
  e.stopPropagation();
}, true);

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
    updateBackTopButton();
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
  // 窄屏容器的吸顶由 CSS sticky 完成，这里只更新滑块位置，避免 JS 补偿滞后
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

// 通用内部滚动容器自制滚动条：覆盖在容器右侧，不占布局宽度
function createOverlayScrollbar(getScrollEl, scrollEls, contentEls, zIndex, extraClass = '') {
  const track = document.createElement('div');
  track.className = 'list-scrollbar overlay-scrollbar' + (extraClass ? ' ' + extraClass : '');
  track.setAttribute('aria-hidden', 'true');
  track.style.zIndex = String(zIndex);
  const thumb = document.createElement('div');
  thumb.className = 'list-scrollbar-thumb';
  track.appendChild(thumb);
  document.body.appendChild(track);

  let drag = null;
  let rafId = 0;

  function update() {
    const el = getScrollEl();
    if (!el) { track.classList.remove('active'); return; }
    const rect = el.getBoundingClientRect();
    const view = el.clientHeight;
    const total = el.scrollHeight;
    el.classList.toggle('is-scrollable', total > view + 4);
    const maxScroll = Math.max(0, total - view);
    const trackH = Math.max(0, view - 16);
    const visible = view > 0 && rect.width > 0 && rect.bottom > 0 && rect.top < window.innerHeight
      && rect.right > 0 && rect.left < window.innerWidth;
    if (!visible || total <= view + 4 || trackH < 40) {
      track.classList.remove('active');
      return;
    }
    track.style.top = rect.top + 'px';
    track.style.right = (window.innerWidth - rect.right) + 'px';
    track.classList.add('active');
    const thumbH = Math.max(36, Math.round(trackH * view / total));
    const maxTravel = Math.max(1, trackH - thumbH);
    const top = 8 + (maxScroll > 0 ? (el.scrollTop / maxScroll) * maxTravel : 0);
    thumb.style.height = thumbH + 'px';
    thumb.style.transform = `translateY(${top}px)`;
  }

  function schedule() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; update(); });
  }

  thumb.addEventListener('pointerdown', (e) => {
    const el = getScrollEl();
    if (!el) return;
    e.preventDefault();
    const trackH = Math.max(0, el.clientHeight - 16);
    const thumbH = thumb.offsetHeight || 36;
    drag = {
      el,
      startY: e.clientY,
      startScroll: el.scrollTop,
      maxTravel: Math.max(1, trackH - thumbH),
      maxScroll: Math.max(0, el.scrollHeight - el.clientHeight)
    };
    thumb.setPointerCapture(e.pointerId);
  });
  thumb.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.startY;
    drag.el.scrollTop = drag.startScroll + (dy / drag.maxTravel) * drag.maxScroll;
  });
  const endDrag = () => { drag = null; };
  thumb.addEventListener('pointerup', endDrag);
  thumb.addEventListener('pointercancel', endDrag);

  const ro = new ResizeObserver(schedule);
  for (const el of scrollEls) {
    if (!el) continue;
    el.addEventListener('scroll', schedule, { passive: true });
    ro.observe(el);
  }
  const mo = new MutationObserver(schedule);
  for (const el of contentEls) {
    if (el) mo.observe(el, { childList: true, subtree: true, characterData: true });
  }
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, true);
  if (typeof NARROW_LAYOUT !== 'undefined') NARROW_LAYOUT.addEventListener('change', schedule);
  schedule();
}

const changesScrollEl = document.getElementById('changes-scroll');
const changesListEl = document.getElementById('changes-list');
const submitModalListEl = document.getElementById('submit-modal-list');
if (changesScrollEl) {
  createOverlayScrollbar(
    () => changesScrollEl,
    [changesScrollEl],
    [changesListEl || changesScrollEl],
    65,
    'overlay-scrollbar--changes'
  );
}
if (submitModalListEl) {
  createOverlayScrollbar(() => submitModalListEl, [submitModalListEl], [submitModalListEl], 110);
}

// iOS Safari 中固定定位弹窗内的动态列表偶发无法响应原生触摸滑动，
// 在 iOS 上接管该列表的触摸拖动，直接滚动 scrollTop 并附带简单惯性
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function enableIosTouchScroll(el) {
  let dragging = false;
  let startY = 0;
  let startTop = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0;
  let raf = 0;

  const stopMomentum = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  };

  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    stopMomentum();
    dragging = true;
    const point = e.touches[0];
    startY = lastY = point.clientY;
    startTop = el.scrollTop;
    lastTime = performance.now();
    velocity = 0;
  }, { passive: true });

  el.addEventListener('touchmove', e => {
    if (!dragging || e.touches.length !== 1) return;
    e.preventDefault();
    const point = e.touches[0];
    const now = performance.now();
    const dt = Math.max(1, now - lastTime);
    // 手指向上移动（point.clientY 减小）时内容向上滚动，滚动量为正
    velocity = (lastY - point.clientY) / dt;
    lastY = point.clientY;
    lastTime = now;
    el.scrollTop = startTop + (startY - point.clientY);
  }, { passive: false });

  const finish = () => {
    if (!dragging) return;
    dragging = false;
    if (performance.now() - lastTime > 120) velocity = 0;
    let v = velocity * 16; // 每帧位移
    if (Math.abs(v) < 0.5) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const step = () => {
      raf = 0;
      const current = el.scrollTop;
      const next = Math.max(0, Math.min(maxScroll, current + v));
      el.scrollTop = next;
      v *= 0.94;
      if (Math.abs(v) > 0.5 && next !== current) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };
  el.addEventListener('touchend', finish);
  el.addEventListener('touchcancel', finish);
}

if (submitModalListEl && IS_IOS) enableIosTouchScroll(submitModalListEl);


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
  resetCollapseState(); // 折叠状态只在窄屏有效，换到宽屏需清掉，否则页脚高度会被忽略
  resetBackTopState(); // 布局切换后旧的滚动位置失效
  updatePanelSwitchState();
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

// 输入框按 Enter 相当于点击确定（输入法组合中的 Enter 用于选词，不提交）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.isComposing || e.keyCode === 229) return;
  const input = e.target.closest?.('.new-translation');
  if (!input) return;
  e.preventDefault();
  submitNewTranslation(input.closest('.entry'), false); // Enter 只创建，不改变当前选中项
});

document.getElementById('search-input').addEventListener('input', applyFilters);

// ---------- JS 模拟下拉框（搜索范围多选 / 排序 / 筛选单选） ----------
const dropdownClosers = new Map(); // root -> 关闭函数

function closeDropdowns(exceptRoot = null) {
  for (const [root, close] of dropdownClosers) {
    if (root !== exceptRoot) close();
  }
}

document.addEventListener('pointerdown', (e) => {
  if (!(e.target instanceof Element) || !e.target.closest('.cs, .ms, .so, .sh')) closeDropdowns();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDropdowns();
});

// 共用一套展开/收起与选中逻辑：.ms 为多选（复选框），.cs 为单选（互斥选项）
function setupDropdown(root) {
  const isMulti = root.classList.contains('ms');
  const trigger = root.querySelector(isMulti ? '.ms-trigger' : '.cs-trigger');
  const menu = root.querySelector(isMulti ? '.ms-menu' : '.cs-menu');
  const valueEl = isMulti ? null : root.querySelector('.cs-value');
  const searchInput = isMulti ? document.getElementById('search-input') : null;
  const options = Array.from(menu.querySelectorAll('.cs-option'));
  const boxes = isMulti ? Array.from(menu.querySelectorAll('input[type="checkbox"]')) : [];
  const checked = new Set(boxes.filter(b => b.checked).map(b => b.value));

  function renderValue() {
    if (isMulti) {
      // 搜索框占位文案跟随勾选的字段变化
      const labels = boxes.filter(b => checked.has(b.value))
        .map(b => b.closest('.ms-option').dataset.short || b.value);
      searchInput.placeholder = `搜索：${labels.join(' ')}`;
      searchScopes = new Set(checked);
      return;
    }
    const current = root.value;
    const opt = options.find(o => o.dataset.value === current);
    valueEl.textContent = opt ? opt.textContent : current;
    for (const o of options) {
      const on = o.dataset.value === current;
      o.classList.toggle('selected', on);
      o.setAttribute('aria-selected', String(on));
    }
  }

  function setOpen(open) {
    root.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
    menu.hidden = !open;
  }

  trigger.addEventListener('click', () => {
    const open = !root.classList.contains('open');
    closeDropdowns(root);
    setOpen(open);
  });

  if (isMulti) {
    // 复选框变化后保持展开，方便连续勾选；禁止取消最后一个字段
    menu.addEventListener('change', (e) => {
      const box = e.target;
      if (!box.matches('input[type="checkbox"]')) return;
      if (!box.checked && checked.size === 1) {
        box.checked = true;
        menu.classList.remove('denied');
        void menu.offsetWidth; // 重启抖动动画
        menu.classList.add('denied');
        return;
      }
      if (box.checked) checked.add(box.value);
      else checked.delete(box.value);
      renderValue();
      root.dispatchEvent(new Event('change'));
    });
  } else {
    root.value = root.dataset.value || '';
    menu.addEventListener('click', (e) => {
      const opt = e.target.closest('.cs-option');
      if (!opt) return;
      setOpen(false);
      if (opt.dataset.value === root.value) return;
      root.value = opt.dataset.value;
      root.dataset.value = opt.dataset.value;
      renderValue();
      root.dispatchEvent(new Event('change'));
    });
  }

  dropdownClosers.set(root, () => setOpen(false));
  renderValue();
  return root;
}

// 搜索选项齿轮菜单：前三项自由开关，正则表达式启用时禁用前三项
function setupSearchOptions(root) {
  const trigger = root.querySelector('.so-trigger');
  const menu = root.querySelector('.so-menu');
  const boxes = Array.from(menu.querySelectorAll('input[type="checkbox"]'));
  const caseBox = boxes.find(b => b.value === 'case-sensitive');
  const wholeBox = boxes.find(b => b.value === 'whole');
  const fuzzyBox = boxes.find(b => b.value === 'fuzzy');
  const regexBox = boxes.find(b => b.value === 'regex');
  const others = [caseBox, wholeBox, fuzzyBox];

  function sync() {
    for (const b of others) b.disabled = regexBox.checked;
    searchOptions.caseSensitive = caseBox.checked;
    searchOptions.wholeWord = wholeBox.checked;
    searchOptions.fuzzy = fuzzyBox.checked;
    searchOptions.regex = regexBox.checked;
  }

  function setOpen(open) {
    root.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
    menu.hidden = !open;
  }

  trigger.addEventListener('click', () => {
    const open = !root.classList.contains('open');
    closeDropdowns(root);
    setOpen(open);
  });

  menu.addEventListener('change', (e) => {
    const box = e.target;
    if (!box.matches('input[type="checkbox"]') || box.disabled) return;
    sync();
    root.dispatchEvent(new Event('change'));
  });

  dropdownClosers.set(root, () => setOpen(false));
  sync();
  return root;
}

setupDropdown(document.getElementById('search-scope')).addEventListener('change', () => applyFilters({ keepScroll: true }));
setupSearchOptions(document.getElementById('search-options')).addEventListener('change', () => applyFilters({ keepScroll: true }));
setupDropdown(document.getElementById('sort-select')).addEventListener('change', applyFilters);
setupDropdown(document.getElementById('filter-select')).addEventListener('change', applyFilters);

// ---------- 搜索历史：记录搜索过的词，聚焦搜索框时展示，可点击回填或清空 ----------
const SEARCH_HISTORY_KEY = 'minegloss_search_history';
const SEARCH_HISTORY_MAX = 10;

function loadSearchHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    return Array.isArray(list)
      ? list.filter(x => typeof x === 'string' && x.trim()).slice(0, SEARCH_HISTORY_MAX)
      : [];
  } catch {
    return [];
  }
}

let searchHistory = loadSearchHistory();

function saveSearchHistory() {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(searchHistory));
  } catch {}
}

function addSearchHistory(query) {
  const q = (query || '').trim();
  if (!q) return;
  const lower = q.toLowerCase();
  searchHistory = [q, ...searchHistory.filter(x => x.toLowerCase() !== lower)].slice(0, SEARCH_HISTORY_MAX);
  saveSearchHistory();
}

function setupSearchHistory() {
  const input = document.getElementById('search-input');
  const root = document.getElementById('search-history');
  const list = document.getElementById('search-history-list');
  if (!root || !list) return;

  // 与其他滚动列表一致：隐藏原生滚动条，使用覆盖式自制滚动条
  createOverlayScrollbar(() => list, [list], [list], 70);

  function close() {
    root.hidden = true;
  }

  function render() {
    const raw = (input.value || '').trim();
    const q = raw.toLowerCase();
    const items = q ? searchHistory.filter(x => x.toLowerCase().includes(q)) : searchHistory;
    if (!items.length) {
      close();
      return;
    }
    const highlight = (text) => {
      if (!q) return escapeHtml(text);
      const idx = text.toLowerCase().indexOf(q);
      if (idx === -1) return escapeHtml(text);
      return escapeHtml(text.slice(0, idx))
        + `<span class="sh-match">${escapeHtml(text.slice(idx, idx + q.length))}</span>`
        + escapeHtml(text.slice(idx + q.length));
    };
    list.innerHTML = items.map(x =>
      `<button type="button" class="cs-option sh-item" role="option" aria-selected="false" data-query="${escapeHtml(x)}"><span class="sh-text">${highlight(x)}</span></button>`
    ).join('');
    list.scrollTop = 0;
    root.hidden = false;
  }

  dropdownClosers.set(root, close);
  input.addEventListener('focus', render);
  input.addEventListener('click', render);
  input.addEventListener('input', render);

  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    addSearchHistory(input.value);
    close();
  });
  input.addEventListener('blur', () => {
    addSearchHistory(input.value);
    close();
  });

  // 阻止点击历史项时输入框失焦，保证点击事件正常触发
  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.sh-item')) e.preventDefault();
  });
  root.addEventListener('click', (e) => {
    const item = e.target.closest('.sh-item');
    if (!item) return;
    const q = item.dataset.query || '';
    input.value = q;
    addSearchHistory(q);
    input.focus();
    applyFilters();
    close();
  });
}

setupSearchHistory();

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
    li.className = 'change-item submit-preview-item px-box';
    li.innerHTML = `
      <div class="change-source">${hyphenateHtml(escapeHtml(entry.source))}</div>
      <div class="change-arrow">${hyphenateHtml(escapeHtml(entry.official))} → ${translations.map(t => `<strong>${hyphenateHtml(escapeHtml(t))}</strong>`).join(' / ')}</div>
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

// 清空缓存确认弹窗：确认返回 true
function promptResetCache() {
  const overlay = document.getElementById('reset-cache-modal');
  const confirmBtn = document.getElementById('reset-cache-confirm');
  const cancelBtn = document.getElementById('reset-cache-cancel');
  if (!overlay) return Promise.resolve(false);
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

async function clearAllCaches() {
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  try {
    for (const part of document.cookie.split(';')) {
      const name = part.split('=')[0].trim();
      if (name) document.cookie = `${name}=; path=/; max-age=0`;
    }
  } catch {}
  try {
    if (window.caches && typeof caches.keys === 'function') {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch {}
}

const brandLogo = document.querySelector('.brand-logo');
if (brandLogo) {
  brandLogo.addEventListener('click', async () => {
    if (!(await promptResetCache())) return;
    await clearAllCaches();
    location.reload();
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
  if (!pending.length) { showToast('没有待提交的译名', 'info'); return; }

  const confirmed = await promptSubmitConfirm(pending);
  if (!confirmed) return;

  const btn = document.getElementById('submit-all-btn');
  btn.disabled = true;
  showToast('正在尝试提交，请稍候…', 'info', { sticky: true });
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
      showToast(`提交失败：${data.error || res.status}`, 'error');
      return;
    }

    for (const p of pending) setReview(p.id, p.translation);
    saveLocalSubmissions(localSubmissions);
    applyFilters();
    showToast(`提交成功：${data.total ?? pending.length} 条译名已提交`, 'success');
  } catch (err) {
    if (err.name === 'AbortError') {
      showToast(`提交超时： ${FETCH_TIMEOUT / 1000} 秒内未响应`, 'error');
    } else if (err instanceof TypeError) {
      showToast('无法连接，请检查网络后重试', 'error');
    } else {
      showToast(`网络错误：${err.message}`, 'error');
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
  if (!selected.length) { showToast('请先选择译名', 'info'); return; }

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
    if (typeof JSZip === 'undefined') { showToast('JSZip 未加载', 'error'); return; }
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
    showToast(`下载成功：${options.name}`, 'success');
  } catch (err) {
    showToast('生成 zip 失败：' + err.message, 'error');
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

// ---------- 右下角自动化工具：批量替换 / 批量选取 ----------
const autoReplacePanel = document.getElementById('auto-replace-panel');
const autoSelectPanel = document.getElementById('auto-select-panel');
const autoFabs = document.getElementById('auto-fabs');
const autoReplaceBtn = document.getElementById('auto-replace-btn');
const autoSelectBtn = document.getElementById('auto-select-btn');
const backTopBtn = document.getElementById('back-top-btn');
const panelSwitchBtn = document.getElementById('panel-switch-btn');
const autoReplaceFrom = document.getElementById('auto-replace-from');
const autoReplaceTo = document.getElementById('auto-replace-to');
const autoReplaceRun = document.getElementById('auto-replace-run');
const autoReplaceStatus = document.getElementById('auto-replace-status');
const autoSelectQuery = document.getElementById('auto-select-query');
const autoSelectIgnoreBtn = document.getElementById('auto-select-ignore');
const autoSelectRun = document.getElementById('auto-select-run');
const autoSelectWait = document.getElementById('auto-select-wait');
const autoSelectSkip = document.getElementById('auto-select-skip');
const autoSelectStop = document.getElementById('auto-select-stop');
const autoSelectStatus = document.getElementById('auto-select-status');

// ---------- 主题切换：跟随系统 / 日间模式 / 夜间模式 ----------
const themeBtn = document.getElementById('theme-btn');
const themeColorMeta = document.querySelector('meta[name="theme-color"]');
const THEME_MODES = ['system', 'light', 'dark'];
const THEME_LABELS = { system: '跟随系统', light: '日间模式', dark: '夜间模式' };
const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
let themeMode = document.documentElement.dataset.themeMode || 'dark';

function applyTheme(mode, persist) {
  themeMode = THEME_MODES.includes(mode) ? mode : 'dark';
  const dark = themeMode === 'dark' || (themeMode === 'system' && prefersDark.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.themeMode = themeMode;
  if (themeColorMeta) themeColorMeta.setAttribute('content', dark ? '#121212' : '#f4efe6');
  themeBtn.dataset.mode = themeMode;
  const label = `${THEME_LABELS[themeMode]}`;
  themeBtn.dataset.tip = label;
  themeBtn.setAttribute('aria-label', label);
  if (persist) {
    try { localStorage.setItem('minegloss_theme', themeMode); } catch {}
  }
}

themeBtn.addEventListener('click', () => {
  const next = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
  applyTheme(next, true);
});

// 跟随系统时，系统日间/夜间变化立即生效
const onSystemThemeChange = () => {
  if (themeMode === 'system') applyTheme('system', false);
};
if (prefersDark.addEventListener) prefersDark.addEventListener('change', onSystemThemeChange);
else if (prefersDark.addListener) prefersDark.addListener(onSystemThemeChange);

applyTheme(themeMode, false);

// ---------- 字体切换：像素字体 / 系统默认字体 ----------
const fontBtn = document.getElementById('font-btn');
const FONT_LABELS = { pixel: '像素字体', system: '默认字体' };
let fontMode = document.documentElement.dataset.font === 'system' ? 'system' : 'pixel';

// 字体变化会改变条目高度：先记录当前锚点，再清空测量缓存并按锚点重建当前视口
function relayoutForFontChange() {
  const anchor = captureAnchor();
  heightCache.wide.clear();
  heightCache.narrow.clear();
  heightStats.wide.sum = 0;
  heightStats.wide.count = 0;
  heightStats.narrow.sum = 0;
  heightStats.narrow.count = 0;
  invalidatePrefix();
  if (anchor) restoreAnchor(anchor);
  else resetToTop();
}

function applyFont(mode, persist, relayout) {
  fontMode = mode === 'system' ? 'system' : 'pixel';
  if (fontMode === 'system') document.documentElement.dataset.font = 'system';
  else delete document.documentElement.dataset.font;
  fontBtn.dataset.mode = fontMode;
  const label = `${FONT_LABELS[fontMode]}`;
  fontBtn.dataset.tip = label;
  fontBtn.setAttribute('aria-label', label);
  if (persist) {
    try { localStorage.setItem('minegloss_font', fontMode); } catch {}
  }
  if (relayout) relayoutForFontChange();
}

fontBtn.addEventListener('click', () => {
  applyFont(fontMode === 'pixel' ? 'system' : 'pixel', true, true);
});

applyFont(fontMode, false, false);

// ---------- 回到顶部 / 回到刚才位置 ----------
const BACK_TOP_THRESHOLD = 240; // 滚动超过该距离才显示按钮
let backTopMode = 'top'; // 'top' 回到顶部 | 'back' 回到刚才位置
let backTopSavedPos = 0;

function currentScrollPos() {
  return isNarrow()
    ? document.getElementById('entries-section').scrollTop
    : window.scrollY;
}

function setBackTopMode(mode) {
  backTopMode = mode;
  backTopBtn.classList.toggle('is-back', mode === 'back');
  const label = mode === 'back' ? '回到刚才位置' : '回到顶部';
  backTopBtn.dataset.tip = label;
  backTopBtn.setAttribute('aria-label', label);
}

function updateBackTopButton() {
  // 窄屏滑到「已选改动」页时条目列表不在视野内，隐藏回到顶部按钮
  if (isNarrow() && panelOnChanges()) {
    backTopBtn.hidden = true;
    return;
  }
  const pos = currentScrollPos();
  if (backTopMode === 'back') {
    // 回到顶部后用户再次滑动超过阈值：重置为「回到顶部」
    if (pos > BACK_TOP_THRESHOLD) setBackTopMode('top');
    backTopBtn.hidden = false;
    return;
  }
  backTopBtn.hidden = pos <= BACK_TOP_THRESHOLD;
}

function resetBackTopState() {
  backTopSavedPos = 0;
  setBackTopMode('top');
  backTopBtn.hidden = true;
}

backTopBtn.addEventListener('click', () => {
  if (backTopMode === 'top') {
    const pos = currentScrollPos();
    if (pos <= 0) return;
    backTopSavedPos = pos;
    setBackTopMode('back');
    backTopBtn.hidden = false;
    resetToTop();
    return;
  }
  const pos = backTopSavedPos;
  setBackTopMode('top');
  if (isNarrow()) document.getElementById('entries-section').scrollTop = pos;
  else window.scrollTo(0, pos);
  updateBackTopButton();
});

// ---------- 窄屏：译名列表 / 已选改动切换 ----------
const mainScrollEl = document.querySelector('main');

function panelOnChanges() {
  return mainScrollEl.scrollLeft > mainScrollEl.clientWidth / 2;
}

function updatePanelSwitchState() {
  const onChanges = panelOnChanges();
  panelSwitchBtn.classList.toggle('is-changes', onChanges);
  const label = onChanges ? '切换到译名列表' : '切换到已选改动';
  panelSwitchBtn.dataset.tip = label;
  panelSwitchBtn.setAttribute('aria-label', label);
  updateBackTopButton();
}

let panelSwitchTicking = false;
mainScrollEl.addEventListener('scroll', () => {
  if (panelSwitchTicking) return;
  panelSwitchTicking = true;
  requestAnimationFrame(() => {
    panelSwitchTicking = false;
    updatePanelSwitchState();
  });
}, { passive: true });

panelSwitchBtn.addEventListener('click', () => {
  const target = panelOnChanges() ? 0 : mainScrollEl.clientWidth;
  mainScrollEl.scrollTo({ left: target, behavior: 'smooth' });
});

updatePanelSwitchState();

// 两个悬浮窗互斥：同一时间只展开一个
function toggleAutoPanel(name) {
  const wasReplace = !autoReplacePanel.hidden;
  const wasSelect = !autoSelectPanel.hidden;
  const showReplace = name === 'replace' && autoReplacePanel.hidden;
  const showSelect = name === 'select' && autoSelectPanel.hidden;
  autoReplacePanel.hidden = !showReplace;
  autoSelectPanel.hidden = !showSelect;
  // 悬浮窗关闭时自动重置内容，下次展开是干净状态
  if (wasReplace && !showReplace) resetAutoReplacePanel();
  if (wasSelect && !showSelect) resetAutoSelectPanel();
  autoReplaceBtn.classList.toggle('active', showReplace);
  autoSelectBtn.classList.toggle('active', showSelect);
  autoFabs.hidden = showReplace || showSelect; // 悬浮窗展开时隐藏两个入口按钮
}

function resetAutoReplacePanel() {
  autoReplaceFrom.value = '';
  autoReplaceTo.value = '';
  autoReplaceStatus.classList.remove('flash');
  setAutoStatus(autoReplaceStatus, '');
}

function resetAutoSelectPanel() {
  if (batchSelect) stopBatchSelect(''); // 关闭时终止未完成的批量选取并清除候选闪烁
  autoSelectQuery.value = '';
  autoSelectIgnoreExisting = false;
  refreshIgnoreButton();
  autoSelectStatus.classList.remove('flash');
  setAutoStatus(autoSelectStatus, '');
}
autoReplaceBtn.addEventListener('click', () => toggleAutoPanel('replace'));
autoSelectBtn.addEventListener('click', () => toggleAutoPanel('select'));
// 底部收起按钮：折叠整组悬浮按钮，只保留自己
const autoFabsToggle = document.getElementById('auto-fabs-toggle');
autoFabsToggle.addEventListener('click', () => {
  const collapsed = autoFabs.classList.toggle('collapsed');
  const label = collapsed ? '展开' : '收起';
  autoFabsToggle.dataset.tip = label;
  autoFabsToggle.setAttribute('aria-label', label);
  autoFabsToggle.setAttribute('aria-expanded', String(!collapsed));
});
document.querySelectorAll('.auto-panel-close').forEach(btn => {
  btn.addEventListener('click', () => toggleAutoPanel(''));
});

// flash：流程结束时让提示信息闪一下（一次性动画，重复触发会重新播放）
function setAutoStatus(el, text, flash = false) {
  el.textContent = text;
  el.hidden = !text;
  if (!flash || !text) return;
  el.classList.remove('flash');
  void el.offsetWidth; // 强制重排以重启动画
  el.classList.add('flash');
}

// 批量替换：当前列表所有「官方译名包含查找内容」的条目，把查找内容全部替换为替换内容，
// 作为待提交译名加入（与手动填入输入框后点「确定」的结果一致，重复项静默跳过）
autoReplaceRun.addEventListener('click', () => {
  const from = autoReplaceFrom.value.trim();
  const to = autoReplaceTo.value.trim();
  if (!from) { setAutoStatus(autoReplaceStatus, '请先填写查找内容'); return; }
  if (!to) { setAutoStatus(autoReplaceStatus, '请先填写替换内容'); return; }
  if (from === to) { setAutoStatus(autoReplaceStatus, '查找内容与替换内容相同，无需替换'); return; }

  let matched = 0;
  let added = 0;
  let skipped = 0;
  for (const entry of filteredEntries) {
    if (!entry.official || !entry.official.includes(from)) continue;
    matched++;
    const next = entry.official.split(from).join(to);
    if (!next || (entry.community || []).some(c => c.translation === next)) { skipped++; continue; }
    addPendingTranslation(entry.id, next);
    insertPendingIntoDom(entry.id, next);
    added++;
  }
  setAutoStatus(autoReplaceStatus, matched
    ? `匹配 ${matched} 条：新增待提交 ${added} 条${skipped ? `，跳过 ${skipped} 条（已存在或结果为空）` : ''}`
    : '当前列表没有官方译名包含该内容', true);
});

// 批量选取状态：query/idx/count 记录进度；waiting 为 true 时暂停在多个候选的条目上
let autoSelectIgnoreExisting = false;
let batchSelect = null;

function refreshIgnoreButton() {
  autoSelectIgnoreBtn.setAttribute('aria-pressed', String(autoSelectIgnoreExisting));
  autoSelectIgnoreBtn.textContent = autoSelectIgnoreExisting ? '已有选择项：修改' : '已有选择项：无视';
}
refreshIgnoreButton();
autoSelectIgnoreBtn.addEventListener('click', () => {
  autoSelectIgnoreExisting = !autoSelectIgnoreExisting;
  refreshIgnoreButton();
});

function selectedTranslationFor(entryId) {
  const prefix = entryId + '\0';
  for (const k of selectedSet) if (k.startsWith(prefix)) return k.slice(prefix.length);
  return null;
}

// 与点击译名项保持同一语义：同一原文只保留一个已选项，并同步已挂载条目的 DOM
function applyEntrySelection(entryId, translation) {
  const prefix = entryId + '\0';
  for (const k of Array.from(selectedSet)) if (k.startsWith(prefix)) selectedSet.delete(k);
  selectedSet.add(itemKey(entryId, translation));
  saveSelectedSet();
  const entryLi = document.querySelector(`.entry[data-entry-id="${CSS.escape(entryId)}"]`);
  if (!entryLi) return;
  entryLi.querySelectorAll('.community-item').forEach(it => {
    const on = it.dataset.translation === translation;
    it.classList.toggle('selected', on);
    const box = it.querySelector('.check');
    if (box) box.checked = on;
  });
}

function clearCandidateFlash() {
  document.querySelectorAll('.community-item.flash-select').forEach(el => el.classList.remove('flash-select'));
}

function flashCandidates(entryId, translations) {
  const list = document.getElementById('entries-list');
  for (const t of translations) {
    const el = list.querySelector(`.community-item[data-entry-id="${CSS.escape(entryId)}"][data-translation="${CSS.escape(t)}"]`);
    if (el) el.classList.add('flash-select');
  }
}

function stopBatchSelect(message = '') {
  const count = batchSelect ? batchSelect.count : 0;
  clearCandidateFlash();
  batchSelect = null;
  autoSelectWait.hidden = true;
  autoSelectRun.disabled = false;
  setAutoStatus(autoSelectStatus, message || (count ? `已停止，共选取 ${count} 条` : '已停止'), true);
}

function finishBatchSelect() {
  const count = batchSelect ? batchSelect.count : 0;
  batchSelect = null;
  autoSelectWait.hidden = true;
  autoSelectRun.disabled = false;
  updateSelectedCount();
  setAutoStatus(autoSelectStatus, count ? `已完成：自动选取 ${count} 条` : '当前列表没有匹配的社区译名', true);
}

// 停在有多个候选的条目上：滚动到该条目并让候选译名闪烁，等待用户点选、跳过或停止
function pauseBatchSelect(entry, matches) {
  batchSelect.waiting = true;
  batchSelect.entryId = entry.id;
  batchSelect.candidates = matches.map(c => c.translation);
  showEntriesPanel(); // 窄屏先切回条目列表，保证用户能看到闪烁候选
  scrollToEntry(batchSelect.idx, false);
  flashCandidates(entry.id, batchSelect.candidates);
  autoSelectWait.hidden = false;
  updateSelectedCount();
  setAutoStatus(autoSelectStatus, `等待选择：${entry.source}（${matches.length} 个候选，点击其中一项继续）`);
}

function processBatchSelect() {
  while (batchSelect && batchSelect.idx < filteredEntries.length) {
    const entry = filteredEntries[batchSelect.idx];
    const matches = (entry.community || []).filter(c => c.translation.toLowerCase().includes(batchSelect.query));
    if (!matches.length) { batchSelect.idx++; continue; }
    if (selectedTranslationFor(entry.id) != null && !autoSelectIgnoreExisting) { batchSelect.idx++; continue; }
    if (matches.length === 1) {
      // 已是当前选择时不重复计数
      if (selectedTranslationFor(entry.id) !== matches[0].translation) {
        applyEntrySelection(entry.id, matches[0].translation);
        batchSelect.count++;
      }
      batchSelect.idx++;
      continue;
    }
    pauseBatchSelect(entry, matches);
    return;
  }
  if (batchSelect) finishBatchSelect();
}

// 当前等待的条目已处理完（手动点选或跳过），继续向后扫描
function advanceBatchSelect(counted) {
  if (counted) batchSelect.count++;
  clearCandidateFlash();
  batchSelect.waiting = false;
  batchSelect.entryId = null;
  batchSelect.candidates = [];
  batchSelect.idx++;
  autoSelectWait.hidden = true;
  setAutoStatus(autoSelectStatus, '');
  processBatchSelect();
}

autoSelectRun.addEventListener('click', () => {
  const query = autoSelectQuery.value.trim().toLowerCase();
  if (!query) { setAutoStatus(autoSelectStatus, '请先填写匹配内容'); return; }
  stopBatchSelect('');
  batchSelect = { query, idx: 0, waiting: false, entryId: null, candidates: [], count: 0 };
  autoSelectRun.disabled = true;
  setAutoStatus(autoSelectStatus, '');
  processBatchSelect();
});

autoSelectSkip.addEventListener('click', () => {
  if (batchSelect && batchSelect.waiting) advanceBatchSelect();
});

autoSelectStop.addEventListener('click', () => {
  if (batchSelect) {
    stopBatchSelect();
    updateSelectedCount();
  }
});

// 批量选取是否正停在该条目上等待用户选择
function batchSelectWaitingFor(entryId) {
  return !!(batchSelect && batchSelect.waiting && batchSelect.entryId === entryId);
}

// 等待期间用户点选了该条目的译名：恢复批量流程
function resumeBatchSelectAfterPick(entryId) {
  if (!batchSelectWaitingFor(entryId)) return;
  advanceBatchSelect(selectedTranslationFor(entryId) != null); // 用户点选成功则计入总数
}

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
  // 仅窄屏折叠态跳过（折叠高度由切换逻辑统一设置）；宽屏下即使残留 collapsed 类也要按真实高度同步
  if (NARROW_LAYOUT.matches && footer.classList.contains('collapsed')) return;
  const h = Math.ceil(footer.getBoundingClientRect().height);
  if (h === lastFooterH) return;
  lastFooterH = h;
  document.documentElement.style.setProperty('--site-footer-h', h + 'px');
}
syncFooterHeight();
new ResizeObserver(syncFooterHeight).observe(document.getElementById('site-footer'));

// ---------- 移动端软键盘：页脚与入口按钮保持不动，悬浮窗抬到键盘上方 ----------
// 软键盘弹出时浏览器表现不一致：有的把 fixed 元素抬到键盘上方，
// 有的直接压缩布局视口（此时 window.innerHeight 会跟着变小）。
// 因此以「键盘未弹出时的视口高度」为基准，用 visualViewport 计算被键盘遮挡的高度，
// 把页脚与悬浮按钮向下压回布局视口底部（隐藏在键盘之下），避免跟随键盘上浮；
// 同时输出相对当前布局视口的遮挡量，供批量替换 / 批量选取悬浮窗抬到键盘上方。
const visualViewport = window.visualViewport;
let keyboardInset = -1;
let keyboardGap = -1;
// 键盘未弹出时的可视高度基准，键盘弹出后不再更新，用于计算遮挡高度
let viewportBaseline = window.innerHeight;
let baselineTimer = 0;

function isEditableFocused() {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

function syncKeyboardInset() {
  if (!visualViewport) return;
  const visible = visualViewport.height + visualViewport.offsetTop;
  // 仅在输入控件聚焦且未缩放时按键盘处理，避免地址栏收起或双指缩放造成误判
  const keyboardOpen = isEditableFocused() && visualViewport.scale <= 1.01;
  let inset = 0;
  let gap = 0;
  if (keyboardOpen) {
    // 重新聚焦时取消待执行的基准更新，避免误用键盘压缩后的高度
    clearTimeout(baselineTimer);
    baselineTimer = 0;
    // 相对键盘未弹出时的遮挡量：用于把页脚与入口按钮压回布局视口底部
    inset = Math.round(viewportBaseline - visible);
    if (inset < 80) {
      inset = 0;
    } else {
      // 相对当前布局视口底边的键盘遮挡量：压缩布局视口时为 0，仅压缩可视视口时为键盘高度
      gap = Math.max(0, Math.round(window.innerHeight - visible));
    }
  } else if (!baselineTimer) {
    // 键盘未弹出时刷新基准，兼容旋转、缩放与地址栏收起。
    // 点击「确定」等按钮会让输入框瞬时失焦，而软键盘尚未收起，innerHeight 仍是被压缩后的高度；
    // 立即更新会把基准记小，重新聚焦后误判为无键盘，页脚不再下压而停在键盘上方。故延迟刷新，
    // 若期间输入框重新聚焦则取消
    baselineTimer = setTimeout(() => {
      baselineTimer = 0;
      if (isEditableFocused()) return;
      const v = visualViewport.height + visualViewport.offsetTop;
      viewportBaseline = Math.max(window.innerHeight, v);
    }, 300);
  }
  if (inset === keyboardInset && gap === keyboardGap) return;
  keyboardInset = inset;
  keyboardGap = gap;
  const root = document.documentElement;
  root.classList.toggle('keyboard-open', inset > 0);
  root.style.setProperty('--keyboard-inset', inset + 'px');
  root.style.setProperty('--keyboard-gap', gap + 'px');
}

if (visualViewport) {
  visualViewport.addEventListener('resize', syncKeyboardInset);
  visualViewport.addEventListener('scroll', syncKeyboardInset);
  window.addEventListener('resize', syncKeyboardInset);
  document.addEventListener('focusin', syncKeyboardInset);
  document.addEventListener('focusout', () => setTimeout(syncKeyboardInset, 60));
  syncKeyboardInset();
}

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

// 跨断点切换布局时清除折叠状态：窄屏折叠时 --site-footer-h 被置为 0，
// 若带到宽屏会导致页脚高度被忽略（内容被页脚遮挡、右侧面板过高）
function resetCollapseState() {
  if (!topBar.classList.contains('collapsed') && !(siteFooter && siteFooter.classList.contains('collapsed'))) return;
  topBar.classList.remove('collapsed');
  if (siteFooter) siteFooter.classList.remove('collapsed');
  if (topBarToggle) {
    topBarToggle.setAttribute('aria-expanded', 'true');
    topBarToggle.setAttribute('aria-label', '收起工具栏');
  }
  clearTimeout(collapseSyncTimer);
  collapseAnimating = false;
  lastFooterH = -1; // 强制重新测量并写入页脚高度
  syncFooterHeight();
  syncPanelStickyOffset();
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
