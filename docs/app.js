// Java 版官方数据（键/英文/中文）由 .github/scripts/update-java-official-data.mjs 从 Mojang 官方同步到本仓库 data/java_official/
// 数据源按顺序尝试：GitHub raw 直连失败时回退到 jsDelivr CDN 镜像
const EN_US_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/java_official/en_us.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/java_official/en_us.json'
];
const ZH_CN_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/java_official/zh_cn.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/java_official/zh_cn.json'
];
// 基岩版官方数据由 .github/scripts/update-bedrock-official-data.mjs 同步到本仓库 data/bedrock_official/
const BEDROCK_EN_US_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/bedrock_official/en_us.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/bedrock_official/en_us.json'
];
const BEDROCK_ZH_CN_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/bedrock_official/zh_cn.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/bedrock_official/zh_cn.json'
];
// 社区译名：优先线上仓库，失败回退 jsDelivr CDN 镜像
const COMMUNITY_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/translations.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/translations.json'
];
// 下载页可用语言列表：线上仓库 + CDN 镜像 + 本地开发回退
const REMOTE_LANGUAGES_URLS = [
  'https://raw.githubusercontent.com/cchbgyhddsh/MineGloss/main/data/languages.json',
  'https://cdn.jsdelivr.net/gh/cchbgyhddsh/MineGloss@main/data/languages.json'
];
const LOCAL_LANGUAGES_URL = '../data/languages.json';
const IS_LOCAL_PREVIEW = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
  || location.protocol === 'file:';
// 本地调试时优先读取仓库 data 目录，避免线上文件未发布时等待远程 404
const LANGUAGES_URLS = IS_LOCAL_PREVIEW
  ? [LOCAL_LANGUAGES_URL, ...REMOTE_LANGUAGES_URLS]
  : [...REMOTE_LANGUAGES_URLS, LOCAL_LANGUAGES_URL];
const WORKER_BASE = 'https://minegloss-worker.1483644841.workers.dev'; // 仅用于下载计数 + 提交
const FETCH_TIMEOUT = 12000; // 单次请求超时（毫秒）
const CACHE_PREFIX = 'minegloss_cache:'; // localStorage 缓存前缀，弱网时兜底
const COOKIE_NAME = 'local_submissions';
const REFRESH_INTERVAL = 5 * 60 * 1000; // 5 分钟
const WINDOW_SIZE = 30; // 滚动区域最多同时挂载的条目数，超出范围直接卸载
const OVERSCAN_ABOVE = 5; // 窗口顶部额外保留的条目数，减少向上滚动时的重建频率

let allEntries = [];          // 全部条目数据
let officialEnUsData = {};    // 当前加载的 Java 版英文原文原始数据
let officialZhCnData = {};    // 当前加载的 Java 版标准译文原始数据
let officialBedrockEnUsData = {}; // 基岩版英文原文原始数据
let officialBedrockZhCnData = {}; // 基岩版标准译文原始数据
let officialBedrockLoaded = false;
let officialBedrockLoading = false;
let officialBedrockLoadPromise = null;
let officialCommunityData = {}; // 当前加载的社区译名数据库数据
let downloadLanguages = [];   // 当前加载的下载页可用语言列表
const uploadedTranslationStates = new Map(); // 隐藏表：记录用户上传的新译名状态（itemKey -> pending/review）
let customFileEntriesActive = false; // 已通过文件弹窗应用自定义数据时不自动覆盖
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
// 搜索设置：前三项可自由组合，正则表达式启用时前三项全部禁用并忽略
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

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(s) {
  const str = String(s);
  if (!/[&<>"']/.test(str)) return str;
  return str.replace(/[&<>"']/g, c => HTML_ESCAPE_MAP[c]);
}

// JSON 字符串里的 \n 换行转义：在页面中显示为内联图标而非被折叠成空格，也不产生真正换行
const NEWLINE_ICON_CHAR = '\u21B5';
const NEWLINE_ICON_HTML = `<span class="nl-icon" aria-hidden="true">${NEWLINE_ICON_CHAR}</span>`;
function trimEdgeNewlines(text) {
  return String(text).replace(/^[\r\n]+|[\r\n]+$/g, '');
}
// 单行输入框统一的换行转换原则：粘贴/输入时 \n 表示为字面量，真正使用内容时还原为真实换行
function escapeInputNewlines(text) {
  return trimEdgeNewlines(text).replace(/\r\n|\r|\n/g, '\\n');
}
function unescapeInputNewlines(text) {
  return trimEdgeNewlines(String(text).replace(/\\n/g, '\n'));
}
function escapeDisplayHtml(s) {
  return escapeHtml(s).replace(/\r\n|\r|\n/g, NEWLINE_ICON_HTML);
}

// OreUI Checkbox 行为：OreUI 样式提供外观，这里补齐自定义元素的交互与无障碍状态
if (!customElements.get('ore-checkbox')) {
  class OreCheckbox extends HTMLElement {
    static get observedAttributes() { return ['checked', 'disabled']; }
    constructor() {
      super();
      this._origTabIndex = null;
    }
    get checked() { return this.hasAttribute('checked'); }
    set checked(value) {
      if (value) this.setAttribute('checked', '');
      else this.removeAttribute('checked');
    }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(value) {
      if (value) this.setAttribute('disabled', '');
      else this.removeAttribute('disabled');
    }
    get value() { return this.getAttribute('value') ?? 'on'; }
    set value(val) { this.setAttribute('value', String(val)); }
    connectedCallback() {
      if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
      this.setAttribute('role', 'checkbox');
      this.addEventListener('click', this._onClick);
      this.addEventListener('keydown', this._onKeyDown);
      this.addEventListener('keyup', this._onKeyUp);
      this.addEventListener('pointerdown', this._onPointerDown);
      this.addEventListener('blur', this._onBlur);
      this._syncState();
    }
    disconnectedCallback() {
      this.removeEventListener('click', this._onClick);
      this.removeEventListener('keydown', this._onKeyDown);
      this.removeEventListener('keyup', this._onKeyUp);
      this.removeEventListener('pointerdown', this._onPointerDown);
      this.removeEventListener('blur', this._onBlur);
    }
    attributeChangedCallback() { this._syncState(); }
    _syncState() {
      this.setAttribute('aria-checked', String(this.checked));
      this.setAttribute('aria-disabled', String(this.disabled));
      if (this.disabled) {
        if (this._origTabIndex === null) this._origTabIndex = this.getAttribute('tabindex');
        this.tabIndex = -1;
      } else if (this._origTabIndex !== null) {
        const prev = this._origTabIndex;
        this._origTabIndex = null;
        if (prev === null) this.removeAttribute('tabindex');
        else this.setAttribute('tabindex', prev);
      }
    }
    _toggle() {
      this.checked = !this.checked;
      this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
    }
    _onClick = (e) => {
      if (this.disabled) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      this._toggle();
    };
    _onKeyDown = (e) => {
      if (this.disabled) return;
      if (e.key === ' ') {
        e.preventDefault();
        this.setAttribute('pressed', '');
      }
    };
    _onKeyUp = (e) => {
      if (this.disabled) return;
      if (e.key === ' ') {
        e.preventDefault();
        this._onBlur();
        this.click();
      }
    };
    _onPointerDown = (e) => {
      if (this.disabled || e.button !== 0) return;
      this.setAttribute('pressed', '');
      window.addEventListener('pointerup', this._onBlur, { once: true });
      window.addEventListener('pointercancel', this._onBlur, { once: true });
    };
    _onBlur = () => {
      this.removeAttribute('pressed');
      window.removeEventListener('pointerup', this._onBlur);
      window.removeEventListener('pointercancel', this._onBlur);
    };
  }
  customElements.define('ore-checkbox', OreCheckbox);
}

// OreUI Radio / Radio Group 行为：OreUI 样式提供外观，这里补齐互斥选择、键盘与无障碍状态
if (!customElements.get('ore-radio')) {
  class OreRadio extends HTMLElement {
    static get observedAttributes() { return ['checked', 'disabled']; }
    constructor() {
      super();
      this._origTabIndex = null;
    }
    get checked() { return this.hasAttribute('checked'); }
    set checked(value) {
      if (value) this.setAttribute('checked', '');
      else this.removeAttribute('checked');
    }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(value) {
      if (value) this.setAttribute('disabled', '');
      else this.removeAttribute('disabled');
    }
    get value() { return this.getAttribute('value') ?? 'on'; }
    set value(val) { this.setAttribute('value', String(val)); }
    get name() { return this.getAttribute('name') || ''; }
    set name(val) { this.setAttribute('name', String(val)); }
    connectedCallback() {
      if (!this.hasAttribute('tabindex')) this.tabIndex = -1;
      this.setAttribute('role', 'radio');
      this.addEventListener('click', this._onClick);
      this.addEventListener('keydown', this._onKeyDown);
      this.addEventListener('keyup', this._onKeyUp);
      this.addEventListener('pointerdown', this._onPointerDown);
      this.addEventListener('blur', this._onBlur);
      this._syncState();
      this._group()?._syncTabStops?.();
    }
    disconnectedCallback() {
      this.removeEventListener('click', this._onClick);
      this.removeEventListener('keydown', this._onKeyDown);
      this.removeEventListener('keyup', this._onKeyUp);
      this.removeEventListener('pointerdown', this._onPointerDown);
      this.removeEventListener('blur', this._onBlur);
    }
    attributeChangedCallback(name) {
      this._syncState();
      if (name === 'checked' && this.checked) {
        const group = this._group();
        if (!group) return;
        for (const radio of group.querySelectorAll('ore-radio')) {
          if (radio !== this && radio.checked) radio.checked = false;
        }
        group._syncTabStops?.();
      }
    }
    _group() { return this.closest('ore-radio-group'); }
    _syncState() {
      this.setAttribute('aria-checked', String(this.checked));
      this.setAttribute('aria-disabled', String(this.disabled));
      if (this.disabled) {
        if (this._origTabIndex === null) this._origTabIndex = this.getAttribute('tabindex');
        this.tabIndex = -1;
      } else if (this._origTabIndex !== null) {
        const prev = this._origTabIndex;
        this._origTabIndex = null;
        if (prev === null) this.removeAttribute('tabindex');
        else this.setAttribute('tabindex', prev);
      }
    }
    _select() {
      if (this.disabled || this.checked) return;
      const group = this._group();
      if (group) {
        for (const radio of group.querySelectorAll('ore-radio')) {
          if (radio !== this && radio.checked) radio.checked = false;
        }
      }
      this.checked = true;
      this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      group?._syncTabStops?.();
    }
    _onClick = (e) => {
      if (this.disabled) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      this._select();
    };
    _onKeyDown = (e) => {
      if (this.disabled) return;
      if (e.key === ' ') {
        e.preventDefault();
        this.setAttribute('pressed', '');
        return;
      }
      const step = (e.key === 'ArrowDown' || e.key === 'ArrowRight') ? 1
        : (e.key === 'ArrowUp' || e.key === 'ArrowLeft') ? -1 : 0;
      if (!step) return;
      const group = this._group();
      if (!group) return;
      const radios = Array.from(group.querySelectorAll('ore-radio')).filter(r => !r.disabled);
      const idx = radios.indexOf(this);
      if (idx < 0 || !radios.length) return;
      e.preventDefault();
      const next = radios[(idx + step + radios.length) % radios.length];
      next._select();
      next.focus();
    };
    _onKeyUp = (e) => {
      if (this.disabled) return;
      if (e.key === ' ') {
        e.preventDefault();
        this._onBlur();
        this._select();
      }
    };
    _onPointerDown = (e) => {
      if (this.disabled || e.button !== 0) return;
      this.setAttribute('pressed', '');
      window.addEventListener('pointerup', this._onBlur, { once: true });
      window.addEventListener('pointercancel', this._onBlur, { once: true });
    };
    _onBlur = () => {
      this.removeAttribute('pressed');
      window.removeEventListener('pointerup', this._onBlur);
      window.removeEventListener('pointercancel', this._onBlur);
    };
  }
  customElements.define('ore-radio', OreRadio);
}

if (!customElements.get('ore-radio-group')) {
  class OreRadioGroup extends HTMLElement {
    connectedCallback() {
      if (!this.hasAttribute('role')) this.setAttribute('role', 'radiogroup');
      this.addEventListener('change', this._onChange);
      this._syncTabStops();
    }
    disconnectedCallback() {
      this.removeEventListener('change', this._onChange);
    }
    get value() {
      const checked = this.querySelector('ore-radio[checked]');
      return checked ? checked.value : '';
    }
    set value(val) {
      const target = String(val);
      let matched = false;
      for (const radio of this.querySelectorAll('ore-radio')) {
        const on = !matched && radio.value === target;
        radio.checked = on;
        if (on) matched = true;
      }
      this._syncTabStops();
    }
    _onChange = (e) => {
      const radio = e.target;
      if (!(radio instanceof Element) || !radio.matches('ore-radio') || radio.closest('ore-radio-group') !== this) return;
      if (radio.checked) {
        for (const other of this.querySelectorAll('ore-radio')) {
          if (other !== radio && other.checked) other.checked = false;
        }
      }
      this._syncTabStops();
    };
    _syncTabStops() {
      const radios = Array.from(this.querySelectorAll('ore-radio'));
      if (!radios.length) return;
      const enabled = radios.filter(r => !r.disabled);
      const active = enabled.find(r => r.checked) || enabled[0] || null;
      for (const radio of radios) {
        radio.setAttribute('tabindex', radio === active ? '0' : '-1');
      }
    }
  }
  customElements.define('ore-radio-group', OreRadioGroup);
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
  if (hyphenator && word.length >= 2) {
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
      seg && seg[0] !== '&' ? seg.replace(/[A-Za-z]{2,}/g, hyphenateWord) : seg
    )).join('');
  }).join('');
}

document.addEventListener('copy', e => {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !e.clipboardData) return;
  const text = selection.toString();
  const hasShy = text.includes(SOFT_HYPHEN);
  const hasNlIcon = text.includes(NEWLINE_ICON_CHAR);
  if (!hasShy && !hasNlIcon) return;
  e.preventDefault();
  let out = hasShy ? text.replace(/\u00AD/g, '') : text;
  // 换行图标还原为真正的换行符
  if (hasNlIcon) out = out.replace(new RegExp(NEWLINE_ICON_CHAR, 'g'), '\n');
  e.clipboardData.setData('text/plain', out);
});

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
  el.className = 'toast px-box px-fold';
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
  if (el.hasAttribute('data-no-tip')) return '';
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
    tipEl.className = 'mc-tip px-box px-fold';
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

// 按搜索设置把查询编译为正则；正则表达式非法时返回 invalid 标记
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
  if (!spans.length) return escapeDisplayHtml(text);
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '';
  let last = 0;
  for (const [s0, e0] of spans) {
    const s = Math.max(s0, last);
    const e = Math.max(e0, last);
    if (e <= s) continue;
    out += escapeDisplayHtml(text.slice(last, s));
    out += `<mark>${escapeDisplayHtml(text.slice(s, e))}</mark>`;
    last = e;
  }
  out += escapeDisplayHtml(text.slice(last));
  return out;
}

function highlight(text, field) {
  if (!currentQuery) return hyphenateHtml(escapeDisplayHtml(text));
  // 不在搜索范围内的字段不做高亮，保持结果与筛选范围一致
  if (field && !searchScopes.has(field)) return hyphenateHtml(escapeDisplayHtml(text));
  if (searchOptions.fuzzy && !searchOptions.regex) {
    return hyphenateHtml(spansToHighlightedHtml(text, findFuzzySpans(text, currentQuery)));
  }
  if (currentSearchInvalid || !currentSearchRegex) return hyphenateHtml(escapeDisplayHtml(text));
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

// 社区译名与官方译名的字符级差异：
// mask 标记译名中在官方译名里找不到对应的字符；seams 记录官方译名中被删去字符所在的译名接缝位置
function diffMask(translation, official) {
  const a = Array.from(translation);
  const b = Array.from(official);
  const n = a.length;
  const m = b.length;
  const mask = new Array(n).fill(false);
  const seams = new Set();
  if (!n || !m) return { mask, seams };
  // 超长文本放弃逐字符比对，避免 O(n*m) 计算拖慢渲染
  if (n * m > 250000) return { mask, seams };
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
    else { seams.add(i); j++; }
  }
  for (; i < n; i++) mask[i] = true;
  for (; j < m; j++) seams.add(i);
  return { mask, seams };
}

// 社区译名文本：差异高亮与搜索高亮可叠加，差异部分仅在卡片聚焦时显色（样式控制）
function communityTextHtml(translation, official) {
  translation = trimEdgeNewlines(translation);
  official = official ? trimEdgeNewlines(official) : '';
  const diff = official ? diffMask(translation, official) : null;
  const mask = diff ? diff.mask : null;
  const seams = diff ? diff.seams : null;
  if (!mask || (!mask.includes(true) && !(seams && seams.size))) return highlight(translation, 'community');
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
  for (let i = 0; i <= chars.length; i++) {
    // 接缝紧邻差异高亮文字时不显示，避免与高亮文字挤在一起
    const atDiffEdge = (i > 0 && mask[i - 1]) || (i < chars.length && mask[i]);
    if (seams && seams.has(i) && !atDiffEdge) {
      flush();
      html += '<span class="diff-seam" aria-hidden="true"></span>';
    }
    if (i === chars.length) break;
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

// 基岩版官方数据：启动时与 Java 版并行加载，失败时保留缓存
function loadBedrockOfficialData() {
  if (officialBedrockLoaded) return Promise.resolve();
  if (officialBedrockLoadPromise) return officialBedrockLoadPromise;
  officialBedrockLoading = true;
  const cachedEn = readCache('bedrock_en_us');
  const cachedZh = readCache('bedrock_zh_cn');
  if (cachedEn) officialBedrockEnUsData = cachedEn || {};
  if (cachedZh) officialBedrockZhCnData = cachedZh || {};
  officialBedrockLoadPromise = Promise.allSettled([
    loadWithCache('bedrock_en_us', BEDROCK_EN_US_URLS, { retries: IS_LOCAL_PREVIEW ? 0 : 1 }),
    loadWithCache('bedrock_zh_cn', BEDROCK_ZH_CN_URLS, { retries: IS_LOCAL_PREVIEW ? 0 : 1 })
  ]).then(([enRes, zhRes]) => {
    if (enRes.status === 'fulfilled') officialBedrockEnUsData = enRes.value || {};
    if (zhRes.status === 'fulfilled') officialBedrockZhCnData = zhRes.value || {};
    officialBedrockLoaded = enRes.status === 'fulfilled' && zhRes.status === 'fulfilled';
    officialBedrockLoading = false;
    officialBedrockLoadPromise = null;
  });
  return officialBedrockLoadPromise;
}

// 下载页可用语言列表：从 data/languages.json 加载，失败时回退缓存
async function fetchLanguages() {
  try {
    const data = await loadWithCache('languages', LANGUAGES_URLS, { retries: IS_LOCAL_PREVIEW ? 0 : 1 });
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.languages) ? data.languages : null);
    if (list) downloadLanguages = list;
  } catch {}
  return downloadLanguages;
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
    entry.community.push({
      translation: sub.translation,
      downloads: 0,
      state: isOfficialTranslationText(sub.translation) ? undefined : sub.state
    });
  }

  localSubmissions = remaining;
  saveLocalSubmissions(remaining);
  return entries;
}

function renderData(enUs, zhCn, communityData) {
  officialEnUsData = enUs || {};
  officialZhCnData = zhCn || {};
  officialCommunityData = (communityData && communityData.community) || {};
  // 应用了自定义文件后，定时刷新只更新原始数据，不覆盖当前卡片
  if (customFileEntriesActive) return;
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
    fetchCommunity(),
    loadBedrockOfficialData()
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

const TRASH_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

// 四个原版文件（Java/基岩版英文原文与官方译名）中出现过的全部译文
let officialTranslationValues = null;
let officialTranslationRefs = null;

function getOfficialTranslationValues() {
  if (officialTranslationValues
      && officialTranslationRefs
      && officialTranslationRefs[0] === officialEnUsData
      && officialTranslationRefs[1] === officialZhCnData
      && officialTranslationRefs[2] === officialBedrockEnUsData
      && officialTranslationRefs[3] === officialBedrockZhCnData) {
    return officialTranslationValues;
  }
  const values = new Set();
  for (const data of [officialEnUsData, officialZhCnData, officialBedrockEnUsData, officialBedrockZhCnData]) {
    if (!data || typeof data !== 'object') continue;
    for (const key in data) {
      const value = data[key];
      if (typeof value === 'string' && value) values.add(value);
    }
  }
  officialTranslationValues = values;
  officialTranslationRefs = [officialEnUsData, officialZhCnData, officialBedrockEnUsData, officialBedrockZhCnData];
  return values;
}

function isOfficialTranslationText(text) {
  return typeof text === 'string' && text.length > 0 && getOfficialTranslationValues().has(text);
}

// 社区译名项 HTML：批量渲染时用字符串拼接，比逐个 createElement 快得多
function communityItemHtml(entryId, c, official, hideMeta = false) {
  const selected = selectedSet.has(itemKey(entryId, c.translation)) ? ' selected' : '';
  const isOfficialTranslation = isOfficialTranslationText(c.translation);
  let tagHtml = '';
  let dlCountHtml = '';
  if (!hideMeta) {
    if (isOfficialTranslation) {
      tagHtml = '<span class="tag tag-original">官方译名</span>';
    } else {
      const isPendingState = c.state === 'pending' || c.state === 'review';
      if (isPendingState) {
        const pending = c.state === 'pending';
        tagHtml = `<span class="tag ${pending ? 'tag-pending' : 'tag-review'}">${pending ? '待提交' : '待审核'}</span>`;
        if (pending) tagHtml += `<button type="button" class="del-btn file-action-btn" data-tip="删除" aria-label="删除">${TRASH_ICON_SVG}</button>`;
      }
      dlCountHtml = isPendingState ? '' : `<span class="dl-count">已下载 ${c.downloads || 0} 次</span>`;
    }
  }
  return `<div class="community-item px-box${selected}"`
    + ` data-entry-id="${escapeHtml(entryId)}" data-translation="${escapeHtml(c.translation)}">`
    + `<ore-checkbox class="check" tabindex="-1" aria-hidden="true"${selected ? ' checked' : ''}></ore-checkbox>`
    + `<span class="text">${communityTextHtml(c.translation, official || '')}</span>`
    + tagHtml
    + dlCountHtml
    + '</div>';
}

function buildCommunityItem(entryId, c) {
  const entry = findEntry(entryId);
  const wrap = document.createElement('div');
  wrap.innerHTML = communityItemHtml(entryId, c, entry ? entry.official : '', !!(entry && entry.isNonOriginalKey));
  return wrap.firstElementChild;
}

function buildEntry(e) {
  const li = document.createElement('li');
  li.className = 'entry px-box px-fold';
  li.dataset.entryId = e.id;

  const stateRank = c => (c.state === 'pending' ? 2 : c.state === 'review' ? 1 : 0);
  const community = (e.community || []).slice().sort((a, b) => stateRank(a) - stateRank(b) || (b.downloads || 0) - (a.downloads || 0));
  const draft = inputDrafts.get(e.id) || '';
  const fileBadge = (Array.isArray(e.fileLabels) ? e.fileLabels : [])
    .map(name => `<span class="key-file-badge" data-tip="${escapeHtml(name)}"><span class="key-file-badge-text">${escapeHtml(name)}</span></span>`)
    .join('');
  li.innerHTML = `
    <div class="entry-left">
      <div class="key">${fileBadge}${highlight(trimEdgeNewlines(e.id), 'key')}</div>
      <div class="source">${highlight(trimEdgeNewlines(e.source), 'source')}</div>
      <div class="official">${highlight(trimEdgeNewlines(e.official), 'official')}</div>
    </div>
    <div class="entry-right">
      <div class="choices">${community.map(c => communityItemHtml(e.id, c, e.official, !!e.isNonOriginalKey)).join('')}</div>
      <div class="submit-row">
        <span class="input-box px-box"><input type="text" class="new-translation" maxlength="2048" placeholder="输入新译名" enterkeyhint="done" value="${escapeHtml(draft)}"></span>
        <ore-button type="button" class="submit-own" color="secondary">确定</ore-button>
      </div>
    </div>`;
  return li;
}

// 计算过滤+排序后的条目（不触碰 DOM）
function computeFilteredEntries() {
  let entries = allEntries.slice();

  currentQuery = unescapeInputNewlines((document.getElementById('search-input').value || '').trim()).trim();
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

function setScrollPos(pos) {
  if (isNarrow()) document.getElementById('entries-section').scrollTop = pos;
  else window.scrollTo(0, pos);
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
      <div class="change-source">${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(entry.source)))}</div>
      <div class="change-arrow">${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(entry.official)))} → <strong>${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(translation)))}</strong></div>
    `;
    list.appendChild(li);
  }
}

function addPendingTranslation(entryId, translation) {
  const entry = findEntry(entryId);
  if (!entry) return;
  if (!entry.community) entry.community = [];
  const isOfficial = isOfficialTranslationText(translation);
  entry.community.push({ translation, downloads: 0, state: isOfficial ? undefined : 'pending' });

  if (!isOfficial && !localSubmissions.some(s => s.entry_id === entryId && s.translation === translation)) {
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
  const state = isOfficialTranslationText(translation) ? undefined : 'pending';
  const item = buildCommunityItem(entryId, { translation, downloads: 0, state });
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
  uploadedTranslationStates.delete(itemKey(entryId, translation));
  saveLocalSubmissions(localSubmissions);
  // 局部移除 DOM，避免全量重渲染导致滚动跳动
  const item = document.querySelector(`.community-item[data-entry-id="${entryId}"][data-translation="${CSS.escape(translation)}"]`);
  if (item) item.remove();
  updateSelectedCount();
}

function setReview(entryId, translation) {
  const c = findCommunity(entryId, translation);
  if (c) c.state = 'review';
  const key = itemKey(entryId, translation);
  if (uploadedTranslationStates.has(key)) uploadedTranslationStates.set(key, 'review');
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

// 跳转落点入场动画：仅做淡入，不改变位置，避免出现跳动感
function playJumpArrival(el) {
  if (!el || typeof el.animate !== 'function') return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.animate(
    [
      { opacity: 0.6 },
      { opacity: 1 }
    ],
    { duration: 220, easing: 'ease-out' }
  );
}

// 定位落点校正：连续多帧修正余差，布局稳定后再校验一次，全程暂停窗口重建避免定位被带偏
function settleJumpPosition(token, measure, onDone, onSettled) {
  let frames = 0;
  const finish = () => {
    if (token !== scrollJumpToken) return;
    jumpInProgress = false;
    if (onDone) onDone();
  };
  const settle = () => {
    if (token !== scrollJumpToken) return;
    const residual = measure();
    if (Math.abs(residual) <= 1 || frames++ >= 10) {
      if (onSettled) onSettled();
      setTimeout(() => {
        if (token !== scrollJumpToken) return;
        const late = measure();
        if (Math.abs(late) <= 1) { finish(); return; }
        scrollByPx(late);
        requestAnimationFrame(() => {
          if (token !== scrollJumpToken) return;
          const last = measure();
          if (Math.abs(last) > 1) scrollByPx(last);
          finish();
        });
      }, 140);
      return;
    }
    scrollByPx(residual);
    requestAnimationFrame(settle);
  };
  requestAnimationFrame(settle);
}

// 定位到指定条目：按索引挂载目标附近窗口 → 平滑滚动或立即定位 → 逐帧校正余差 → 高亮入场
function scrollToEntry(idx, flash = true) {
  const entry = filteredEntries[idx];
  if (!entry) return;
  const token = ++scrollJumpToken;
  jumpInProgress = true;
  const section = document.getElementById('entries-section');
  if (prefixDirty) rebuildPrefix();

  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  const end = Math.min(filteredEntries.length, start + WINDOW_SIZE);
  mountWindow(start, end);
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

  const delta = measure();
  // 目标窗口完整处于挂载范围内时平滑滚动过去，远距离跳转则直接定位后播放入场动画
  const viewH = isNarrow() ? section.clientHeight : window.innerHeight;
  const viewTop = viewportPosInList();
  const targetViewTop = viewTop + delta;
  const winStart = prefixOffsets[start] || 0;
  const winEnd = prefixOffsets[end] || winStart;
  const fullyMounted = viewTop >= winStart - 1 && targetViewTop >= winStart - 1
    && viewTop + viewH <= winEnd + 1 && targetViewTop + viewH <= winEnd + 1;
  const canSmoothScroll = Math.abs(delta) > 2 && Math.abs(delta) <= viewH * 2.5 && fullyMounted;

  const showArrival = () => {
    if (token !== scrollJumpToken) return;
    if (flash) {
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1200);
      playJumpArrival(el);
    }
  };

  const finishJump = () => {
    // 跳转落点稳定后记录「回到刚才位置」的重置基准
    if (backTopMode === 'back' && backTopAwaitingJump) {
      backTopAnchorPos = currentScrollPos();
      backTopAwaitingJump = false;
      updateBackTopButton();
    }
  };

  if (canSmoothScroll) {
    const startPos = currentScrollPos();
    const endPos = startPos + delta;
    const duration = Math.min(280, Math.max(140, Math.abs(delta) * 0.35));
    const t0 = performance.now();
    const step = (now) => {
      if (token !== scrollJumpToken) return;
      const progress = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setScrollPos(startPos + (endPos - startPos) * eased);
      if (progress < 1) requestAnimationFrame(step);
      else settleJumpPosition(token, measure, finishJump, showArrival);
    };
    requestAnimationFrame(step);
  } else {
    scrollByPx(delta);
    settleJumpPosition(token, measure, finishJump, showArrival);
  }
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
    rememberPositionForChangeJump();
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
  // 输入框内的 \n 转义写法还原为真实换行字符，导出 JSON 时再转义为 \n
  const val = unescapeInputNewlines(input.value.trim()).trim();
  if (!val) return;

  const entry = findEntry(entryId);
  if (entry.official === val || isOfficialTranslationText(val)) {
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
  let visibleH = target.view;
  if (NARROW_LAYOUT.matches) {
    listScrollbar.style.top = '';
    listScrollbar.style.bottom = '';
  } else {
    // 宽屏滚动条只覆盖顶栏与页脚之间的可见列表区域，避免压到顶栏和下拉菜单
    const header = document.getElementById('top-bar');
    const headerH = header ? Math.max(0, Math.ceil(header.getBoundingClientRect().bottom)) : 0;
    const footerH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--site-footer-h')) || 0;
    listScrollbar.style.top = headerH + 'px';
    listScrollbar.style.bottom = Math.ceil(footerH) + 'px';
    visibleH = Math.max(0, window.innerHeight - headerH - footerH);
  }
  const trackH = Math.max(0, visibleH - 16); // 上下各留 8px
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
scrollbarResizeObserver.observe(document.getElementById('top-bar'));
scrollbarResizeObserver.observe(document.body);
window.addEventListener('resize', () => requestAnimationFrame(updateListScrollbar));

// 列表上移 / 下移通用处理：重新排序后自动滚动使被点击项保持在原屏幕位置（头尾无法滚动时除外），
// 并用 FLIP 让交换与被滚动带动的条目平滑过渡
function reorderListWithMotion(listEl, itemSelector, dataKey, movedId, applyReorder) {
  if (!listEl) { applyReorder(); return; }
  const prevRects = new Map();
  let movedPrevRect = null;
  listEl.querySelectorAll(itemSelector).forEach(item => {
    const id = item.dataset[dataKey];
    const rect = item.getBoundingClientRect();
    prevRects.set(id, rect);
    if (id === movedId) movedPrevRect = rect;
  });
  applyReorder();
  const items = listEl.querySelectorAll(itemSelector);
  const movedItem = Array.from(items).find(item => item.dataset[dataKey] === movedId);
  if (movedItem && movedPrevRect) {
    const contentTop = movedItem.getBoundingClientRect().top + listEl.scrollTop;
    const desiredScroll = contentTop - movedPrevRect.top;
    const maxScroll = Math.max(0, listEl.scrollHeight - listEl.clientHeight);
    const clamped = Math.max(0, Math.min(maxScroll, desiredScroll));
    if (Math.abs(clamped - listEl.scrollTop) > 0.5) listEl.scrollTop = clamped;
  }
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  items.forEach(item => {
    const prev = prevRects.get(item.dataset[dataKey]);
    if (!prev || typeof item.animate !== 'function') return;
    const dy = prev.top - item.getBoundingClientRect().top;
    if (Math.abs(dy) < 1) return;
    item.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
      { duration: 180, easing: 'cubic-bezier(0.22, 0.9, 0.28, 1)' }
    );
  });
}

// 通用内部滚动容器自制滚动条：覆盖在容器右侧，不占布局宽度
// getRectEl 可选：定位基准元素（例如输入框横向偏移时会 transform，需改用未偏移的外层容器定位）
// getClipEl 可选：裁剪容器，滚动条位置与长度会限制在其可见范围内，避免超出滚动区
// getLengthEl 可选：高度基准容器；设置后滚动条长度始终按该容器高度计算，不随裁剪露出的多少变化
// appendToEl 可选：把滚动条挂载到指定滚动容器内部，使其随内容滚动并被容器自身裁剪，不超出目标元素范围
function createOverlayScrollbar(getScrollEl, scrollEls, contentEls, zIndex, extraClass = '', getRectEl = getScrollEl, getClipEl = null, getLengthEl = null, appendToEl = null) {
  const track = document.createElement('div');
  track.className = 'list-scrollbar overlay-scrollbar'
    + (extraClass ? ' ' + extraClass : '')
    + (appendToEl ? ' overlay-scrollbar--in-container' : '');
  track.setAttribute('aria-hidden', 'true');
  track.style.zIndex = String(zIndex);
  const thumb = document.createElement('div');
  thumb.className = 'list-scrollbar-thumb';
  track.appendChild(thumb);
  (appendToEl || document.body).appendChild(track);

  let drag = null;
  let rafId = 0;
  let lastTrackH = 0;

  function update() {
    const el = getScrollEl();
    if (!el) { track.classList.remove('active'); return; }
    const rectEl = getRectEl();
    const rect = (rectEl || el).getBoundingClientRect();
    const clipEl = getClipEl ? getClipEl() : null;
    const clipRect = clipEl ? clipEl.getBoundingClientRect() : null;
    const topEdge = clipRect ? Math.max(rect.top, clipRect.top) : rect.top;
    const bottomEdge = clipRect ? Math.min(rect.bottom, clipRect.bottom) : rect.bottom;
    const leftEdge = clipRect ? Math.max(rect.left, clipRect.left) : rect.left;
    const rightEdge = clipRect ? Math.min(rect.right, clipRect.right) : rect.right;
    const view = el.clientHeight;
    const total = el.scrollHeight;
    el.classList.toggle('is-scrollable', total > view + 4);
    const maxScroll = Math.max(0, total - view);
    const visibleH = Math.max(0, bottomEdge - topEdge);
    const lengthEl = getLengthEl ? getLengthEl() : null;
    // 长度基准模式：轨道长度只由内容视口与下载页高度决定，不随裁剪露出的高度改变
    const trackH = lengthEl
      ? Math.max(0, Math.min(view, lengthEl.clientHeight) - 16)
      : Math.max(0, Math.min(view, visibleH) - 16);
    const visible = view > 0 && rightEdge > leftEdge && bottomEdge > topEdge
      && (!lengthEl || visibleH >= 24)
      && bottomEdge > 0 && topEdge < window.innerHeight
      && rightEdge > 0 && leftEdge < window.innerWidth;
    if (!visible || total <= view + 4 || trackH < 40) {
      lastTrackH = 0;
      track.classList.remove('active');
      return;
    }
    lastTrackH = trackH;
    // 挂载在滚动容器内部时使用内容坐标，滚动条随内容滚动，位置始终贴合目标元素自身范围
    if (appendToEl) {
      const containerRect = appendToEl.getBoundingClientRect();
      track.style.top = (rect.top - containerRect.top + appendToEl.scrollTop) + 'px';
      track.style.left = (rect.right - containerRect.left + appendToEl.scrollLeft) + 'px';
      track.style.right = 'auto';
    } else {
      // 固定在视口时若被裁剪，将整条滚动条平移限制在可见区域内
      let topPos = topEdge;
      if (lengthEl && clipRect) {
        const minTop = clipRect.top;
        const maxTop = Math.max(minTop, clipRect.bottom - trackH - 16);
        topPos = Math.max(minTop, Math.min(rect.top, maxTop));
      }
      track.style.top = topPos + 'px';
      track.style.right = (window.innerWidth - rightEdge) + 'px';
    }
    track.classList.add('active');
    const thumbH = Math.min(trackH, Math.max(36, Math.round(trackH * view / total)));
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
    const trackH = lastTrackH || Math.max(0, el.clientHeight - 16);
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
  return { update, schedule };
}

const changesScrollEl = document.getElementById('changes-scroll');
const changesListEl = document.getElementById('changes-list');
const submitModalListEl = document.getElementById('submit-modal-list');
if (changesScrollEl) {
  createOverlayScrollbar(
    () => changesScrollEl,
    [changesScrollEl],
    [changesListEl || changesScrollEl],
    45,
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
  placeTopLinks(); // 图标组在窄屏悬浮于页脚上方，宽屏回到顶栏原位
  scheduleBrandFit(); // 按新宽度重新判断是否隐藏品牌文字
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

// 所有单行输入框统一换行转换：多行粘贴时把换行转为可见的 \n 转义并忽略首尾换行，避免被浏览器替换成空格
const SINGLE_LINE_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email']);
function isSingleLineTextInput(el) {
  return el instanceof HTMLInputElement && SINGLE_LINE_INPUT_TYPES.has(el.type);
}
document.addEventListener('paste', (e) => {
  const input = e.target;
  if (!isSingleLineTextInput(input) || !e.clipboardData) return;
  const text = e.clipboardData.getData('text/plain');
  if (!text || !/[\r\n]/.test(text)) return;
  e.preventDefault();
  const escaped = escapeInputNewlines(text);
  if (!escaped) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(escaped, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

// 所有单行输入框统一支持 Shift+Enter 输入换行转义 \n（不触发提交、确认或搜索等默认 Enter 行为）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.isComposing || e.keyCode === 229) return;
  const input = e.target;
  if (!isSingleLineTextInput(input)) return;
  e.preventDefault();
  e.stopPropagation();
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText('\\n', start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}, true);

// 新译名输入框按 Enter 相当于点击确定（输入法组合中的 Enter 用于选词，不提交）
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

// 点击复选框所在行的文字区域时同样切换勾选
document.addEventListener('click', (e) => {
  const option = e.target.closest?.('.ms-option');
  if (!option || e.target.closest('ore-checkbox')) return;
  const box = option.querySelector('ore-checkbox');
  if (box && !box.disabled) box.click();
});

// 共用一套展开/收起与选中逻辑：.ms 为多选（复选框），.cs 为单选（OreUI Radio Group）
function setupDropdown(root) {
  const isMulti = root.classList.contains('ms');
  const trigger = root.querySelector(isMulti ? '.ms-trigger' : '.cs-trigger');
  const menu = root.querySelector(isMulti ? '.ms-menu' : '.cs-menu');
  const valueEl = isMulti ? null : root.querySelector('.cs-value');
  const searchInput = isMulti ? document.getElementById('search-input') : null;
  const radioGroup = isMulti ? null : menu.querySelector('ore-radio-group');
  const radios = isMulti ? [] : Array.from(menu.querySelectorAll('ore-radio'));
  const boxes = isMulti ? Array.from(menu.querySelectorAll('ore-checkbox')) : [];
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
    if (radioGroup) radioGroup.value = current;
    const radio = radios.find(r => r.value === current);
    valueEl.textContent = radio ? radio.textContent.trim() : current;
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
      if (!box.matches('ore-checkbox')) return;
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
      if (!(e.target instanceof Element) || !e.target.closest('ore-radio')) return;
      setOpen(false);
    });
    menu.addEventListener('change', (e) => {
      const radio = e.target;
      if (!(radio instanceof Element) || !radio.matches('ore-radio')) return;
      if (radio.value === root.value) return;
      root.value = radio.value;
      root.dataset.value = radio.value;
      renderValue();
      root.dispatchEvent(new Event('change'));
    });
  }

  dropdownClosers.set(root, () => setOpen(false));
  renderValue();
  return root;
}

// 搜索设置齿轮菜单：前三项自由开关，正则表达式启用时禁用前三项
function setupSearchOptions(root) {
  const trigger = root.querySelector('.so-trigger');
  const menu = root.querySelector('.so-menu');
  const boxes = Array.from(menu.querySelectorAll('ore-checkbox'));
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
    if (!box.matches('ore-checkbox') || box.disabled) return;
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
      `<div class="cs-option sh-item" role="option" aria-selected="false" data-query="${escapeHtml(x)}">`
      + `<button type="button" class="sh-pick"><span class="sh-text">${highlight(x)}</span></button>`
      + `<button type="button" class="sh-del file-action-btn" aria-label="删除搜索历史" data-tip="删除">${TRASH_ICON_SVG}</button>`
      + '</div>'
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
  // 历史项点击统一入口：鼠标 click 与触屏 pointerup 共用
  function applyItem(item, isDelete) {
    if (!item) return;
    if (isDelete) {
      const q = item.dataset.query || '';
      if (!q) return;
      const scrollTop = list.scrollTop;
      searchHistory = searchHistory.filter(x => x !== q);
      saveSearchHistory();
      render();
      if (document.activeElement !== input) input.focus({ preventScroll: true });
      list.scrollTop = scrollTop;
      return;
    }
    const q = item.dataset.query || '';
    input.value = q;
    addSearchHistory(q);
    input.focus();
    applyFilters();
    close();
  }

  // 触摸历史项时的待确认点击；抬手位移超过阈值或触摸被取消则视为滚动，不触发点击
  let touchPick = null;
  let pendingBlurValue = null;
  let suppressBlurUntil = 0;
  let suppressClickUntil = 0;

  function flushPendingBlur() {
    if (pendingBlurValue === null) return;
    const value = pendingBlurValue;
    pendingBlurValue = null;
    addSearchHistory(value);
  }

  input.addEventListener('blur', () => {
    // iOS Safari 中 pointerdown 上 preventDefault 无法阻止输入框失焦：
    // 失焦时若正按住历史项，暂不关闭列表，待抬手后按点击处理
    if (touchPick) {
      pendingBlurValue = input.value;
      return;
    }
    // 触屏抬起后的默认失焦晚于点击处理，忽略以免把刚渲染的结果列表关闭
    if (performance.now() < suppressBlurUntil) return;
    addSearchHistory(input.value);
    close();
  });

  // 阻止点击历史项时输入框失焦，保证鼠标点击事件正常触发
  root.addEventListener('pointerdown', (e) => {
    const item = e.target.closest('.sh-item');
    if (!item) return;
    e.preventDefault();
    if (e.pointerType !== 'touch') return;
    touchPick = {
      item,
      isDelete: !!e.target.closest('.sh-del'),
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY
    };
  });

  // 触屏点击改为在抬手时直接处理：失焦关闭列表或 pointerdown 被取消默认行为后，
  // iOS Safari 可能不再派发 click，导致点击历史项无效果
  document.addEventListener('pointermove', (e) => {
    if (!touchPick || e.pointerId !== touchPick.pointerId) return;
    if (Math.abs(e.clientX - touchPick.x) > 8 || Math.abs(e.clientY - touchPick.y) > 8) {
      touchPick = null;
      flushPendingBlur();
    }
  }, { passive: true, capture: true });

  document.addEventListener('pointercancel', (e) => {
    if (!touchPick || e.pointerId !== touchPick.pointerId) return;
    touchPick = null;
    flushPendingBlur();
  }, true);

  document.addEventListener('pointerup', (e) => {
    if (!touchPick || e.pointerId !== touchPick.pointerId) return;
    const pick = touchPick;
    touchPick = null;
    if (Math.abs(e.clientX - pick.x) > 8 || Math.abs(e.clientY - pick.y) > 8) {
      flushPendingBlur();
      return;
    }
    // 选中历史项时不再把失焦前的半截输入记入历史
    pendingBlurValue = null;
    suppressBlurUntil = performance.now() + 350;
    suppressClickUntil = performance.now() + 350;
    applyItem(pick.item, pick.isDelete);
  }, true);

  root.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) return;
    const delBtn = e.target.closest('.sh-del');
    if (delBtn) {
      applyItem(delBtn.closest('.sh-item'), true);
      return;
    }
    const item = e.target.closest('.sh-item');
    if (!item) return;
    applyItem(item, false);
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
    const source = Object.prototype.hasOwnProperty.call(officialEnUsData, entryId) ? officialEnUsData[entryId] : '';
    const official = Object.prototype.hasOwnProperty.call(officialZhCnData, entryId) ? officialZhCnData[entryId] : '';
    const li = document.createElement('li');
    li.className = 'change-item submit-preview-item px-box';
    li.innerHTML = `
      <div class="change-source">${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(source)))}</div>
      <div class="change-arrow">${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(official)))} → ${translations.map(t => `<strong>${hyphenateHtml(escapeDisplayHtml(trimEdgeNewlines(t)))}</strong>`).join(' / ')}</div>
    `;
    list.appendChild(li);
  }
  list.hidden = pending.length === 0;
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
    function onConfirm() {
      // 只在点击确定时检测是否存在待提交译名
      if (!pending.length) { showToast('没有待提交的译名', 'info'); return; }
      cleanup();
      resolve(true);
    }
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

// ---------- 通用代码编辑组件（可复用：行号 / JSON 高亮 / 当前行 / 滚动同步 / 工具栏） ----------
const JSON_CODE_TOKEN_RE = /("(?:\\.|[^"\\])*")([ \t]*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b|([{}\[\],:])/g;

// 容错 JSON 词法分析：保留字符串原始内容（不展开 \uXXXX），同时收集非法片段位置
function tokenizeJsonCode(text) {
  const tokens = [];
  const errors = [];
  const len = text.length;
  const isDigit = c => c >= 48 && c <= 57;
  const isWordChar = c => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) { i++; continue; }
    if (code === 34) {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          if (i + 1 >= len) { i++; break; }
          i += 2;
          continue;
        }
        if (c === 34) { i++; closed = true; break; }
        if (c === 10 || c === 13) break;
        i++;
      }
      tokens.push({ type: 'string', value: text.slice(start, i), start, end: i, closed });
      if (!closed) errors.push({ index: start, end: i, message: '字符串缺少结束引号 "' });
      continue;
    }
    if (code === 123 || code === 125 || code === 91 || code === 93 || code === 58 || code === 44) {
      tokens.push({ type: text[i], value: text[i], start: i, end: i + 1 });
      i++;
      continue;
    }
    if (code === 45 || isDigit(code)) {
      const start = i;
      if (code === 45) i++;
      let valid = false;
      if (i < len && text.charCodeAt(i) === 48) {
        i++;
        valid = true;
      } else {
        const digitsStart = i;
        while (i < len && isDigit(text.charCodeAt(i))) i++;
        if (i > digitsStart) valid = true;
      }
      if (valid) {
        if (i < len && text.charCodeAt(i) === 46) {
          const dotPos = i;
          i++;
          const fracStart = i;
          while (i < len && isDigit(text.charCodeAt(i))) i++;
          if (i === fracStart) i = dotPos;
        }
        if (i < len && (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69)) {
          const expPos = i;
          i++;
          if (i < len && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i++;
          const expStart = i;
          while (i < len && isDigit(text.charCodeAt(i))) i++;
          if (i === expStart) i = expPos;
        }
        tokens.push({ type: 'number', value: text.slice(start, i), start, end: i });
        continue;
      }
      errors.push({ index: start, end: start + 1, message: '无效的数字' });
      tokens.push({ type: 'raw', value: text[start], start, end: start + 1 });
      i = start + 1;
      continue;
    }
    const literalLen = (code === 116 && text.startsWith('true', i)) ? 4
      : (code === 102 && text.startsWith('false', i)) ? 5
      : (code === 110 && text.startsWith('null', i)) ? 4 : 0;
    if (literalLen && !isWordChar(text.charCodeAt(i + literalLen))) {
      tokens.push({ type: 'literal', value: text.slice(i, i + literalLen), start: i, end: i + literalLen });
      i += literalLen;
      continue;
    }
    const ch = text[i];
    const fullwidth = '“”‘’：，｛｝［］；、';
    const hint = fullwidth.includes(ch) ? '（请改用英文半角符号）' : '';
    errors.push({ index: i, end: i + 1, message: `无法识别的字符 "${ch}"${hint}` });
    tokens.push({ type: 'raw', value: ch, start: i, end: i + 1 });
    i++;
  }
  return { tokens, errors };
}

function validateJsonTokens(tokens) {
  const errors = [];
  let pos = 0;
  const endIndex = tokens.length ? tokens[tokens.length - 1].end : 0;
  const addError = (tok, message) => errors.push({
    index: tok ? tok.start : endIndex,
    end: tok ? tok.end : endIndex,
    message
  });
  const missingClose = ch => errors.push({ index: endIndex, end: endIndex, message: `缺少结束的 "${ch}"` });

  function parseValue() {
    const tok = tokens[pos];
    if (!tok) { errors.push({ index: endIndex, end: endIndex, message: '缺少值' }); return; }
    if (tok.type === '{') { parseObject(); return; }
    if (tok.type === '[') { parseArray(); return; }
    if (tok.type === 'string' || tok.type === 'number' || tok.type === 'literal') { pos++; return; }
    if (tok.type === '}' || tok.type === ']' || tok.type === ',' || tok.type === ':') {
      addError(tok, '缺少值');
      return;
    }
    addError(tok, `意外的 "${tok.value}"`);
    pos++;
  }

  function parseObject() {
    pos++; // {
    const first = tokens[pos];
    if (!first) { missingClose('}'); return; }
    if (first.type === '}') { pos++; return; }
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === '}') { pos++; return; }
      if (tok.type === ',') { addError(tok, '多余的逗号'); pos++; continue; }
      if (tok.type !== 'string') { addError(tok, '对象的键必须用双引号包裹'); pos++; continue; }
      const keyTok = tok;
      pos++;
      const colon = tokens[pos];
      if (colon && colon.type === ':') {
        pos++;
        parseValue();
      } else {
        addError(keyTok, '键后缺少冒号 ":"');
      }
      const next = tokens[pos];
      if (!next) { missingClose('}'); return; }
      if (next.type === ',') {
        pos++;
        const afterComma = tokens[pos];
        if (!afterComma) { missingClose('}'); return; }
        if (afterComma.type === '}') { addError(next, '多余的逗号'); pos++; return; }
        continue;
      }
      if (next.type === '}') { pos++; return; }
      addError(next, '上一项后缺少逗号 ","');
    }
    missingClose('}');
  }

  function parseArray() {
    pos++; // [
    const first = tokens[pos];
    if (!first) { missingClose(']'); return; }
    if (first.type === ']') { pos++; return; }
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === ']') { pos++; return; }
      if (tok.type === ',') { addError(tok, '多余的逗号'); pos++; continue; }
      if (tok.type === '}' || tok.type === ':') { addError(tok, `意外的 "${tok.value}"`); pos++; continue; }
      parseValue();
      const next = tokens[pos];
      if (!next) { missingClose(']'); return; }
      if (next.type === ',') {
        pos++;
        const afterComma = tokens[pos];
        if (!afterComma) { missingClose(']'); return; }
        if (afterComma.type === ']') { addError(next, '多余的逗号'); pos++; return; }
        continue;
      }
      if (next.type === ']') { pos++; return; }
      addError(next, '上一项后缺少逗号 ","');
    }
    missingClose(']');
  }

  if (tokens.length) {
    parseValue();
    if (pos < tokens.length) addError(tokens[pos], `存在多余内容 "${tokens[pos].value}"`);
  }
  return errors;
}

// 基于词法 token 的容错整理：保留字符串原始转义，存在语法错误时也能整理已识别的部分
// 使用分块数组拼接代替字符串反复拼接与正则回扫，避免大文件时退化为 O(n²)
function formatJsonTokens(tokens) {
  if (!tokens.length) return '';
  const chunks = [];
  let indent = 0;
  const indentCache = [''];
  const getIndent = level => {
    while (indentCache.length <= level) indentCache.push(indentCache[indentCache.length - 1] + '  ');
    return indentCache[level];
  };
  const endsWithNewline = () => {
    for (let i = chunks.length - 1; i >= 0; i--) {
      const chunk = chunks[i];
      if (chunk) return chunk[chunk.length - 1] === '\n';
    }
    return false;
  };
  const endsWithSpace = () => {
    for (let i = chunks.length - 1; i >= 0; i--) {
      const chunk = chunks[i];
      if (chunk) {
        const last = chunk[chunk.length - 1];
        return last === ' ' || last === '\t';
      }
    }
    return false;
  };
  const trimEndSpaces = () => {
    while (chunks.length) {
      const last = chunks[chunks.length - 1];
      let end = last.length;
      while (end > 0 && (last[end - 1] === ' ' || last[end - 1] === '\t')) end--;
      if (end === last.length) break;
      if (end === 0) { chunks.pop(); continue; }
      chunks[chunks.length - 1] = last.slice(0, end);
      break;
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (tok.type === '{' || tok.type === '[') {
      chunks.push(tok.value);
      const empty = next && ((tok.type === '{' && next.type === '}') || (tok.type === '[' && next.type === ']'));
      if (!empty) {
        indent++;
        chunks.push('\n', getIndent(indent));
      }
    } else if (tok.type === '}' || tok.type === ']') {
      const empty = prev && ((tok.type === '}' && prev.type === '{') || (tok.type === ']' && prev.type === '['));
      trimEndSpaces();
      if (!empty) {
        indent = Math.max(0, indent - 1);
        if (chunks.length && !endsWithNewline()) chunks.push('\n');
        chunks.push(getIndent(indent));
      }
      chunks.push(tok.value);
    } else if (tok.type === ',') {
      trimEndSpaces();
      chunks.push(',\n', getIndent(indent));
    } else if (tok.type === ':') {
      trimEndSpaces();
      chunks.push(': ');
    } else {
      if (prev && (prev.type === 'string' || prev.type === 'number' || prev.type === 'literal'
        || prev.type === '}' || prev.type === ']')
        && chunks.length && !endsWithNewline() && !endsWithSpace()) {
        chunks.push(' ');
      }
      chunks.push(tok.value);
    }
  }
  return chunks.join('').replace(/[ \t]+$/gm, '').trim();
}

function formatJsonCode(text) {
  return formatJsonTokens(tokenizeJsonCode(text).tokens);
}

function analyzeJsonCode(text) {
  const { tokens, errors: tokenErrors } = tokenizeJsonCode(text);
  const errors = tokenErrors.concat(validateJsonTokens(tokens));
  errors.sort((a, b) => a.index - b.index || (a.end - a.start) - (b.end - b.start));
  return { tokens, errors };
}

function getLineColumnPosition(text, index) {
  const clamped = Math.max(0, Math.min(index, text.length));
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastBreak = i;
    }
  }
  return { line, column: clamped - lastBreak };
}

function extractJsonErrorIndex(message, text) {
  const msg = String(message || '');
  const posMatch = msg.match(/position\s+(\d+)/i);
  if (posMatch) return Math.max(0, Math.min(Number(posMatch[1]), text.length));
  const lcMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lcMatch) {
    const targetLine = Number(lcMatch[1]);
    const targetCol = Number(lcMatch[2]);
    const lines = text.split('\n');
    let idx = 0;
    for (let i = 0; i < targetLine - 1 && i < lines.length; i++) idx += lines[i].length + 1;
    return Math.min(text.length, idx + Math.max(0, targetCol - 1));
  }
  return 0;
}

// Unicode 解码：只处理字符串 token 内的转义，不改变其余源码结构
function decodeUnicodeInStringToken(tok) {
  const raw = tok.value;
  if (!raw.startsWith('"')) return raw;
  const inner = tok.closed ? raw.slice(1, -1) : raw.slice(1);
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') { out += ch; continue; }
    if (i + 1 >= inner.length) { out += ch; continue; }
    const next = inner[i + 1];
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(inner.slice(i + 2, i + 6))) {
      const code = parseInt(inner.slice(i + 2, i + 6), 16);
      if (code < 0x20) {
        out += inner.slice(i, i + 6);
      } else {
        const decoded = String.fromCharCode(code);
        if (decoded === '"') out += '\\"';
        else if (decoded === '\\') out += '\\\\';
        else out += decoded;
      }
      i += 5;
      continue;
    }
    out += ch + next;
    i++;
  }
  return '"' + out + (tok.closed ? '"' : '');
}

function decodeUnicodeInJsonCode(text) {
  const { tokens } = tokenizeJsonCode(text);
  let result = '';
  let last = 0;
  for (const tok of tokens) {
    if (tok.type !== 'string') continue;
    result += text.slice(last, tok.start) + decodeUnicodeInStringToken(tok);
    last = tok.end;
  }
  result += text.slice(last);
  return result;
}

function highlightCodeLine(line, language, errStart = -1, errEnd = -1) {
  const segments = [];
  if (language !== 'json') {
    segments.push({ text: line, cls: '' });
  } else {
    let last = 0;
    let match;
    JSON_CODE_TOKEN_RE.lastIndex = 0;
    while ((match = JSON_CODE_TOKEN_RE.exec(line))) {
      if (match.index > last) segments.push({ text: line.slice(last, match.index), cls: '' });
      if (match[1] !== undefined) {
        if (match[2] !== undefined) {
          segments.push({ text: match[1], cls: 'tok-key' });
          const colonIndex = match[2].indexOf(':');
          if (colonIndex > 0) segments.push({ text: match[2].slice(0, colonIndex), cls: '' });
          segments.push({ text: ':', cls: 'tok-punct' });
        } else {
          segments.push({ text: match[1], cls: 'tok-string' });
        }
      } else if (match[3] !== undefined) {
        segments.push({ text: match[3], cls: 'tok-number' });
      } else if (match[4] !== undefined) {
        segments.push({ text: match[4], cls: 'tok-literal' });
      } else if (match[5] !== undefined) {
        segments.push({ text: match[5], cls: 'tok-punct' });
      }
      last = JSON_CODE_TOKEN_RE.lastIndex;
    }
    if (last < line.length) segments.push({ text: line.slice(last), cls: '' });
  }
  let html = '';
  let col = 0;
  for (const seg of segments) {
    const segStart = col;
    const segEnd = col + seg.text.length;
    col = segEnd;
    const hasError = errStart >= 0 && errEnd > segStart && errStart < segEnd;
    if (!hasError) {
      html += seg.cls ? `<span class="${seg.cls}">${escapeHtml(seg.text)}</span>` : escapeHtml(seg.text);
      continue;
    }
    const relStart = Math.max(0, Math.min(seg.text.length, errStart - segStart));
    const relEnd = Math.max(relStart, Math.min(seg.text.length, errEnd - segStart));
    const parts = [
      { text: seg.text.slice(0, relStart), cls: seg.cls },
      { text: seg.text.slice(relStart, relEnd), cls: seg.cls ? `${seg.cls} tok-error` : 'tok-error' },
      { text: seg.text.slice(relEnd), cls: seg.cls }
    ];
    for (const part of parts) {
      if (!part.text) continue;
      html += part.cls ? `<span class="${part.cls}">${escapeHtml(part.text)}</span>` : escapeHtml(part.text);
    }
  }
  return html;
}

const CODE_EDITOR_WINDOW_OVERSCAN = 8;
const CODE_EDITOR_LINE_PROBE_LINES = 512;

// 缓存编辑器内部节点引用，避免滚动 / 刷新时反复查询 DOM
function getCodeEditorEls(textarea) {
  const editor = textarea.closest('.code-editor');
  if (!editor) return null;
  let els = textarea._codeEls;
  if (!els || els.editor !== editor) {
    els = textarea._codeEls = {
      editor,
      mainEl: editor.querySelector('.code-editor-main'),
      highlightEl: editor.querySelector('.code-editor-highlight'),
      codeEl: editor.querySelector('.code-editor-highlight code'),
      gutterInner: editor.querySelector('.code-editor-gutter-inner'),
      activeLineEl: editor.querySelector('.code-editor-active-line'),
      errorLineEl: editor.querySelector('.code-editor-error-line'),
      gutterActiveEl: editor.querySelector('.code-editor-gutter-active'),
      gutterErrorEl: editor.querySelector('.code-editor-gutter-error')
    };
  }
  return els;
}

// 读取实际排版行高并同步给 CSS 变量，避免行号较大时 1.55em 与浏览器取整行高产生偏差累积
// 仅在刷新 / 尺寸变化时调用，滚动热路径直接复用缓存值
function measureCodeEditorLineHeight(textarea) {
  const els = getCodeEditorEls(textarea);
  if (!els) return textarea._codeLineHeight || 20;
  const editor = els.editor;
  let lh = NaN;
  // 用固定多行探针的整体高度反推浏览器实际使用的行高，规避计算样式序列化精度不足
  let probe = els.lineProbe;
  if (!probe) {
    probe = document.createElement('div');
    probe.className = 'code-editor-line-probe';
    probe.setAttribute('aria-hidden', 'true');
    probe.textContent = new Array(CODE_EDITOR_LINE_PROBE_LINES).fill('0').join('\n');
    editor.appendChild(probe);
    els.lineProbe = probe;
  }
  const probeHeight = probe.getBoundingClientRect().height;
  if (probeHeight > 0) {
    const measured = probeHeight / CODE_EDITOR_LINE_PROBE_LINES;
    if (Number.isFinite(measured) && measured > 0) lh = measured;
  }
  if (els.highlightEl) {
    const cs = getComputedStyle(els.highlightEl);
    if (!(lh > 0)) lh = parseFloat(cs.lineHeight);
    const pt = parseFloat(cs.paddingTop);
    if (Number.isFinite(pt)) textarea._codePadTop = pt;
  }
  if (Number.isFinite(lh) && lh > 0) {
    textarea._codeLineHeight = lh;
    if (editor._codeLineHeightApplied !== lh) {
      editor._codeLineHeightApplied = lh;
      editor.style.setProperty('--code-line-h', `${lh}px`);
    }
  }
  return textarea._codeLineHeight || 20;
}

function applyCodeEditorIndicatorPositions(textarea, scrollTop) {
  const els = getCodeEditorEls(textarea);
  if (!els) return;
  const padTop = textarea._codePadTop || 0;
  const lineHeight = textarea._codeLineHeight || 0;
  const activeY = padTop + (textarea._codeActiveLine || 0) * lineHeight - scrollTop;
  const errorY = padTop + (textarea._codeErrorLine || 0) * lineHeight - scrollTop;
  if (textarea._codeIndicatorActiveY === activeY && textarea._codeIndicatorErrorY === errorY) return;
  textarea._codeIndicatorActiveY = activeY;
  textarea._codeIndicatorErrorY = errorY;
  if (els.gutterActiveEl) els.gutterActiveEl.style.transform = `translateY(${activeY}px)`;
  if (els.activeLineEl) els.activeLineEl.style.transform = `translateY(${activeY}px)`;
  if (els.gutterErrorEl) els.gutterErrorEl.style.transform = `translateY(${errorY}px)`;
  if (els.errorLineEl) els.errorLineEl.style.transform = `translateY(${errorY}px)`;
}

function getCodeEditorWindowRange(textarea, lineCount) {
  const lineHeight = textarea._codeLineHeight || measureCodeEditorLineHeight(textarea);
  const padTop = textarea._codePadTop || 0;
  const viewH = textarea.clientHeight || 480;
  const scrollTop = textarea.scrollTop || 0;
  const safeLineCount = Math.max(1, lineCount);
  const first = Math.min(safeLineCount - 1, Math.max(0, Math.floor((scrollTop - padTop) / lineHeight)));
  const visibleCount = Math.ceil(viewH / lineHeight) + 2;
  const start = Math.min(safeLineCount, Math.max(0, first - CODE_EDITOR_WINDOW_OVERSCAN));
  const end = Math.max(start, Math.min(safeLineCount, first + visibleCount + CODE_EDITOR_WINDOW_OVERSCAN));
  return { start, end, lineHeight };
}

// 用行首偏移数组代替全文 split，减少每次输入时的字符串与数组分配
function buildCodeLineStarts(value) {
  const starts = [0];
  if (!value) return starts;
  let pos = -1;
  while ((pos = value.indexOf('\n', pos + 1)) !== -1) starts.push(pos + 1);
  return starts;
}

function getCodeEditorLine(value, starts, lineCount, idx) {
  const lineStart = starts[idx];
  const lineEnd = idx + 1 < lineCount ? starts[idx + 1] - 1 : value.length;
  return value.slice(lineStart, lineEnd);
}

// 仅渲染视口附近的行，避免大 JSON 在加载 / 整理 / 输入时生成成千上万个节点
function renderCodeEditorHighlightWindow(textarea, force = false) {
  const els = getCodeEditorEls(textarea);
  if (!els) return;
  const editor = els.editor;
  const codeEl = els.codeEl;
  if (!codeEl) return;
  const value = textarea.value;
  const starts = textarea._codeLineStarts || (textarea._codeLineStarts = buildCodeLineStarts(value));
  const lineCount = starts.length;
  const language = editor.dataset.language || 'json';
  const { start, end } = getCodeEditorWindowRange(textarea, lineCount);
  const errorInfo = textarea._codeErrorInfo || null;
  const errorLine = errorInfo ? errorInfo.line : -1;
  const errorSig = textarea._codeErrorSig || '';
  const windowChanged = force
    || textarea._codeWindowRenderValue !== value
    || textarea._codeWindowErrorSig !== errorSig
    || textarea._codeWindowStart !== start
    || textarea._codeWindowEnd !== end;
  if (!windowChanged) return;
  // 行号层同样只渲染视口附近的行，避免大 JSON 生成超长文本节点
  if (els.gutterInner
    && (textarea._codeGutterStart !== start || textarea._codeGutterEnd !== end || textarea._codeGutterTotal !== lineCount)) {
    const gutterLines = new Array(Math.max(0, end - start));
    for (let idx = start; idx < end; idx++) gutterLines[idx - start] = String(idx + 1);
    els.gutterInner.textContent = gutterLines.join('\n');
    textarea._codeGutterStart = start;
    textarea._codeGutterEnd = end;
    textarea._codeGutterTotal = lineCount;
  }
  const htmlLines = new Array(Math.max(0, end - start));
  for (let idx = start; idx < end; idx++) {
    const line = getCodeEditorLine(value, starts, lineCount, idx);
    if (idx !== errorLine) {
      htmlLines[idx - start] = highlightCodeLine(line, language);
    } else if (errorInfo.startCol >= line.length) {
      htmlLines[idx - start] = highlightCodeLine(line, language) + '<span class="tok-error tok-error-eof">&nbsp;</span>';
    } else {
      htmlLines[idx - start] = highlightCodeLine(line, language, errorInfo.startCol, errorInfo.endCol);
    }
  }
  codeEl.innerHTML = htmlLines.join('\n');
  textarea._codeWindowRenderValue = value;
  textarea._codeWindowErrorSig = errorSig;
  textarea._codeWindowStart = start;
  textarea._codeWindowEnd = end;
}

// ---------- 代码编辑框撤销历史 ----------
const CODE_EDITOR_UNDO_LIMIT = 50;
const CODE_EDITOR_UNDO_MAX_CHARS = 4_000_000;
const CODE_EDITOR_UNDO_COALESCE_MS = 900;

function updateCodeEditorUndoButton(editor) {
  if (!editor) return;
  const btn = editor.querySelector('.code-editor-btn[data-code-action="undo"]');
  if (btn) btn.disabled = !(editor._undoStack && editor._undoStack.length > 0);
}

function pushCodeEditorUndoSnapshot(editor) {
  const textarea = editor?.querySelector('textarea');
  if (!textarea) return;
  if (!editor._undoStack) editor._undoStack = [];
  const snap = {
    value: textarea.value,
    selectionStart: textarea.selectionStart,
    selectionEnd: textarea.selectionEnd,
    scrollTop: textarea.scrollTop,
    scrollLeft: textarea.scrollLeft,
    extraX: textarea._codeExtraX || 0
  };
  editor._undoStack.push(snap);
  editor._undoChars = (editor._undoChars || 0) + snap.value.length;
  while (editor._undoStack.length > CODE_EDITOR_UNDO_LIMIT) {
    const removed = editor._undoStack.shift();
    editor._undoChars -= removed.value.length;
  }
  while (editor._undoStack.length > 1 && editor._undoChars > CODE_EDITOR_UNDO_MAX_CHARS) {
    const removed = editor._undoStack.shift();
    editor._undoChars -= removed.value.length;
  }
  updateCodeEditorUndoButton(editor);
}

// 程序化修改前记录一次撤销点
function recordCodeEditorUndo(editor) {
  if (!editor) return;
  const textarea = editor.querySelector('textarea');
  if (textarea && textarea._undoApplying) return;
  pushCodeEditorUndoSnapshot(editor);
  editor._undoLastGroup = '';
  editor._undoLastTime = 0;
}

function resetCodeEditorUndo(editor) {
  if (!editor) return;
  editor._undoStack = [];
  editor._undoChars = 0;
  editor._undoLastGroup = '';
  editor._undoLastTime = 0;
  updateCodeEditorUndoButton(editor);
}

function resetCodeEditorHorizontalOffset(textarea) {
  if (!textarea) return;
  textarea._codeExtraX = 0;
  textarea._codeAppliedExtraX = 0;
  textarea.style.transform = '';
  textarea.scrollLeft = 0;
}

function undoCodeEditor(editor) {
  const textarea = editor?.querySelector('textarea');
  const stack = editor?._undoStack;
  if (!textarea || !stack || !stack.length) return false;
  const snap = stack.pop();
  editor._undoChars = Math.max(0, (editor._undoChars || 0) - snap.value.length);
  editor._undoApplying = true;
  editor._undoLastGroup = '';
  editor._undoLastTime = 0;
  hideCodeCompletion();
  textarea.value = snap.value;
  textarea._codeExtraX = snap.extraX || 0;
  textarea._codeAppliedExtraX = NaN;
  textarea.setSelectionRange(snap.selectionStart, snap.selectionEnd);
  textarea.scrollTop = snap.scrollTop;
  textarea.scrollLeft = snap.scrollLeft;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  editor._undoApplying = false;
  updateCodeEditorUndoButton(editor);
  refreshCodeEditor(textarea);
  textarea.focus({ preventScroll: true });
  return true;
}

function syncCodeEditorScroll(textarea) {
  const els = getCodeEditorEls(textarea);
  if (!els) return;
  const scrollTop = textarea.scrollTop;
  const extraX = textarea._codeExtraX || 0;
  const scrollLeft = textarea.scrollLeft + extraX;
  if (textarea._codeAppliedExtraX !== extraX) {
    textarea._codeAppliedExtraX = extraX;
    textarea.style.transform = extraX > 0.5 ? `translateX(${-extraX}px)` : '';
  }
  const codeEl = els.codeEl;
  const gutterInner = els.gutterInner;
  if (codeEl && textarea._codeLineStarts) {
    const { start, end } = getCodeEditorWindowRange(textarea, textarea._codeLineStarts.length);
    if (start !== textarea._codeWindowStart || end !== textarea._codeWindowEnd) {
      renderCodeEditorHighlightWindow(textarea, true);
    }
  }
  // 用 transform 同步高亮层与行号，避免 overflow:hidden 下 scrollTop 同步失效/滞后
  const startLine = textarea._codeWindowStart || 0;
  const yOffset = startLine * (textarea._codeLineHeight || 0);
  if (codeEl) codeEl.style.transform = `translate(${-scrollLeft}px, ${yOffset - scrollTop}px)`;
  if (gutterInner) gutterInner.style.transform = `translateY(${yOffset - scrollTop}px)`;
  applyCodeEditorIndicatorPositions(textarea, scrollTop);
}

function updateCodeEditorActiveLine(textarea) {
  const value = textarea.value;
  const pos = textarea.selectionStart;
  let lineIndex = 0;
  for (let i = 0; i < pos; i++) {
    if (value.charCodeAt(i) === 10) lineIndex++;
  }
  textarea._codeActiveLine = lineIndex;
  applyCodeEditorIndicatorPositions(textarea, textarea.scrollTop || 0);
}

function setCodeEditorError(textarea, error) {
  textarea._codeError = error && typeof error.index === 'number' ? error : null;
  refreshCodeEditor(textarea);
}

function refreshCodeEditor(textarea) {
  const els = getCodeEditorEls(textarea);
  if (!els) return;
  const editor = els.editor;
  const value = textarea.value;
  const language = editor.dataset.language || 'json';
  const error = textarea._codeError || null;
  const errorSig = error ? `${error.index}:${typeof error.end === 'number' ? error.end : ''}` : '';
  const renderChanged = editor._codeRenderValue !== value
    || editor._codeRenderLanguage !== language
    || editor._codeRenderErrorSig !== errorSig;
  if (renderChanged) {
    editor._codeRenderValue = value;
    editor._codeRenderLanguage = language;
    editor._codeRenderErrorSig = errorSig;
    const valueChanged = textarea._codeLinesValue !== value;
    if (valueChanged) {
      textarea._codeLinesValue = value;
      textarea._codeLineStarts = buildCodeLineStarts(value);
    }
    const lineCount = textarea._codeLineStarts.length;
    const lineCountChanged = textarea._codeGutterLineCount !== lineCount;
    let errorInfo = null;
    if (error) {
      const start = Math.max(0, Math.min(error.index, value.length));
      const rawEnd = typeof error.end === 'number' ? error.end : start + 1;
      const end = Math.max(start + 1, Math.min(rawEnd, value.length));
      const pos = getLineColumnPosition(value, start);
      const errorLine = pos.line - 1;
      const errorStartCol = pos.column - 1;
      const lineStartIndex = start > 0 ? value.lastIndexOf('\n', start - 1) + 1 : 0;
      const nextBreak = value.indexOf('\n', lineStartIndex);
      const lineEndIndex = nextBreak === -1 ? value.length : nextBreak;
      errorInfo = {
        line: errorLine,
        startCol: errorStartCol,
        endCol: Math.max(errorStartCol + 1, Math.min(end, lineEndIndex) - lineStartIndex)
      };
    }
    textarea._codeErrorInfo = errorInfo;
    textarea._codeErrorSig = errorSig;
    textarea._codeErrorLine = errorInfo ? errorInfo.line : 0;
    editor.classList.toggle('has-error', !!error);
    if (lineCountChanged) {
      editor.style.setProperty('--code-gutter-digits', String(Math.max(2, String(lineCount).length)));
    }
    textarea._codeGutterLineCount = lineCount;
    // 行高只在首次加载、行数变化（行号层重建）或尺寸变化时重新测量
    if (!textarea._codeLineHeight || lineCountChanged) {
      measureCodeEditorLineHeight(textarea);
    }
    renderCodeEditorHighlightWindow(textarea, true);
  }
  updateCodeEditorActiveLine(textarea);
  syncCodeEditorScroll(textarea);
  if (textarea._codeScrollbarsUpdate) textarea._codeScrollbarsUpdate();
}

function createCodeEditorHorizontalScrollbar(editor, textarea) {
  const main = editor.querySelector('.code-editor-main');
  if (!main) return () => {};
  const track = document.createElement('div');
  track.className = 'code-editor-hscroll';
  track.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('div');
  thumb.className = 'code-editor-hscroll-thumb';
  track.appendChild(thumb);
  main.appendChild(track);

  let drag = null;
  let rafId = 0;
  let metricsCache = null;
  const invalidateMetrics = () => { metricsCache = null; };
  const metrics = () => {
    if (metricsCache) return metricsCache;
    const view = textarea.clientWidth;
    const total = Math.max(textarea.scrollWidth, view);
    const nativeMax = Math.max(0, total - view);
    // 横向溢出时额外增加半屏行程，让最长行的行尾可以滑到视口中间
    const extraMax = nativeMax > 0 ? view / 2 : 0;
    const maxOffset = nativeMax + extraMax;
    metricsCache = { view, total, nativeMax, extraMax, maxOffset, virtualTotal: view + maxOffset };
    return metricsCache;
  };
  const applyOffset = (offset) => {
    const { nativeMax, maxOffset } = metrics();
    const clamped = Math.max(0, Math.min(offset, maxOffset));
    const native = Math.min(clamped, nativeMax);
    const extra = clamped - native;
    textarea._codeExtraX = extra;
    if (textarea.scrollLeft !== native) textarea.scrollLeft = native;
    syncCodeEditorScroll(textarea);
  };
  const update = () => {
    const { view, nativeMax, maxOffset, virtualTotal } = metrics();
    let offset = textarea.scrollLeft + (textarea._codeExtraX || 0);
    if (offset > maxOffset + 0.5) {
      offset = maxOffset;
      const native = Math.min(offset, nativeMax);
      textarea._codeExtraX = offset - native;
      if (textarea.scrollLeft !== native) textarea.scrollLeft = native;
      syncCodeEditorScroll(textarea);
    } else if ((textarea._codeExtraX || 0) > 0 && offset <= nativeMax + 0.5) {
      // 滚动回原生范围后把额外偏移归还给原生 scrollLeft，使后续滚轮 / 拖动恢复自然
      textarea._codeExtraX = 0;
      if (Math.abs(textarea.scrollLeft - offset) > 0.5) textarea.scrollLeft = offset;
      syncCodeEditorScroll(textarea);
    }
    const trackW = Math.max(0, view - 16);
    const scrollable = maxOffset > 1 && trackW > 40;
    track.classList.toggle('active', scrollable);
    if (!scrollable) return;
    const thumbW = Math.max(36, Math.round(trackW * view / virtualTotal));
    const maxTravel = Math.max(1, trackW - thumbW);
    const clampedOffset = Math.max(0, Math.min(offset, maxOffset));
    const left = 8 + (clampedOffset / maxOffset) * maxTravel;
    thumb.style.width = `${thumbW}px`;
    thumb.style.transform = `translateX(${left}px)`;
  };
  const schedule = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      update();
    });
  };
  // 触摸屏横向滑动：接管横向手势进入额外半屏行程，纵向仍交给浏览器原生滚动
  let touchPan = null;
  let flingRaf = 0;
  const cancelFling = () => {
    if (flingRaf) {
      cancelAnimationFrame(flingRaf);
      flingRaf = 0;
    }
  };
  const startFling = (velocity) => {
    if (Math.abs(velocity) < 0.03) return;
    let v = velocity;
    let lastTime = 0;
    const step = (now) => {
      flingRaf = 0;
      if (!textarea.isConnected) return;
      const dt = lastTime ? Math.min(32, now - lastTime) : 16;
      lastTime = now;
      const { maxOffset } = metrics();
      const current = textarea.scrollLeft + (textarea._codeExtraX || 0);
      const next = current + v * dt;
      v *= Math.pow(0.9955, dt);
      applyOffset(next);
      schedule();
      if (next <= 0 || next >= maxOffset) return;
      if (Math.abs(v) < 0.02) return;
      flingRaf = requestAnimationFrame(step);
    };
    flingRaf = requestAnimationFrame(step);
  };
  // 监听挂在整个编辑区：额外偏移时输入框会左移，右侧空白区域也需响应横向滑动
  main.addEventListener('touchstart', (e) => {
    cancelFling();
    if (e.touches.length !== 1 || (e.target instanceof Element && e.target.closest('.code-editor-hscroll'))) {
      touchPan = null;
      return;
    }
    const { maxOffset } = metrics();
    if (maxOffset <= 1) { touchPan = null; return; }
    const touch = e.touches[0];
    const offset = textarea.scrollLeft + (textarea._codeExtraX || 0);
    touchPan = {
      startX: touch.clientX,
      startY: touch.clientY,
      startOffset: offset,
      startTop: textarea.scrollTop,
      lastOffset: offset,
      lastTime: performance.now(),
      velocity: 0,
      axis: '',
      fromTextarea: e.target === textarea
    };
  }, { passive: true });
  main.addEventListener('touchmove', (e) => {
    if (!touchPan) return;
    if (e.touches.length !== 1) { touchPan = null; return; }
    const touch = e.touches[0];
    const deltaX = touchPan.startX - touch.clientX;
    const deltaY = touchPan.startY - touch.clientY;
    if (!touchPan.axis) {
      if (Math.abs(deltaX) < 6 && Math.abs(deltaY) < 6) return;
      touchPan.axis = Math.abs(deltaX) > Math.abs(deltaY) ? 'x' : 'y';
      if (touchPan.axis === 'y') {
        // 输入框内纵向滚动交给浏览器原生处理；输入框外空白区域手动同步纵向滚动
        if (touchPan.fromTextarea) { touchPan = null; return; }
        touchPan.startY = touch.clientY;
        touchPan.startTop = textarea.scrollTop;
      } else {
        // 锁定横向后重置起点，避免超过判定阈值时的初始跳动
        touchPan.startX = touch.clientX;
        touchPan.startOffset = textarea.scrollLeft + (textarea._codeExtraX || 0);
        touchPan.lastOffset = touchPan.startOffset;
        touchPan.lastTime = performance.now();
      }
    }
    if (touchPan.axis === 'y') {
      if (e.cancelable) e.preventDefault();
      textarea.scrollTop = touchPan.startTop + (touchPan.startY - touch.clientY);
      return;
    }
    if (e.cancelable) e.preventDefault();
    const { maxOffset } = metrics();
    const raw = touchPan.startOffset + (touchPan.startX - touch.clientX);
    const offset = Math.max(0, Math.min(raw, maxOffset));
    applyOffset(offset);
    schedule();
    const now = performance.now();
    const dt = now - touchPan.lastTime;
    if (dt >= 4) {
      const v = (offset - touchPan.lastOffset) / dt;
      touchPan.velocity = touchPan.velocity * 0.5 + v * 0.5;
      touchPan.lastOffset = offset;
      touchPan.lastTime = now;
    }
  }, { passive: false });
  const endTouchPan = (e) => {
    if (!touchPan) return;
    const pan = touchPan;
    touchPan = null;
    if (pan.axis === 'x' && e.type === 'touchend' && performance.now() - pan.lastTime < 80) {
      startFling(pan.velocity);
    }
  };
  main.addEventListener('touchend', endTouchPan, { passive: true });
  main.addEventListener('touchcancel', endTouchPan, { passive: true });
  main.addEventListener('wheel', cancelFling, { passive: true });
  textarea.addEventListener('scroll', schedule, { passive: true });
  const ro = new ResizeObserver(() => {
    invalidateMetrics();
    schedule();
  });
  ro.observe(textarea);
  ro.observe(main);
  thumb.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    cancelFling();
    const { maxOffset } = metrics();
    const view = textarea.clientWidth;
    const trackW = Math.max(0, view - 16);
    const thumbW = thumb.offsetWidth || 36;
    drag = {
      startX: e.clientX,
      startOffset: textarea.scrollLeft + (textarea._codeExtraX || 0),
      maxTravel: Math.max(1, trackW - thumbW),
      maxOffset
    };
    thumb.setPointerCapture(e.pointerId);
  });
  thumb.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    applyOffset(drag.startOffset + (dx / drag.maxTravel) * drag.maxOffset);
    update();
  });
  const endDrag = () => { drag = null; };
  thumb.addEventListener('pointerup', endDrag);
  thumb.addEventListener('pointercancel', endDrag);
  schedule.invalidate = invalidateMetrics;
  return schedule;
}

// ---------- JSON 代码补全提示：键名补全（含官方译名参考）与值补全 ----------
const codeCompletion = {
  popup: null,
  textarea: null,
  context: null,
  items: [],
  index: 0,
  rafId: 0,
  measureCtx: null
};
let completionKeysCache = null;
let completionKeysEnRef = null;
let completionKeysZhRef = null;

function isCodeCompletionOpen() {
  return !!(codeCompletion.textarea && codeCompletion.items.length);
}

function hideCodeCompletion() {
  codeCompletion.textarea = null;
  codeCompletion.context = null;
  codeCompletion.items = [];
  codeCompletion.index = 0;
  if (codeCompletion.rafId) {
    cancelAnimationFrame(codeCompletion.rafId);
    codeCompletion.rafId = 0;
  }
  if (codeCompletion.popup) codeCompletion.popup.hidden = true;
}

function getCompletionKeys() {
  if (completionKeysCache && completionKeysEnRef === officialEnUsData && completionKeysZhRef === officialZhCnData) {
    return completionKeysCache;
  }
  const set = new Set();
  for (const k in officialEnUsData) set.add(k);
  for (const k in officialZhCnData) set.add(k);
  completionKeysCache = Array.from(set).sort();
  completionKeysEnRef = officialEnUsData;
  completionKeysZhRef = officialZhCnData;
  return completionKeysCache;
}

function findJsonStringClose(text, from) {
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '"') return i;
    if (ch === '\n' || ch === '\r') return -1;
  }
  return -1;
}

function unescapeJsonKeyRaw(raw) {
  try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
}

function getJsonCompletionContext(textarea) {
  const text = textarea.value;
  const caret = textarea.selectionStart;
  if (caret !== textarea.selectionEnd) return null;
  const lineStart = caret > 0 ? text.lastIndexOf('\n', caret - 1) + 1 : 0;
  const lineText = text.slice(lineStart, caret);
  if (!lineText) return null;
  const lineTokens = tokenizeJsonCode(lineText).tokens;
  const lastTok = lineTokens[lineTokens.length - 1];
  if (!lastTok || lastTok.type !== 'string' || lastTok.closed || lastTok.end !== lineText.length) return null;
  const quoteStart = lineStart + lastTok.start;
  const prefix = text.slice(quoteStart + 1, caret);
  let p = quoteStart - 1;
  while (p >= 0 && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9 || text.charCodeAt(p) === 10 || text.charCodeAt(p) === 13)) p--;
  const inValue = p >= 0 && text[p] === ':';
  let keyName = '';
  if (inValue) {
    if (lineTokens.length >= 3) {
      const colonTok = lineTokens[lineTokens.length - 2];
      const keyTok = lineTokens[lineTokens.length - 3];
      if (colonTok.type === ':' && keyTok.type === 'string') keyName = unescapeJsonKeyRaw(keyTok.value);
    }
    if (!keyName) {
      const beforeLine = text.slice(0, lineStart).replace(/\s+$/, '');
      const m = /"((?:\\.|[^"\\])*)"\s*:$/.exec(beforeLine);
      if (m) keyName = unescapeJsonKeyRaw(`"${m[1]}"`);
    }
  }
  return { quoteStart, prefix, inValue, keyName, text, caret };
}

function collectCodeCompletionItems(context) {
  const items = [];
  if (!context.inValue) {
    const keys = getCompletionKeys();
    if (!keys.length) return items;
    const q = context.prefix.toLowerCase();
    const starts = [];
    const contains = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const lower = key.toLowerCase();
      if (q && !lower.startsWith(q)) {
        if (contains.length < 8 && lower.includes(q)) contains.push(key);
        continue;
      }
      starts.push(key);
      if (starts.length >= 8) break;
    }
    const chosen = starts.length >= 8
      ? starts
      : starts.concat(contains.filter(k => !starts.includes(k)).slice(0, 8 - starts.length));
    for (const key of chosen) {
      const zh = officialZhCnData && typeof officialZhCnData[key] === 'string' ? officialZhCnData[key] : '';
      items.push({ label: key, hint: zh, value: key, kind: 'key' });
    }
  } else if (context.keyName) {
    const zh = officialZhCnData && typeof officialZhCnData[context.keyName] === 'string' ? officialZhCnData[context.keyName] : '';
    const en = officialEnUsData && typeof officialEnUsData[context.keyName] === 'string' ? officialEnUsData[context.keyName] : '';
    const q = context.prefix.toLowerCase();
    const pushValue = (value, hint) => {
      if (!value || value === context.prefix) return;
      if (q && !value.toLowerCase().startsWith(q)) return;
      items.push({ label: value, hint, value, kind: 'value' });
    };
    pushValue(zh, '官方译名');
    if (en && en !== zh) pushValue(en, '英文原文');
  }
  return items.slice(0, 8);
}

function buildCodeCompletionPending(context, item) {
  const text = context.text;
  const quoteStart = context.quoteStart;
  const quoteEnd = findJsonStringClose(text, context.caret);
  if (item.kind === 'key') {
    const key = item.value;
    if (quoteEnd >= 0) {
      const rest = text.slice(quoteEnd + 1);
      const nextMatch = /\S/.exec(rest);
      if (nextMatch && nextMatch[0] === ':') {
        return { start: quoteStart + 1, end: quoteEnd, text: key, caret: quoteStart + 1 + key.length + 1 };
      }
      return { start: quoteStart + 1, end: quoteEnd + 1, text: `${key}": ""`, caret: quoteStart + 1 + key.length + 4 };
    }
    const lineEnd = text.indexOf('\n', context.caret);
    const end = lineEnd === -1 ? text.length : lineEnd;
    return { start: quoteStart + 1, end, text: `${key}": ""`, caret: quoteStart + 1 + key.length + 4 };
  }
  const escaped = item.value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  if (quoteEnd >= 0) {
    return { start: quoteStart + 1, end: quoteEnd, text: escaped, caret: quoteStart + 1 + escaped.length + 1 };
  }
  const lineEnd = text.indexOf('\n', context.caret);
  const end = lineEnd === -1 ? text.length : lineEnd;
  return { start: quoteStart + 1, end, text: escaped + '"', caret: quoteStart + 1 + escaped.length + 1 };
}

function ensureCodeCompletionPopup() {
  if (codeCompletion.popup) return codeCompletion.popup;
  const popup = document.createElement('div');
  popup.className = 'code-complete px-box';
  popup.setAttribute('role', 'listbox');
  popup.hidden = true;
  popup.addEventListener('pointerdown', (e) => e.preventDefault());
  popup.addEventListener('mousedown', (e) => e.preventDefault());
  popup.addEventListener('click', (e) => {
    const itemEl = e.target.closest('.code-complete-item');
    if (!itemEl) return;
    const idx = Number(itemEl.dataset.index);
    if (Number.isInteger(idx)) acceptCodeCompletion(idx);
  });
  document.body.appendChild(popup);
  codeCompletion.popup = popup;
  return popup;
}

function renderCodeCompletion() {
  const popup = codeCompletion.popup;
  if (!popup) return;
  popup.innerHTML = codeCompletion.items.map((item, i) =>
    `<div class="code-complete-item${i === codeCompletion.index ? ' is-active' : ''}" role="option" aria-selected="${i === codeCompletion.index}" data-index="${i}">`
    + `<span class="code-complete-label">${escapeHtml(item.label)}</span>`
    + (item.hint ? `<span class="code-complete-hint">${escapeHtml(item.hint)}</span>` : '')
    + '</div>'
  ).join('');
}

function positionCodeCompletion() {
  const popup = codeCompletion.popup;
  const textarea = codeCompletion.textarea;
  if (!popup || !textarea) return;
  const rect = textarea.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) { hideCodeCompletion(); return; }
  const style = getComputedStyle(textarea);
  if (!codeCompletion.measureCtx) codeCompletion.measureCtx = document.createElement('canvas').getContext('2d');
  const ctx = codeCompletion.measureCtx;
  if (ctx) ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const text = textarea.value;
  const caret = textarea.selectionStart;
  let lineIndex = 0;
  let lineStart = 0;
  for (let i = 0; i < caret; i++) {
    if (text.charCodeAt(i) === 10) { lineIndex++; lineStart = i + 1; }
  }
  const lineText = text.slice(lineStart, caret).replace(/\t/g, '  ');
  const lineHeight = parseFloat(style.lineHeight) || Math.round(parseFloat(style.fontSize) * 1.55);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const caretWidth = ctx ? ctx.measureText(lineText).width : lineText.length * parseFloat(style.fontSize) * 0.6;
  const x = rect.left + padLeft + caretWidth - textarea.scrollLeft;
  const y = rect.top + padTop + lineIndex * lineHeight - textarea.scrollTop + lineHeight + 2;
  popup.style.maxWidth = Math.max(160, Math.min(420, window.innerWidth - 16)) + 'px';
  popup.style.left = '0px';
  popup.style.top = '0px';
  const pw = popup.offsetWidth;
  const ph = popup.offsetHeight;
  let left = x;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  let top = y;
  if (top + ph > window.innerHeight - 8) top = y - lineHeight - ph - 4;
  if (top < 8) top = 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ph - 8);
  popup.style.left = Math.round(left) + 'px';
  popup.style.top = Math.round(top) + 'px';
}

function updateCodeCompletion(textarea) {
  if (!textarea || document.activeElement !== textarea || !textarea.isConnected) {
    hideCodeCompletion();
    return;
  }
  const context = getJsonCompletionContext(textarea);
  if (!context) {
    hideCodeCompletion();
    return;
  }
  const items = collectCodeCompletionItems(context);
  if (!items.length) {
    hideCodeCompletion();
    return;
  }
  codeCompletion.textarea = textarea;
  codeCompletion.context = context;
  codeCompletion.items = items;
  codeCompletion.index = 0;
  const popup = ensureCodeCompletionPopup();
  renderCodeCompletion();
  popup.hidden = false;
  positionCodeCompletion();
}

function scheduleCodeCompletion(textarea) {
  if (codeCompletion.rafId) cancelAnimationFrame(codeCompletion.rafId);
  codeCompletion.rafId = requestAnimationFrame(() => {
    codeCompletion.rafId = 0;
    updateCodeCompletion(textarea);
  });
}

function acceptCodeCompletion(index = codeCompletion.index) {
  const textarea = codeCompletion.textarea;
  const context = codeCompletion.context;
  const item = codeCompletion.items[index];
  if (!textarea || !context || !item) return;
  const pending = buildCodeCompletionPending(context, item);
  hideCodeCompletion();
  recordCodeEditorUndo(textarea.closest('.code-editor'));
  textarea.focus();
  textarea.setRangeText(pending.text, pending.start, pending.end, 'end');
  textarea.setSelectionRange(pending.caret, pending.caret);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function setupCodeCompletion(textarea) {
  textarea.addEventListener('input', (e) => {
    if (textarea._undoApplying) return;
    if (e.isComposing) { hideCodeCompletion(); return; }
    scheduleCodeCompletion(textarea);
  });
  textarea.addEventListener('compositionstart', hideCodeCompletion);
  textarea.addEventListener('compositionend', () => scheduleCodeCompletion(textarea));
  textarea.addEventListener('keydown', (e) => {
    if (codeCompletion.textarea !== textarea || !codeCompletion.items.length) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const len = codeCompletion.items.length;
      codeCompletion.index = (codeCompletion.index + (e.key === 'ArrowDown' ? 1 : -1) + len) % len;
      renderCodeCompletion();
      positionCodeCompletion();
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      acceptCodeCompletion();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hideCodeCompletion();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown') {
      hideCodeCompletion();
    }
  });
  textarea.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== textarea && codeCompletion.textarea === textarea) hideCodeCompletion();
    }, 0);
  });
  textarea.addEventListener('scroll', () => {
    if (codeCompletion.textarea === textarea) hideCodeCompletion();
  }, { passive: true });
  textarea.addEventListener('click', () => scheduleCodeCompletion(textarea));
  window.addEventListener('resize', () => {
    if (codeCompletion.textarea) hideCodeCompletion();
  });
}

function initCodeEditor(editor) {
  if (editor.dataset.codeReady === '1') return;
  const textarea = editor.querySelector('textarea');
  if (!textarea) return;
  editor.dataset.codeReady = '1';
  getCodeEditorEls(textarea);
  // 隐藏原生滚动条，改用覆盖式自制滚动条：风格与列表滚动条一致且不占据内容宽度
  // 不监听高亮 / 行号层 DOM 变化，滚动条更新统一由 refreshCodeEditor 与滚动事件触发，避免滚动时重复读取布局
  const verticalScrollbar = createOverlayScrollbar(
    () => textarea,
    [textarea],
    [],
    120,
    '',
    () => getCodeEditorEls(textarea)?.mainEl || textarea
  );
  const scheduleHorizontalScrollbar = createCodeEditorHorizontalScrollbar(editor, textarea);
  textarea._codeScrollbarsUpdate = () => {
    verticalScrollbar?.schedule();
    scheduleHorizontalScrollbar.invalidate?.();
    scheduleHorizontalScrollbar();
  };
  let rafId = 0;
  const scheduleRefresh = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      refreshCodeEditor(textarea);
    });
  };
  // 逐帧同步滚动层：原生滚动过程中 scroll 事件与绘制不在同一帧，单靠事件会导致高亮/行号短暂错位
  let syncRafId = 0;
  let syncUntil = 0;
  let lastScrollTop = -1;
  let lastScrollLeft = -1;
  const syncLoop = () => {
    syncRafId = 0;
    const top = textarea.scrollTop;
    const left = textarea.scrollLeft;
    if (top !== lastScrollTop || left !== lastScrollLeft) {
      lastScrollTop = top;
      lastScrollLeft = left;
      syncCodeEditorScroll(textarea);
    }
    if (performance.now() < syncUntil) {
      syncRafId = requestAnimationFrame(syncLoop);
    }
  };
  const ensureSyncLoop = (duration = 0) => {
    if (duration) syncUntil = Math.max(syncUntil, performance.now() + duration);
    if (!syncRafId) syncRafId = requestAnimationFrame(syncLoop);
  };
  textarea.addEventListener('input', scheduleRefresh);
  textarea.addEventListener('beforeinput', (e) => {
    if (editor._undoApplying) return;
    const type = e.inputType || '';
    if (type === 'historyUndo') {
      e.preventDefault();
      undoCodeEditor(editor);
      return;
    }
    if (type === 'historyRedo') {
      e.preventDefault();
      return;
    }
    const now = performance.now();
    const typing = /^insert(Text|CompositionText|LineBreak|Paragraph)$|^delete(Content|Word|SoftLine)/.test(type);
    if (typing && editor._undoLastGroup === 'type' && now - editor._undoLastTime < CODE_EDITOR_UNDO_COALESCE_MS) {
      editor._undoLastTime = now;
      return;
    }
    pushCodeEditorUndoSnapshot(editor);
    editor._undoLastGroup = typing ? 'type' : '';
    editor._undoLastTime = now;
  });
  textarea.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.stopPropagation();
      undoCodeEditor(editor);
    }
  });
  textarea.addEventListener('scroll', () => {
    lastScrollTop = textarea.scrollTop;
    lastScrollLeft = textarea.scrollLeft;
    syncCodeEditorScroll(textarea);
    ensureSyncLoop(250);
  }, { passive: true });
  textarea.addEventListener('focus', () => ensureSyncLoop(250));
  textarea.addEventListener('blur', () => { syncUntil = 0; });
  ['keyup', 'mouseup', 'click', 'focus', 'select'].forEach(ev => {
    textarea.addEventListener(ev, () => updateCodeEditorActiveLine(textarea));
  });
  // 视口尺寸变化（弹窗显示 / 全屏切换）时重新渲染当前可见行的高亮
  let windowRafId = 0;
  textarea._codeWindowUpdate = () => {
    if (windowRafId) return;
    windowRafId = requestAnimationFrame(() => {
      windowRafId = 0;
      measureCodeEditorLineHeight(textarea);
      renderCodeEditorHighlightWindow(textarea, true);
      syncCodeEditorScroll(textarea);
    });
  };
  const windowResizeObserver = new ResizeObserver(() => textarea._codeWindowUpdate());
  windowResizeObserver.observe(textarea);
  resetCodeEditorUndo(editor);
  setupCodeCompletion(textarea);
  refreshCodeEditor(textarea);
}

function initCodeEditors(root = document) {
  if (root.matches?.('[data-code-editor]')) initCodeEditor(root);
  root.querySelectorAll?.('[data-code-editor]').forEach(initCodeEditor);
}
initCodeEditors();

// 代码编辑框全屏：临时把编辑器挂到 body 下铺满视口，避免被弹窗的 filter 限制定位
let fullscreenCodeEditor = null;
let fullscreenCodePlaceholder = null;
let fullscreenCodeStatus = null;

function exitCodeEditorFullscreen() {
  if (!fullscreenCodeEditor) return;
  hideCodeCompletion();
  const editor = fullscreenCodeEditor;
  const placeholder = fullscreenCodePlaceholder;
  const status = fullscreenCodeStatus;
  fullscreenCodeEditor = null;
  fullscreenCodePlaceholder = null;
  fullscreenCodeStatus = null;
  if (status && status.parent) {
    status.parent.insertBefore(status.el, status.next && status.next.parentNode === status.parent ? status.next : null);
  }
  editor.classList.remove('is-fullscreen');
  const toggleBtn = editor.querySelector('.code-editor-btn[data-code-action="fullscreen"]');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', 'false');
    toggleBtn.setAttribute('aria-label', '全屏');
    toggleBtn.dataset.tip = '全屏';
  }
  if (placeholder && placeholder.parentNode) {
    placeholder.parentNode.insertBefore(editor, placeholder);
    placeholder.remove();
  }
  document.documentElement.classList.remove('code-fullscreen-open');
  requestAnimationFrame(() => editor.querySelector('textarea')?._codeScrollbarsUpdate?.());
}

function toggleCodeEditorFullscreen(editor) {
  if (!editor) return;
  if (fullscreenCodeEditor === editor) {
    exitCodeEditorFullscreen();
    editor.querySelector('.code-editor-btn[data-code-action="fullscreen"]')?.focus?.();
    return;
  }
  if (fullscreenCodeEditor) exitCodeEditorFullscreen();
  const placeholder = document.createComment('code-editor-fullscreen');
  editor.parentNode.insertBefore(placeholder, editor);
  fullscreenCodeEditor = editor;
  fullscreenCodePlaceholder = placeholder;
  editor.classList.add('is-fullscreen');
  // 状态栏（错误提示 / 格式正确提示）一并带入全屏编辑器底部，退出时归还原位
  const fileView = editor.closest('.file-view');
  const statusEl = fileView?.querySelector(':scope > .file-view-status');
  if (statusEl) {
    fullscreenCodeStatus = { el: statusEl, parent: statusEl.parentNode, next: statusEl.nextSibling };
    editor.appendChild(statusEl);
  }
  document.body.appendChild(editor);
  document.documentElement.classList.add('code-fullscreen-open');
  const toggleBtn = editor.querySelector('.code-editor-btn[data-code-action="fullscreen"]');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', 'true');
    toggleBtn.setAttribute('aria-label', '退出全屏');
    toggleBtn.dataset.tip = '退出全屏';
  }
  const textarea = editor.querySelector('textarea');
  textarea?.focus({ preventScroll: true });
  requestAnimationFrame(() => textarea?._codeScrollbarsUpdate?.());
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !fullscreenCodeEditor || e.isComposing) return;
  if (isCodeCompletionOpen()) {
    e.preventDefault();
    e.stopPropagation();
    hideCodeCompletion();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  const editor = fullscreenCodeEditor;
  exitCodeEditorFullscreen();
  editor.querySelector('.code-editor-btn[data-code-action="fullscreen"]')?.focus?.();
}, true);

if (document.body) {
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.target instanceof Element
        && mutation.target.closest('.code-editor-highlight, .code-editor-gutter-inner')) continue;
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches('[data-code-editor]') || node.querySelector('[data-code-editor]')) {
          initCodeEditors(node);
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

// 代码编辑区键盘交互：Tab 缩进、回车自动缩进、Ctrl/Cmd+Enter 提交
document.addEventListener('keydown', (e) => {
  const textarea = e.target.closest?.('.code-editor textarea');
  if (!textarea || e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    recordCodeEditorUndo(textarea.closest('.code-editor'));
    textarea.setRangeText('  ', textarea.selectionStart, textarea.selectionEnd, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    textarea.dispatchEvent(new CustomEvent('code-editor-submit', { bubbles: true }));
  } else if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    // JSON 字符串内需要换行时写入 \n 转义序列，而不是产生真正的换行
    const editor = textarea.closest('.code-editor');
    if ((editor?.dataset.language || 'json') === 'json') {
      e.preventDefault();
      recordCodeEditorUndo(editor);
      textarea.setRangeText('\\n', textarea.selectionStart, textarea.selectionEnd, 'end');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const before = textarea.value.slice(0, start);
    const currentLine = before.slice(before.lastIndexOf('\n') + 1);
    const indent = (currentLine.match(/^[ \t]*/) || [''])[0];
    const trimmed = currentLine.replace(/[ \t]+$/, '');
    const nextIndent = /[{[]$/.test(trimmed) ? indent + '  ' : indent;
    e.preventDefault();
    recordCodeEditorUndo(textarea.closest('.code-editor'));
    textarea.setRangeText('\n' + nextIndent, start, end, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
});

async function copyCodeEditorText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* 回退到 execCommand */ }
  }
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.setAttribute('readonly', '');
  temp.style.position = 'fixed';
  temp.style.opacity = '0';
  document.body.appendChild(temp);
  temp.select();
  const ok = document.execCommand('copy');
  temp.remove();
  if (!ok) throw new Error('复制失败');
}

// ---------- 格式代码参考与复制 ----------
const FORMAT_BASIC_COLORS = [
  { code: '0', en: 'Black', name: '黑色', hex: '#000000' },
  { code: '1', en: 'Dark Blue', name: '深蓝色', hex: '#0000AA' },
  { code: '2', en: 'Dark Green', name: '深绿色', hex: '#00AA00' },
  { code: '3', en: 'Dark Aqua', name: '暗水蓝色', hex: '#00AAAA' },
  { code: '4', en: 'Dark Red', name: '深红色', hex: '#AA0000' },
  { code: '5', en: 'Dark Purple', name: '深紫色', hex: '#AA00AA' },
  { code: '6', en: 'Gold', name: '金色', hex: '#FFAA00' },
  { code: '7', en: 'Gray', name: '灰色', hex: '#AAAAAA' },
  { code: '8', en: 'Dark Gray', name: '深灰色', hex: '#555555' },
  { code: '9', en: 'Blue', name: '蓝色', hex: '#5555FF' },
  { code: 'a', en: 'Green', name: '绿色', hex: '#55FF55' },
  { code: 'b', en: 'Aqua', name: '水蓝色', hex: '#55FFFF' },
  { code: 'c', en: 'Red', name: '红色', hex: '#FF5555' },
  { code: 'd', en: 'Light Purple', name: '淡紫色', hex: '#FF55FF' },
  { code: 'e', en: 'Yellow', name: '黄色', hex: '#FFFF55' },
  { code: 'f', en: 'White', name: '白色', hex: '#FFFFFF' }
];
// 基岩版额外颜色：Minecoin金、材质色与组队色
const FORMAT_BEDROCK_EXTRA_COLORS = [
  { code: 'g', en: 'Minecoin Gold', name: 'Minecoin金色', hex: '#DDD605' },
  { code: 'h', en: 'Quartz', name: '石英色', hex: '#D9CCB8' },
  { code: 'i', en: 'Iron', name: '铁锭色', hex: '#A9B4B7' },
  { code: 'j', en: 'Netherite', name: '下界合金色', hex: '#8F727D' },
  { code: 'm', en: 'Redstone', name: '红石色', hex: '#EE222C' },
  { code: 'n', en: 'Copper', name: '铜锭色', hex: '#C87363' },
  { code: 'p', en: 'Gold', name: '金锭色', hex: '#FFBF1E' },
  { code: 'q', en: 'Emerald', name: '绿宝石色', hex: '#13A045' },
  { code: 's', en: 'Diamond', name: '钻石色', hex: '#5FECFF' },
  { code: 't', en: 'Lapis', name: '青金石色', hex: '#577BFF' },
  { code: 'u', en: 'Amethyst', name: '紫水晶色', hex: '#B66CDD' },
  { code: 'v', en: 'Resin', name: '树脂色', hex: '#FF6A00' },
  { code: 'w', en: 'Party Blue', name: '组队蓝色', hex: '#8CB3FF' }
];
const FORMAT_STYLES = [
  { code: 'l', en: 'Bold', name: '粗体', cls: 'l' },
  { code: 'o', en: 'Italic', name: '斜体', cls: 'o' },
  { code: 'n', en: 'Underline', name: '下划线', cls: 'n' },
  { code: 'm', en: 'Strikethrough', name: '删除线', cls: 'm' },
  { code: 'k', en: 'Obfuscated', name: '随机字符', cls: 'k' },
  { code: 'r', en: 'Reset', name: '重置', cls: 'r' }
];
// 基岩版中 §m、§n 已被红石色 / 铜锭色占用，不支持删除线与下划线
const FORMAT_BEDROCK_STYLES = FORMAT_STYLES.filter(s => s.code === 'k' || s.code === 'l' || s.code === 'o' || s.code === 'r');

function formatSwatchTextColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111111' : '#FFFFFF';
}

function formatColorCardHtml(color) {
  const copyCode = `§${color.code}`;
  return `<button type="button" class="fmt-card fmt-color-card" data-no-tip data-copy="${escapeHtml(copyCode)}" aria-label="复制 ${escapeHtml(copyCode)} ${escapeHtml(color.en)} ${escapeHtml(color.name)}" style="--swatch:${color.hex};--swatch-fg:${formatSwatchTextColor(color.hex)}">`
    + `<span class="fmt-swatch"><span class="fmt-swatch-code">${escapeHtml(copyCode)}</span><span class="fmt-swatch-hex">${color.hex}</span><span class="fmt-swatch-en">${escapeHtml(color.en)}</span></span>`
    + `<span class="fmt-card-name">${escapeHtml(color.name)}</span>`
    + '</button>';
}

function formatStyleCardHtml(style) {
  const copyCode = `§${style.code}`;
  // §k 随机字符：复用 mcfc 渲染器的 randomChar 乱码模拟
  const previewHtml = style.cls === 'k'
    ? '<span class="fmt-preview fmt-preview-k" aria-hidden="true"><span class="randomChar charWidth3" data-char="A"><span>A</span></span><span class="randomChar charWidth3" data-char="a"><span>a</span></span></span>'
    : `<span class="fmt-preview fmt-preview-${style.cls}">Aa</span>`;
  return `<button type="button" class="fmt-card fmt-style-card" data-no-tip data-copy="${escapeHtml(copyCode)}" aria-label="复制 ${escapeHtml(copyCode)} ${escapeHtml(style.en)} ${escapeHtml(style.name)}">`
    + `<span class="fmt-style-preview"><span class="fmt-swatch-code">${escapeHtml(copyCode)}</span>${previewHtml}<span class="fmt-swatch-en">${escapeHtml(style.en)}</span></span>`
    + `<span class="fmt-card-name">${escapeHtml(style.name)}</span>`
    + '</button>';
}

let formatPanelController = null;
(function setupFormatPanel() {
  const trigger = document.getElementById('format-copy-btn');
  const panel = document.getElementById('format-panel');
  if (!trigger || !panel) return;
  const switchBtn = document.getElementById('format-edition-switch');
  const gridEl = document.getElementById('format-grid');
  const previewInput = document.getElementById('format-preview-input');
  const normalizeBtn = document.getElementById('format-normalize-btn');
  const inputCopyBtn = document.getElementById('format-input-copy-btn');
  const subtitleEl = panel.querySelector('.format-subtitle');
  const previewEl = document.getElementById('format-preview-text');
  const previewOut = document.getElementById('format-preview-output');
  const vTrack = document.getElementById('format-vscroll');
  const vThumb = document.getElementById('format-vscroll-thumb');
  const scrollEl = document.getElementById('format-scroll');
  const hTrack = document.getElementById('format-hscroll');
  const hThumb = document.getElementById('format-hscroll-thumb');
  let edition = 'java';
  let hRaf = 0;
  let hDrag = null;
  let vRaf = 0;
  let vDrag = null;
  let caretEl = null;
  let caretRaf = 0;
  let selectionLayer = null;
  let previewDrag = null;
  let previewDragPoint = null;
  let previewAutoScrollRaf = 0;
  let suppressPreviewClick = false;

  const editionLabel = value => (value === 'bedrock' ? '基岩版' : 'Java版');
  // 输入框聚焦时卡片点击只插入，右下角提示同步切换；未聚焦时仍为点击复制
  function updateFormatSubtitle() {
    if (!subtitleEl) return;
    subtitleEl.textContent = document.activeElement === previewInput
      ? '点击插入对应的§代码'
      : '点击复制对应的§代码';
  }

  function updateFormatHScroll() {
    if (!scrollEl || !hTrack || !hThumb) return;
    const view = scrollEl.clientWidth;
    const total = scrollEl.scrollWidth;
    const maxScroll = Math.max(0, total - view);
    const scrollable = maxScroll > 1 && view > 40;
    hTrack.classList.toggle('active', scrollable);
    if (!scrollable) return;
    const trackW = Math.max(0, view - 4);
    const thumbW = Math.max(32, Math.round(trackW * view / total));
    const maxTravel = Math.max(1, trackW - thumbW);
    const left = 2 + (maxScroll > 0 ? (scrollEl.scrollLeft / maxScroll) * maxTravel : 0);
    hThumb.style.width = thumbW + 'px';
    hThumb.style.transform = `translateX(${left}px)`;
  }

  function scheduleFormatHScroll() {
    if (hRaf) return;
    hRaf = requestAnimationFrame(() => {
      hRaf = 0;
      updateFormatHScroll();
    });
  }

  function updateFormatVScroll() {
    if (!previewOut || !vTrack || !vThumb) return;
    const view = previewOut.clientHeight;
    const total = previewOut.scrollHeight;
    const maxScroll = Math.max(0, total - view);
    const scrollable = maxScroll > 1 && view > 20;
    vTrack.classList.toggle('active', scrollable);
    if (!scrollable) return;
    const trackH = Math.max(0, vTrack.clientHeight);
    const thumbH = Math.max(24, Math.round(trackH * view / total));
    const maxTravel = Math.max(1, trackH - thumbH);
    const top = maxScroll > 0 ? (previewOut.scrollTop / maxScroll) * maxTravel : 0;
    vThumb.style.height = thumbH + 'px';
    vThumb.style.transform = `translateY(${top}px)`;
  }

  function scheduleFormatVScroll() {
    if (vRaf) return;
    vRaf = requestAnimationFrame(() => {
      vRaf = 0;
      updateFormatVScroll();
    });
  }

  // 点击预览文字后，让输入框内容横向滚动：光标保持在左侧约 10 个字符处，
  // 若滚到文本末尾仍不足则停在最大滚动位置
  function scrollInputCaretIntoView(input, pos) {
    const cs = getComputedStyle(input);
    const startChar = Math.max(0, pos - 10);
    const prefix = input.value.slice(0, startChar);
    let prefixWidth = 0;
    if (prefix) {
      const mirror = document.createElement('span');
      mirror.style.cssText = 'position:fixed;left:-9999px;top:-9999px;visibility:hidden;white-space:pre;pointer-events:none;';
      mirror.style.fontFamily = cs.fontFamily;
      mirror.style.fontSize = cs.fontSize;
      mirror.style.fontWeight = cs.fontWeight;
      mirror.style.fontStyle = cs.fontStyle;
      mirror.style.letterSpacing = cs.letterSpacing;
      mirror.style.wordSpacing = cs.wordSpacing;
      mirror.textContent = prefix;
      document.documentElement.appendChild(mirror);
      prefixWidth = mirror.getBoundingClientRect().width;
      mirror.remove();
    }
    const maxScroll = Math.max(0, input.scrollWidth - input.clientWidth);
    input.scrollLeft = Math.max(0, Math.min(prefixWidth, maxScroll));
  }

  // 解析预览文本中的换行转义：\n 换行、\\ 还原为单个反斜杠，其余转义原样保留；
  // 同时记录每行每个字符对应的原始输入下标，用于点击预览定位输入框光标
  function buildPreviewLines(raw) {
    const lines = [];
    let text = '';
    let rawIndices = [];
    const pushLine = (breakStart, breakLen) => {
      // 过滤会被 mcfc 渲染器当作格式代码消耗掉的 §x 组合，仅保留实际显示字符与原始下标
      let shownText = '';
      const shownIndices = [];
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '§' && i + 1 < text.length) {
          i++;
          continue;
        }
        shownText += text[i];
        shownIndices.push(rawIndices[i]);
      }
      lines.push({ text: shownText, parseText: text, rawIndices: shownIndices, breakStart, breakLen });
      text = '';
      rawIndices = [];
    };
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === 'n') {
          pushLine(i, 2);
          i++;
          continue;
        }
        if (next === '\\') {
          text += '\\';
          rawIndices.push(i);
          i++;
          continue;
        }
        text += ch;
        rawIndices.push(i);
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        let len = 1;
        if (ch === '\r' && raw[i + 1] === '\n') {
          i++;
          len = 2;
        }
        pushLine(i - (len - 1), len);
        continue;
      }
      text += ch;
      rawIndices.push(i);
    }
    pushLine(raw.length, 0);
    return lines;
  }

  function renderPreview() {
    if (!previewEl) return;
    if (typeof setMcfcEdition === 'function') setMcfcEdition(edition);
    const raw = previewInput ? previewInput.value : '';
    const lines = buildPreviewLines(raw);
    previewEl.textContent = '';
    for (const line of lines) {
      const lineEl = document.createElement('span');
      lineEl.className = 'mcfc format-preview-line';
      lineEl.dataset.rawText = line.parseText;
      lineEl.textContent = line.parseText;
      lineEl._previewLine = line;
      previewEl.appendChild(lineEl);
    }
    if (typeof renderAllMinecraftText === 'function') renderAllMinecraftText();
    scheduleFormatVScroll();
    schedulePreviewCaret();
  }

  function ensurePreviewCaret() {
    if (!previewEl) return null;
    if (!caretEl) {
      caretEl = document.createElement('span');
      caretEl.className = 'format-preview-caret';
      caretEl.setAttribute('aria-hidden', 'true');
    }
    if (caretEl.parentElement !== previewEl) previewEl.appendChild(caretEl);
    return caretEl;
  }

  function ensurePreviewSelectionLayer() {
    if (!previewEl) return null;
    if (!selectionLayer) {
      selectionLayer = document.createElement('div');
      selectionLayer.className = 'format-preview-selection';
      selectionLayer.setAttribute('aria-hidden', 'true');
    }
    if (selectionLayer.parentElement !== previewEl) previewEl.appendChild(selectionLayer);
    return selectionLayer;
  }

  function hidePreviewSelection() {
    if (!selectionLayer) return;
    selectionLayer.style.display = 'none';
    selectionLayer.textContent = '';
  }

  // 把预览中的可见字符按输入框原始选区高亮，支持自动换行后的多行合并
  function renderPreviewSelection(start, end) {
    if (!previewEl) return;
    const layer = ensurePreviewSelectionLayer();
    if (!layer) return;
    const previewRect = previewEl.getBoundingClientRect();
    const lineEls = previewEl.querySelectorAll('.format-preview-line');
    const boxes = [];
    for (let li = 0; li < lineEls.length; li++) {
      const lineEl = lineEls[li];
      const meta = lineEl._previewLine;
      if (!meta) continue;
      const container = lineEl.firstElementChild;
      const chars = container ? container.children : [];
      let run = null;
      const flush = () => {
        if (run) {
          boxes.push(run);
          run = null;
        }
      };
      const count = Math.min(chars.length, meta.rawIndices.length);
      for (let i = 0; i < count; i++) {
        const raw = meta.rawIndices[i];
        if (raw < start || raw >= end) {
          flush();
          continue;
        }
        const r = chars[i].getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) {
          flush();
          continue;
        }
        const left = r.left - previewRect.left;
        const right = r.right - previewRect.left;
        const top = r.top - previewRect.top;
        const bottom = r.bottom - previewRect.top;
        if (run && Math.abs(run.top - top) < 1 && Math.abs(run.bottom - bottom) < 1 && left <= run.right + 0.75) {
          if (right > run.right) run.right = right;
        } else {
          flush();
          run = { left, right, top, bottom };
        }
      }
      flush();
    }
    layer.textContent = '';
    if (!boxes.length) {
      layer.style.display = 'none';
      return;
    }
    layer.style.display = 'block';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const box = document.createElement('div');
      box.className = 'format-preview-selection-box';
      box.style.left = b.left + 'px';
      box.style.top = b.top + 'px';
      box.style.width = (b.right - b.left) + 'px';
      box.style.height = (b.bottom - b.top) + 'px';
      frag.appendChild(box);
    }
    layer.appendChild(frag);
  }

  // 根据输入框原始下标找到预览中的光标坐标
  function getPreviewPoint(rawIndex) {
    if (!previewEl) return null;
    const lineEls = previewEl.querySelectorAll('.format-preview-line');
    if (!lineEls.length) return null;
    let lineEl = lineEls[lineEls.length - 1];
    for (let i = 0; i < lineEls.length; i++) {
      const meta = lineEls[i]._previewLine;
      if (meta && meta.breakLen > 0 && rawIndex < meta.breakStart + meta.breakLen) {
        lineEl = lineEls[i];
        break;
      }
    }
    const meta = lineEl._previewLine;
    if (!meta) return null;
    let offset = meta.rawIndices.length;
    for (let i = 0; i < meta.rawIndices.length; i++) {
      if (meta.rawIndices[i] >= rawIndex) {
        offset = i;
        break;
      }
    }
    const container = lineEl.firstElementChild;
    const chars = container ? container.children : [];
    const previewRect = previewEl.getBoundingClientRect();
    const lineRect = lineEl.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(lineEl).lineHeight) || 23;
    let x = 0;
    let y = 0;
    if (offset < chars.length) {
      const r = chars[offset].getBoundingClientRect();
      x = r.left - previewRect.left;
      y = r.top - previewRect.top + (r.height - lh) / 2;
    } else if (chars.length > 0) {
      const r = chars[chars.length - 1].getBoundingClientRect();
      x = r.right - previewRect.left;
      y = r.top - previewRect.top + (r.height - lh) / 2;
    } else {
      // 空行：光标位于该行行首
      x = 0;
      y = lineRect.top - previewRect.top;
    }
    return { x, y, lh };
  }

  function scrollPreviewToRawIndex(rawIndex) {
    if (!previewOut) return;
    const pt = getPreviewPoint(rawIndex);
    if (!pt) return;
    const visibleTop = previewOut.scrollTop;
    const visibleBottom = visibleTop + previewOut.clientHeight;
    if (pt.y < visibleTop) previewOut.scrollTop = Math.max(0, pt.y);
    else if (pt.y + pt.lh > visibleBottom) previewOut.scrollTop = pt.y + pt.lh - previewOut.clientHeight;
  }

  // 根据鼠标坐标定位预览中的行号与可见字符偏移（兼容自动换行与空行）
  function locatePreviewOffset(clientX, clientY) {
    if (!previewInput || !previewEl) return null;
    const lineEls = previewEl.querySelectorAll('.format-preview-line');
    if (!lineEls.length) return null;
    let bestLine = null;
    let bestLineIndex = 0;
    let bestLineDist = Infinity;
    for (let i = 0; i < lineEls.length; i++) {
      const r = lineEls[i].getBoundingClientRect();
      const d = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0);
      if (d < bestLineDist) {
        bestLineDist = d;
        bestLine = lineEls[i];
        bestLineIndex = i;
      }
    }
    const meta = bestLine && bestLine._previewLine;
    if (!meta) return null;
    const container = bestLine.firstElementChild;
    const chars = container ? container.children : [];
    let offset = chars.length;
    if (chars.length) {
      const rects = [];
      for (let i = 0; i < chars.length; i++) rects.push(chars[i].getBoundingClientRect());
      let bestRowDist = Infinity;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const d = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0);
        if (d < bestRowDist) bestRowDist = d;
      }
      let found = false;
      let lastOnRow = -1;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const d = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0);
        if (d > bestRowDist + 1) continue;
        lastOnRow = i;
        if (clientX <= r.left + r.width / 2) {
          offset = i;
          found = true;
          break;
        }
      }
      if (!found) offset = lastOnRow >= 0 ? lastOnRow + 1 : chars.length;
    }
    offset = Math.max(0, Math.min(offset, meta.text.length));
    return { lineIndex: bestLineIndex, offset };
  }

  function locatePreviewRawIndex(clientX, clientY) {
    const loc = locatePreviewOffset(clientX, clientY);
    if (!loc || !previewInput || !previewEl) return null;
    const lineEl = previewEl.querySelectorAll('.format-preview-line')[loc.lineIndex];
    const meta = lineEl && lineEl._previewLine;
    if (!meta) return null;
    const rawIndex = loc.offset < meta.text.length ? meta.rawIndices[loc.offset] : meta.breakStart;
    return Math.max(0, Math.min(rawIndex, previewInput.value.length));
  }

  // 预览选区映射到输入框原始下标时，选区起止均排除紧邻的 § 格式代码
  function rawEndOfPreviewChar(meta, index) {
    if (index < 0 || index >= meta.rawIndices.length) return meta.breakStart;
    const start = meta.rawIndices[index];
    const raw = previewInput ? previewInput.value : '';
    if (raw[start] === '\\' && raw[start + 1] === '\\') return start + 2;
    if (raw[start] === '\\' && raw[start + 1] === 'n') return start + 2;
    return start + 1;
  }

  function rawStartAtPreviewOffset(meta, offset) {
    if (offset <= 0) return meta.rawIndices.length ? meta.rawIndices[0] : meta.breakStart;
    if (offset >= meta.rawIndices.length) {
      return meta.rawIndices.length ? rawEndOfPreviewChar(meta, meta.rawIndices.length - 1) : meta.breakStart;
    }
    return meta.rawIndices[offset];
  }

  function rawEndAtPreviewOffset(meta, offset) {
    if (offset <= 0) return meta.rawIndices.length ? meta.rawIndices[0] : meta.breakStart;
    return rawEndOfPreviewChar(meta, Math.min(offset, meta.rawIndices.length) - 1);
  }

  function comparePreviewOffset(a, b) {
    if (!a || !b) return 0;
    if (a.lineIndex !== b.lineIndex) return a.lineIndex - b.lineIndex;
    if (a.offset === b.offset) return 0;
    return a.offset < b.offset ? -1 : 1;
  }

  function previewOffsetToRawRange(anchor, focus) {
    if (!previewInput || !previewEl || !anchor || !focus) return null;
    const cmp = comparePreviewOffset(anchor, focus);
    if (cmp === 0) return null;
    const lineEls = previewEl.querySelectorAll('.format-preview-line');
    const startLoc = cmp < 0 ? anchor : focus;
    const endLoc = cmp < 0 ? focus : anchor;
    const startMeta = lineEls[startLoc.lineIndex] && lineEls[startLoc.lineIndex]._previewLine;
    const endMeta = lineEls[endLoc.lineIndex] && lineEls[endLoc.lineIndex]._previewLine;
    if (!startMeta || !endMeta) return null;
    const rawStart = Math.max(0, Math.min(rawStartAtPreviewOffset(startMeta, startLoc.offset), previewInput.value.length));
    const rawEnd = Math.max(0, Math.min(rawEndAtPreviewOffset(endMeta, endLoc.offset), previewInput.value.length));
    const start = Math.min(rawStart, rawEnd);
    const end = Math.max(rawStart, rawEnd);
    if (end <= start) return null;
    return { start, end, backward: cmp > 0 };
  }

  // 在预览区域同步显示输入框光标 / 选区位置
  function updatePreviewCaret() {
    if (!previewInput || !previewEl) return;
    const focused = document.activeElement === previewInput;
    let start = previewInput.selectionStart;
    let end = previewInput.selectionEnd;
    if (!focused || start == null || end == null) {
      if (caretEl) caretEl.style.display = 'none';
      hidePreviewSelection();
      return;
    }
    if (start > end) {
      const tmp = start;
      start = end;
      end = tmp;
    }
    if (end > start) {
      if (caretEl) caretEl.style.display = 'none';
      renderPreviewSelection(start, end);
      const focusPos = previewInput.selectionDirection === 'backward' ? start : end;
      scrollPreviewToRawIndex(focusPos);
      return;
    }
    hidePreviewSelection();
    const pt = getPreviewPoint(start);
    if (!pt) {
      if (caretEl) caretEl.style.display = 'none';
      return;
    }
    scrollPreviewToRawIndex(start);
    const caret = ensurePreviewCaret();
    if (!caret) return;
    caret.style.display = 'block';
    caret.style.transform = `translate(${pt.x}px, ${pt.y}px)`;
    caret.style.height = pt.lh + 'px';
  }

  function schedulePreviewCaret() {
    if (caretRaf) return;
    caretRaf = requestAnimationFrame(() => {
      caretRaf = 0;
      updatePreviewCaret();
    });
  }

  // 点击预览文字时，把输入框光标移到对应的原始输入位置
  function handlePreviewClick(e) {
    if (suppressPreviewClick) {
      suppressPreviewClick = false;
      return;
    }
    if (!previewInput || !previewEl) return;
    const pos = locatePreviewRawIndex(e.clientX, e.clientY);
    if (pos == null) return;
    e.preventDefault();
    previewInput.focus({ preventScroll: true });
    previewInput.setSelectionRange(pos, pos);
    scrollInputCaretIntoView(previewInput, pos);
    schedulePreviewCaret();
    requestAnimationFrame(() => scrollInputCaretIntoView(previewInput, pos));
  }

  function render() {
    const basicColors = FORMAT_BASIC_COLORS.map(c => (
      edition === 'bedrock' && c.code === '9' ? { ...c, hex: '#447FFF' } : c
    ));
    const colors = edition === 'bedrock' ? basicColors.concat(FORMAT_BEDROCK_EXTRA_COLORS) : basicColors;
    const styles = edition === 'bedrock' ? FORMAT_BEDROCK_STYLES : FORMAT_STYLES;
    // 格式代码卡片置于颜色卡片开头，二者统一为同一卡片结构并横向排列
    gridEl.innerHTML = styles.map(formatStyleCardHtml).join('') + colors.map(formatColorCardHtml).join('');
    if (scrollEl) scrollEl.scrollLeft = 0;
    if (switchBtn) {
      switchBtn.dataset.mode = edition;
      const knob = switchBtn.querySelector('.file-mode-knob');
      if (knob) knob.textContent = editionLabel(edition);
      switchBtn.setAttribute('aria-label', `切换版本，当前：${editionLabel(edition)}`);
    }
    renderPreview();
    scheduleFormatHScroll();
    updateFormatSubtitle();
  }

  trigger.addEventListener('click', () => toggleAutoPanel('format'));
  previewInput?.addEventListener('input', renderPreview);
  previewInput?.addEventListener('focus', updateFormatSubtitle);
  previewInput?.addEventListener('blur', () => setTimeout(updateFormatSubtitle, 0));
  ['click', 'keyup', 'select', 'focus', 'blur'].forEach((ev) => {
    previewInput?.addEventListener(ev, schedulePreviewCaret);
  });
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === previewInput) schedulePreviewCaret();
  });
  previewOut?.addEventListener('click', handlePreviewClick);

  // 鼠标在预览区按住拖动时建立选区（同步到输入框并高亮预览文字）
  const updatePreviewDragSelection = (clientX, clientY) => {
    if (!previewDrag || !previewInput) return;
    const loc = locatePreviewOffset(clientX, clientY);
    if (!loc) return;
    const key = loc.lineIndex + ':' + loc.offset;
    if (key === previewDrag.lastKey) return;
    previewDrag.lastKey = key;
    const range = previewOffsetToRawRange(previewDrag.anchor, loc);
    if (!range) {
      const pos = previewDrag.caretPos;
      previewInput.setSelectionRange(pos, pos);
      return;
    }
    previewInput.setSelectionRange(range.start, range.end, range.backward ? 'backward' : 'forward');
    const focusRaw = range.backward ? range.start : range.end;
    scrollInputCaretIntoView(previewInput, focusRaw);
    schedulePreviewCaret();
  };
  const stopPreviewAutoScroll = () => {
    if (previewAutoScrollRaf) {
      cancelAnimationFrame(previewAutoScrollRaf);
      previewAutoScrollRaf = 0;
    }
  };
  const tickPreviewAutoScroll = () => {
    previewAutoScrollRaf = 0;
    if (!previewDrag || !previewOut || !previewDragPoint) return;
    const rect = previewOut.getBoundingClientRect();
    let dy = 0;
    if (previewDragPoint.y < rect.top + 14) dy = -8;
    else if (previewDragPoint.y > rect.bottom - 14) dy = 8;
    if (!dy) return;
    const before = previewOut.scrollTop;
    const max = Math.max(0, previewOut.scrollHeight - previewOut.clientHeight);
    previewOut.scrollTop = Math.max(0, Math.min(max, before + dy));
    if (previewOut.scrollTop !== before) updatePreviewDragSelection(previewDragPoint.x, previewDragPoint.y);
    previewAutoScrollRaf = requestAnimationFrame(tickPreviewAutoScroll);
  };
  const schedulePreviewAutoScroll = () => {
    if (!previewAutoScrollRaf) previewAutoScrollRaf = requestAnimationFrame(tickPreviewAutoScroll);
  };
  previewOut?.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (!previewInput || !previewEl) return;
    const loc = locatePreviewOffset(e.clientX, e.clientY);
    const pos = locatePreviewRawIndex(e.clientX, e.clientY);
    if (!loc || pos == null) return;
    e.preventDefault();
    suppressPreviewClick = true;
    previewInput.focus({ preventScroll: true });
    previewInput.setSelectionRange(pos, pos);
    scrollInputCaretIntoView(previewInput, pos);
    schedulePreviewCaret();
    previewDrag = {
      pointerId: e.pointerId,
      anchor: loc,
      lastKey: '',
      caretPos: pos,
      moved: false,
      startX: e.clientX,
      startY: e.clientY
    };
    previewDragPoint = { x: e.clientX, y: e.clientY };
    try { previewOut.setPointerCapture(e.pointerId); } catch {}
  });
  previewOut?.addEventListener('pointermove', (e) => {
    if (!previewDrag || e.pointerId !== previewDrag.pointerId) return;
    previewDragPoint = { x: e.clientX, y: e.clientY };
    if (!previewDrag.moved) {
      if (Math.hypot(e.clientX - previewDrag.startX, e.clientY - previewDrag.startY) < 3) return;
      previewDrag.moved = true;
    }
    if (e.cancelable) e.preventDefault();
    updatePreviewDragSelection(e.clientX, e.clientY);
    schedulePreviewAutoScroll();
  });
  const endPreviewDrag = (e) => {
    if (!previewDrag || (e && e.pointerId !== previewDrag.pointerId)) return;
    const drag = previewDrag;
    previewDrag = null;
    previewDragPoint = null;
    stopPreviewAutoScroll();
    try { previewOut.releasePointerCapture(drag.pointerId); } catch {}
    if (e && e.type !== 'pointercancel' && !drag.moved && previewInput) {
      previewInput.setSelectionRange(drag.caretPos, drag.caretPos);
    }
    schedulePreviewCaret();
    setTimeout(() => { suppressPreviewClick = false; }, 0);
  };
  previewOut?.addEventListener('pointerup', endPreviewDrag);
  previewOut?.addEventListener('pointercancel', endPreviewDrag);
  if (previewOut) {
    previewOut.addEventListener('scroll', scheduleFormatVScroll, { passive: true });
    if (vThumb && vTrack) {
      vThumb.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const maxScroll = Math.max(0, previewOut.scrollHeight - previewOut.clientHeight);
        if (!maxScroll) return;
        const trackH = Math.max(0, vTrack.clientHeight);
        const thumbH = vThumb.offsetHeight || 24;
        vDrag = {
          startY: e.clientY,
          startScroll: previewOut.scrollTop,
          maxTravel: Math.max(1, trackH - thumbH),
          maxScroll
        };
        vThumb.setPointerCapture(e.pointerId);
      });
      vThumb.addEventListener('pointermove', (e) => {
        if (!vDrag) return;
        const dy = e.clientY - vDrag.startY;
        previewOut.scrollTop = vDrag.startScroll + (dy / vDrag.maxTravel) * vDrag.maxScroll;
      });
      const endVDrag = () => { vDrag = null; };
      vThumb.addEventListener('pointerup', endVDrag);
      vThumb.addEventListener('pointercancel', endVDrag);
    }
    if (typeof ResizeObserver !== 'undefined') {
      const roV = new ResizeObserver(scheduleFormatVScroll);
      roV.observe(previewOut);
      roV.observe(previewEl);
    }
    window.addEventListener('resize', scheduleFormatVScroll);
  }
  if (scrollEl) {
    scrollEl.addEventListener('scroll', scheduleFormatHScroll, { passive: true });
    // 鼠标滚轮直接横向滚动卡片行（触控板横向手势同样支持）
    scrollEl.addEventListener('wheel', (e) => {
      if (e.ctrlKey) return;
      const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
      if (maxScroll <= 1) return;
      const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? scrollEl.clientWidth : 1);
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!delta) return;
      e.preventDefault();
      scrollEl.scrollLeft = Math.max(0, Math.min(maxScroll, scrollEl.scrollLeft + delta * unit));
    }, { passive: false });
    if (hThumb && hTrack) {
      hThumb.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
        if (!maxScroll) return;
        const trackW = Math.max(0, scrollEl.clientWidth - 4);
        const thumbW = hThumb.offsetWidth || 32;
        hDrag = {
          startX: e.clientX,
          startScroll: scrollEl.scrollLeft,
          maxTravel: Math.max(1, trackW - thumbW),
          maxScroll
        };
        hThumb.setPointerCapture(e.pointerId);
      });
      hThumb.addEventListener('pointermove', (e) => {
        if (!hDrag) return;
        const dx = e.clientX - hDrag.startX;
        scrollEl.scrollLeft = hDrag.startScroll + (dx / hDrag.maxTravel) * hDrag.maxScroll;
      });
      const endDrag = () => { hDrag = null; };
      hThumb.addEventListener('pointerup', endDrag);
      hThumb.addEventListener('pointercancel', endDrag);
    }
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(scheduleFormatHScroll);
      ro.observe(scrollEl);
      ro.observe(gridEl);
    }
    window.addEventListener('resize', scheduleFormatHScroll);
  }
  // 仅在按下卡片时输入框正处于聚焦状态，才记录插入目标；避免未选中输入框时误插入
  let pendingInsertInput = null;
  const captureCardInput = () => {
    const active = document.activeElement;
    return isSingleLineTextInput(active) ? active : null;
  };
  // 点击卡片时不抢走输入框焦点，保证光标/选区仍保留在原输入框
  panel.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.('.fmt-card')) return;
    e.preventDefault();
    pendingInsertInput = captureCardInput();
  });
  panel.addEventListener('mousedown', (e) => {
    if (!e.target.closest?.('.fmt-card')) return;
    e.preventDefault();
    pendingInsertInput = captureCardInput();
  });

  // ---------- 选区格式包裹与冗余 § 代码合并 ----------
  const FORMAT_STYLE_ORDER = {
    java: ['l', 'o', 'n', 'm', 'k'],
    bedrock: ['l', 'o', 'N', 'M', 'k']
  };
  const FORMAT_JAVA_COLORS = '0123456789abcdef';
  const FORMAT_BEDROCK_COLORS = '0123456789abcdefghijmnpqstuvw';

  function classifyFormatCode(ch, ed) {
    if (ch === 'r') return { kind: 'reset' };
    if (ch === 'k') return { kind: 'style', key: 'k' };
    if (ed === 'bedrock') {
      if (FORMAT_BEDROCK_COLORS.includes(ch)) return { kind: 'color', key: ch };
      if (ch === 'l' || ch === 'o') return { kind: 'style', key: ch };
      if (ch === 'N' || ch === 'M') return { kind: 'style', key: ch };
      return null;
    }
    if (FORMAT_JAVA_COLORS.includes(ch)) return { kind: 'color', key: ch };
    if (ch === 'l' || ch === 'o') return { kind: 'style', key: ch };
    if (ch === 'n' || ch === 'N') return { kind: 'style', key: 'n' };
    if (ch === 'm' || ch === 'M') return { kind: 'style', key: 'm' };
    return null;
  }

  function createDefaultFormatState() {
    return { color: null, styles: new Set() };
  }

  function cloneFormatState(state) {
    return { color: state.color, styles: new Set(state.styles) };
  }

  function applyFormatCode(state, cls) {
    if (!cls) return;
    if (cls.kind === 'color') {
      state.color = cls.key;
      state.styles.clear(); // 颜色代码会重置所有样式
    } else if (cls.kind === 'style') {
      state.styles.add(cls.key);
    } else if (cls.kind === 'reset') {
      state.color = null;
      state.styles.clear();
    }
  }

  function parseFormatState(text, ed) {
    const state = createDefaultFormatState();
    const tokens = tokenizeFormatText(text, ed, false);
    for (const t of tokens) {
      if (t.type === 'break') {
        // 预览按行独立解析，换行后格式状态重置
        state.color = null;
        state.styles.clear();
      } else if (t.type === 'code') {
        applyFormatCode(state, t.cls);
      }
    }
    return state;
  }

  function formatStateCodes(prev, target, ed) {
    const order = FORMAT_STYLE_ORDER[ed] || FORMAT_STYLE_ORDER.java;
    const targetStyles = order.filter(s => target.styles.has(s));
    const prevStyles = order.filter(s => prev.styles.has(s));
    const removed = prevStyles.some(s => !target.styles.has(s));
    const out = [];
    if (target.color === null) {
      if (prev.color === null && !removed) {
        for (const s of targetStyles) if (!prev.styles.has(s)) out.push('§' + s);
        return out;
      }
      out.push('§r');
      for (const s of targetStyles) out.push('§' + s);
      return out;
    }
    if (prev.color === target.color && !removed) {
      for (const s of targetStyles) if (!prev.styles.has(s)) out.push('§' + s);
      return out;
    }
    out.push('§' + target.color);
    for (const s of targetStyles) out.push('§' + s);
    return out;
  }

  function formatStyleCodes(state, ed) {
    const order = FORMAT_STYLE_ORDER[ed] || FORMAT_STYLE_ORDER.java;
    const out = [];
    for (const s of order) if (state.styles.has(s)) out.push('§' + s);
    return out;
  }

  // 结尾 §r 复位后，从默认状态恢复后续文本原本应有效果的代码
  function formatResetRestoreCodes(target, ed) {
    const out = ['§r'];
    if (target.color) out.push('§' + target.color);
    for (const s of formatStyleCodes(target, ed)) out.push(s);
    return out;
  }

  function tokenizeFormatText(text, ed, selected) {
    // 先按预览规则解析转义（\n 换行、\\ 还原为反斜杠），再在每行内按 mcfc 规则配对 § 代码，
    // 保证整理/插入后的预览视觉效果与解析器完全一致
    const units = [];
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === 'n') {
          units.push({ type: 'break', raw: '\\n' });
          i += 2;
          continue;
        }
        if (next === '\\') {
          units.push({ type: 'char', ch: '\\', raw: '\\\\' });
          i += 2;
          continue;
        }
        units.push({ type: 'char', ch: '\\', raw: '\\' });
        i++;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        let raw = ch;
        let len = 1;
        if (ch === '\r' && text[i + 1] === '\n') {
          raw = '\r\n';
          len = 2;
        }
        units.push({ type: 'break', raw });
        i += len;
        continue;
      }
      units.push({ type: 'char', ch, raw: ch });
      i++;
    }

    const tokens = [];
    let textRaw = '';
    const flushText = () => {
      if (textRaw) {
        tokens.push({ type: 'text', raw: textRaw, selected });
        textRaw = '';
      }
    };
    let ui = 0;
    while (ui < units.length) {
      const u = units[ui];
      if (u.type === 'break') {
        flushText();
        tokens.push({ type: 'break', raw: u.raw, selected });
        ui++;
        continue;
      }
      if (u.ch === '§' && ui + 1 < units.length && units[ui + 1].type === 'char') {
        flushText();
        const next = units[ui + 1];
        const cls = classifyFormatCode(next.ch, ed) || { kind: 'unknown' };
        tokens.push({ type: 'code', ch: next.ch, cls, raw: u.raw + next.raw, selected });
        ui += 2;
        continue;
      }
      // 可见反斜杠统一规范为 \\ 转义，避免与相邻字符拼成新的 \n / \\ 转义序列
      textRaw += u.ch === '\\' ? '\\\\' : u.raw;
      ui++;
    }
    flushText();
    return tokens;
  }

  // 合并连续且无实际效果的 § 代码，并把保护性 §r 及还原代码规整为最短形式
  function normalizeFormatTokens(tokens, ed) {
    const out = [];
    let state = createDefaultFormatState();
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok.type === 'text') {
        out.push(tok);
        i++;
        continue;
      }
      if (tok.type === 'break') {
        out.push(tok);
        // 预览逐行解析，换行后重置格式状态
        state = createDefaultFormatState();
        i++;
        continue;
      }
      const run = [];
      while (i < tokens.length && tokens[i].type === 'code') {
        run.push(tokens[i]);
        i++;
      }
      if (!run.length) continue;
      const hasProtectedReset = run.some(t => t.protectedReset);
      const nextState = cloneFormatState(state);
      for (const t of run) applyFormatCode(nextState, t.cls);
      const prevIsDefault = state.color === null && state.styles.size === 0;
      // 前面没有任何生效格式时，§r 没有可重置的效果，直接省去，只保留恢复目标状态所需的代码
      const codes = hasProtectedReset && !prevIsDefault
        ? formatResetRestoreCodes(nextState, ed)
        : formatStateCodes(state, nextState, ed);
      const allSelected = run.every(t => t.selected);
      for (const c of codes) {
        const ch = c.charAt(1);
        out.push({ type: 'code', ch, cls: classifyFormatCode(ch, ed), selected: allSelected });
      }
      state = nextState;
    }
    return out;
  }

  // 整理格式：合并全部冗余 § 代码并过滤结尾多余的 §r
  function tidyFormatValue(value) {
    const tokens = tokenizeFormatText(value, edition, false);
    const normalized = normalizeFormatTokens(tokens, edition);
    while (normalized.length) {
      const last = normalized[normalized.length - 1];
      if (last.type === 'code' && last.ch === 'r') normalized.pop();
      else break;
    }
    return normalized.map(t => (t.type === 'code' ? '§' + t.ch : t.raw)).join('');
  }

  normalizeBtn?.addEventListener('click', () => {
    if (!previewInput) return;
    const next = tidyFormatValue(previewInput.value);
    if (next === previewInput.value) {
      showToast('无需整理格式', 'info');
      return;
    }
    previewInput.value = next;
    try { previewInput.setSelectionRange(next.length, next.length); } catch (e) {}
    previewInput.dispatchEvent(new Event('input', { bubbles: true }));
    showToast('已整理格式', 'success');
  });
  inputCopyBtn?.addEventListener('click', () => {
    const value = previewInput ? previewInput.value : '';
    if (!value) {
      showToast('没有可复制的内容', 'info');
      return;
    }
    copyCodeEditorText(value)
      .then(() => showToast('已复制到剪贴板', 'success'))
      .catch(() => showToast('复制失败', 'error'));
  });

  // 选中文字时：开头插入所选代码，结尾插入 §r，并在 §r 后还原后续文本原有格式
  function insertCodeWithSelection(target, code, start, end) {
    const ed = edition;
    const value = target.value;
    const prefix = value.slice(0, start);
    const selectedText = value.slice(start, end);
    const suffix = value.slice(end);
    const activeAfter = parseFormatState(value.slice(0, end), ed);

    const tokens = [];
    tokens.push(...tokenizeFormatText(prefix, ed, false));
    const codeCh = code.charAt(1);
    const clickedCls = classifyFormatCode(codeCh, ed);
    // 插入颜色代码时保留当前位置已有的样式，避免颜色重置粗体/斜体等格式
    const insertedCodeChars = [codeCh];
    if (clickedCls && clickedCls.kind === 'color') {
      const activeBefore = parseFormatState(prefix, ed);
      for (const sc of formatStyleCodes(activeBefore, ed)) insertedCodeChars.push(sc.charAt(1));
    }
    for (const ch of insertedCodeChars) {
      tokens.push({ type: 'code', ch, cls: classifyFormatCode(ch, ed), selected: false });
    }
    // 点击 §r 且存在选区时，直接清除选区内所有格式代码，实现整段重置
    const isResetClick = clickedCls && clickedCls.kind === 'reset';
    let selectedTokens = tokenizeFormatText(selectedText, ed, true);
    if (isResetClick) {
      selectedTokens = selectedTokens.filter(t => t.type !== 'code');
    } else if (clickedCls && clickedCls.kind === 'color') {
      // 对选区应用颜色时，统一替换选区内已有的颜色代码，避免旧颜色覆盖新颜色
      selectedTokens = selectedTokens.map(t => (
        t.type === 'code' && t.cls && t.cls.kind === 'color'
          ? { type: 'code', ch: codeCh, cls: clickedCls, selected: true }
          : t
      ));
    } else if (clickedCls && clickedCls.kind === 'style') {
      // 对选区应用样式时，选区内颜色代码会重置样式，在其后补回所选样式码
      const expanded = [];
      for (const t of selectedTokens) {
        expanded.push(t);
        if (t.type === 'code' && t.cls && t.cls.kind === 'color') {
          expanded.push({ type: 'code', ch: codeCh, cls: clickedCls, selected: true });
        }
      }
      selectedTokens = expanded;
    }
    // 选区内包含 §r 时，在其后补回所选的格式代码，保证选区后半段仍保持所选效果；
    // 补回后同样参与冗余合并，若与 §r 前状态一致则整段一并过滤
    for (const t of selectedTokens) {
      tokens.push(t);
      if (t.type === 'code' && t.cls && t.cls.kind === 'reset') {
        tokens.push({ type: 'code', ch: codeCh, cls: clickedCls, selected: true });
      }
    }
    tokens.push({ type: 'code', ch: 'r', cls: { kind: 'reset' }, selected: false, protectedReset: true });
    if (suffix.length) {
      const order = FORMAT_STYLE_ORDER[ed] || FORMAT_STYLE_ORDER.java;
      const restoreCodes = [];
      if (activeAfter.color) restoreCodes.push('§' + activeAfter.color);
      for (const s of order) if (activeAfter.styles.has(s)) restoreCodes.push('§' + s);
      for (const rc of restoreCodes) {
        const ch = rc.charAt(1);
        tokens.push({ type: 'code', ch, cls: classifyFormatCode(ch, ed), selected: false });
      }
    }
    tokens.push(...tokenizeFormatText(suffix, ed, false));

    const normalized = normalizeFormatTokens(tokens, ed);
    // 过滤结果末尾多余的 §r
    while (normalized.length) {
      const last = normalized[normalized.length - 1];
      if (last.type === 'code' && last.ch === 'r') normalized.pop();
      else break;
    }
    let result = '';
    let newStart = -1;
    let newEnd = -1;
    for (const t of normalized) {
      const raw = t.type === 'code' ? '§' + t.ch : t.raw;
      if (t.selected) {
        if (newStart < 0) newStart = result.length;
        newEnd = result.length + raw.length;
      }
      result += raw;
    }
    if (newStart < 0) {
      newStart = newEnd = Math.min(result.length, start + code.length);
    }
    target.value = result;
    target.setSelectionRange(newStart, newEnd, 'forward');
    target.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function insertCodeAtFocusedInput(code) {
    const active = document.activeElement;
    const target = isSingleLineTextInput(active) ? active : pendingInsertInput;
    pendingInsertInput = null;
    // 仅当输入框当前仍聚焦（或按下卡片瞬间正聚焦）时才插入
    if (!target || !target.isConnected || target.disabled || target.readOnly) return false;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    if (active !== target) target.focus({ preventScroll: true });
    if (end > start) {
      insertCodeWithSelection(target, code, start, end);
    } else {
      // 非选区插入同样走格式整理：相邻颜色标签只保留最后一个，并合并冗余代码
      const ed = edition;
      const value = target.value;
      const prefixTokens = tokenizeFormatText(value.slice(0, start), ed, false);
      const suffixTokens = tokenizeFormatText(value.slice(start), ed, false);
      for (const t of suffixTokens) t.fromSuffix = true;
      const codeCh = code.charAt(1);
      const cls = classifyFormatCode(codeCh, ed);
      const insertedChars = [codeCh];
      // 插入颜色时保留光标前已有样式
      if (cls && cls.kind === 'color') {
        const activeBefore = parseFormatState(value.slice(0, start), ed);
        for (const sc of formatStyleCodes(activeBefore, ed)) insertedChars.push(sc.charAt(1));
      }
      const tokens = prefixTokens;
      for (const ch of insertedChars) {
        tokens.push({ type: 'code', ch, cls: classifyFormatCode(ch, ed), selected: false });
      }
      tokens.push(...suffixTokens);
      const normalized = normalizeFormatTokens(tokens, ed);
      let result = '';
      let caret = -1;
      for (const t of normalized) {
        const raw = t.type === 'code' ? '§' + t.ch : t.raw;
        if (caret < 0 && t.fromSuffix && t.type !== 'code') caret = result.length;
        result += raw;
      }
      if (caret < 0) caret = result.length;
      target.value = result;
      target.setSelectionRange(caret, caret);
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  }

  panel.addEventListener('click', (e) => {
    const card = e.target.closest?.('.fmt-card');
    if (!card || !panel.contains(card)) return;
    const code = card.dataset.copy;
    if (!code) return;
    const inserted = insertCodeAtFocusedInput(code);
    pendingInsertInput = null;
    if (inserted) {
      showToast(`已插入 ${code}`, 'success');
      return;
    }
    copyCodeEditorText(code)
      .then(() => showToast(`已复制 ${code}`, 'success'))
      .catch(() => showToast('复制失败', 'error'));
  });
  switchBtn?.addEventListener('click', (e) => {
    let next = edition;
    if (!e.detail) {
      // 键盘触发的 click 没有坐标，直接切换版本
      next = edition === 'java' ? 'bedrock' : 'java';
    } else {
      const rect = switchBtn.getBoundingClientRect();
      const pos = Math.max(0, Math.min(0.9999, (e.clientX - rect.left) / rect.width));
      next = pos < 0.5 ? 'java' : 'bedrock';
    }
    if (next !== edition) {
      edition = next;
      render();
    }
  });
  render();
  formatPanelController = { render };
})();

// 工具栏通用动作：清空 / 复制 / 派发整理格式事件
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('.code-editor-btn[data-code-action]');
  if (!btn) return;
  const editor = btn.closest('.code-editor');
  const textarea = editor?.querySelector('textarea');
  if (!textarea) return;
  const action = btn.dataset.codeAction;
  if (action === 'undo') {
    undoCodeEditor(editor);
  } else if (action === 'clear') {
    if (textarea.value) {
      recordCodeEditorUndo(editor);
      textarea.value = '';
      resetCodeEditorHorizontalOffset(textarea);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    textarea.focus();
  } else if (action === 'copy') {
    if (!textarea.value) { showToast('没有可复制的内容', 'info'); return; }
    copyCodeEditorText(textarea.value)
      .then(() => showToast('已复制到剪贴板', 'success'))
      .catch(() => showToast('复制失败', 'error'));
  } else if (action === 'unicode') {
    const decoded = decodeUnicodeInJsonCode(textarea.value);
    if (decoded === textarea.value) { showToast('没有可解码的 Unicode 转义', 'info'); return; }
    recordCodeEditorUndo(editor);
    textarea.value = decoded;
    resetCodeEditorHorizontalOffset(textarea);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (action === 'format') {
    textarea.dispatchEvent(new CustomEvent('code-editor-format', { bubbles: true }));
  } else if (action === 'fullscreen') {
    toggleCodeEditorFullscreen(editor);
  }
});

// 文件弹窗：选择文件用途、上传/粘贴 JSON、组合生成卡片
// 提供译名文件当前状态，供下载弹窗的规则列表初始化使用
let downloadRuleProvider = null;
const fileBtn = document.getElementById('file-btn');
const fileModal = document.getElementById('file-modal');
const fileList = document.getElementById('file-list');
if (fileBtn && fileModal && fileList) {
  const fileTitle = document.getElementById('file-modal-title');
  const originalOnlyCheck = document.getElementById('file-original-only');
  const mainView = document.getElementById('file-main-view');
  const uploadView = document.getElementById('file-upload-view');
  const pasteView = document.getElementById('file-paste-view');
  const uploadBtn = document.getElementById('file-upload-btn');
  const pasteBtn = document.getElementById('file-paste-btn');
  const cancelBtn = document.getElementById('file-cancel-btn');
  const applyBtn = document.getElementById('file-apply-btn');
  const uploadInput = document.getElementById('file-upload-input');
  const uploadName = document.getElementById('file-upload-name');
  const uploadCandidates = document.getElementById('file-upload-candidates');
  const uploadCandidatesTitle = document.getElementById('file-upload-candidates-title');
  const uploadCandidateList = document.getElementById('file-upload-candidate-list');
  const uploadCandidateScrollbar = uploadCandidateList
    ? createOverlayScrollbar(() => uploadCandidateList, [uploadCandidateList], [uploadCandidateList], 115)
    : null;
  // 文件列表内容超出时显示全站统一的覆盖式滚动条
  const fileListScrollbar = createOverlayScrollbar(() => fileList, [fileList], [fileList], 115);
  const uploadErrorEl = document.getElementById('file-upload-error');
  const uploadCancelBtn = document.getElementById('file-upload-cancel');
  const uploadRepickBtn = document.getElementById('file-upload-repick');
  const uploadConfirmBtn = document.getElementById('file-upload-confirm');
  const pasteName = document.getElementById('file-paste-name');
  const pasteCode = document.getElementById('file-paste-code');
  const pasteStatus = document.getElementById('file-paste-status');
  const pasteCancelBtn = document.getElementById('file-paste-cancel');
  const pasteConfirmBtn = document.getElementById('file-paste-confirm');

  // 文件列表顺序即组合顺序：Java 版 / 基岩版内置原文、译文在前，用户添加的文件依次追加
  const fileRecords = [
    { id: 'english', name: '英文原文（Java版）' },
    { id: 'standard', name: '官方译名（Java版）' },
    { id: 'bedrock-english', name: '英文原文（基岩版）' },
    { id: 'bedrock-standard', name: '官方译名（基岩版）' }
  ];
  // 各文件当前实际用途，开关状态统一由这里读取渲染；基岩版内置文件默认禁用
  const fileModes = {
    english: 'source',
    standard: 'translation',
    'bedrock-english': 'disabled',
    'bedrock-standard': 'disabled'
  };
  const BUILTIN_FILE_IDS = new Set(['english', 'standard', 'bedrock-english', 'bedrock-standard']);
  const BEDROCK_FILE_IDS = new Set(['bedrock-english', 'bedrock-standard']);
  const FILE_MODE_ORDER = ['source', 'translation', 'disabled'];
  const FILE_MODE_LABELS = { source: '原文', translation: '译文', disabled: '禁用' };
  let uploadSeq = 0;
  let uploadState = null; // { filename, size, candidates, selected, data }
  let uploadToken = 0;    // 防止异步解析结果覆盖后选文件
  let pasteValidateTimer = 0;
  let pasteFormatting = false;
  let editingFileId = null;
  let editingCandidateIdx = null;

  function renderFileModes() {
    fileList.querySelectorAll('.file-item').forEach(item => {
      const mode = fileModes[item.dataset.file] || 'source';
      const sw = item.querySelector('.file-mode-switch');
      if (sw) {
        sw.dataset.mode = mode;
        sw.setAttribute('aria-label', `切换用途，当前：${FILE_MODE_LABELS[mode]}`);
        const knob = sw.querySelector('.file-mode-knob');
        if (knob) knob.textContent = FILE_MODE_LABELS[mode];
      }
      item.classList.toggle('is-disabled', mode === 'disabled');
    });
  }

  function renderFileList() {
    const scrollTop = fileList.scrollTop;
    const icons = {
      delete: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>',
      edit: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 20l4-1L19 8l-3-3L5 16l-1 4zM14 6l3 3"/></svg>',
      copy: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="9" width="11" height="11"/><path d="M5 15H4V4h11v1"/></svg>',
      up: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
      down: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M6 13l6 6 6-6"/></svg>'
    };
    fileList.innerHTML = fileRecords.map((record, idx) => {
      const mode = fileModes[record.id];
      const name = escapeHtml(record.name);
      const isBuiltin = BUILTIN_FILE_IDS.has(record.id);
      const data = getFileData(record);
      const count = data ? Object.keys(data).length : 0;
      let countLabel = `${count} 条`;
      if (BEDROCK_FILE_IDS.has(record.id) && !count) {
        countLabel = officialBedrockLoading ? '加载中…' : (officialBedrockLoaded ? '0 条' : '未加载');
      }
      return `<li class="file-item px-box${mode === 'disabled' ? ' is-disabled' : ''}" data-file="${escapeHtml(record.id)}">`
        + '<div class="file-main">'
        + `<div class="file-modes" role="group" aria-label="${name}用途">`
        + `<button type="button" class="file-mode-switch" data-mode="${mode}" data-no-tip aria-label="切换用途，当前：${FILE_MODE_LABELS[mode] || mode}">`
        + '<span class="file-mode-track" aria-hidden="true">'
        + '<span class="file-mode-label">原文</span>'
        + '<span class="file-mode-label">译文</span>'
        + '<span class="file-mode-label">禁用</span>'
        + '</span>'
        + `<span class="file-mode-knob" aria-hidden="true">${FILE_MODE_LABELS[mode] || mode}</span>`
        + '</button>'
        + '</div>'
        + '<span class="file-title">'
        + `<span class="file-name" data-tip="${name}">${name}</span>`
        + `<span class="file-count">${countLabel}</span>`
        + '</span>'
        + '</div>'
        + '<div class="file-actions">'
        + (isBuiltin ? '' : `<button type="button" class="file-action-btn" data-action="delete" data-tip="删除" aria-label="删除">${icons.delete}</button>`)
        + (isBuiltin ? '' : `<button type="button" class="file-action-btn" data-action="edit" data-tip="编辑" aria-label="编辑">${icons.edit}</button>`)
        + `<button type="button" class="file-action-btn" data-action="copy" data-tip="复制" aria-label="复制">${icons.copy}</button>`
        + `<button type="button" class="file-action-btn" data-action="up" data-tip="上移" aria-label="上移"${idx === 0 ? ' disabled' : ''}>${icons.up}</button>`
        + `<button type="button" class="file-action-btn" data-action="down" data-tip="下移" aria-label="下移"${idx === fileRecords.length - 1 ? ' disabled' : ''}>${icons.down}</button>`
        + '</div></li>';
    }).join('');
    fileList.scrollTop = scrollTop;
    renderFileModes();
  }

  function uniqueFileName(baseName, excludeId = null) {
    const used = new Set(fileRecords.filter(r => r.id !== excludeId).map(r => r.name));
    if (!used.has(baseName)) return baseName;
    let index = 2;
    let candidate = `${baseName} (${index})`;
    while (used.has(candidate)) {
      index++;
      candidate = `${baseName} (${index})`;
    }
    return candidate;
  }

  let fileShakeTimer = 0;
  function shakeFileList() {
    fileList.classList.remove('denied');
    void fileList.offsetWidth; // 重启抖动动画
    fileList.classList.add('denied');
    clearTimeout(fileShakeTimer);
    // 动画结束后移除类名，避免弹窗关闭再打开时重新播放抖动
    fileShakeTimer = setTimeout(() => fileList.classList.remove('denied'), 320);
  }

  function moveFileRecord(id, delta) {
    const idx = fileRecords.findIndex(r => r.id === id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= fileRecords.length) return;
    reorderListWithMotion(fileList, '.file-item', 'file', id, () => {
      [fileRecords[idx], fileRecords[target]] = [fileRecords[target], fileRecords[idx]];
      renderFileList();
    });
  }

  function copyFileRecord(id) {
    const idx = fileRecords.findIndex(r => r.id === id);
    if (idx < 0) return;
    const source = fileRecords[idx];
    const sourceData = getFileData(source);
    if (BUILTIN_FILE_IDS.has(source.id) && !Object.keys(sourceData).length) {
      showToast('内置数据尚未加载完成，请稍后再试', 'info');
      return;
    }
    const newId = 'upload-' + (++uploadSeq);
    const record = {
      id: newId,
      name: uniqueFileName(source.name),
      data: { ...sourceData }
    };
    fileRecords.splice(idx + 1, 0, record);
    fileModes[newId] = 'disabled';
    renderFileList();
    const copiedEl = Array.from(fileList.querySelectorAll('.file-item'))
      .find(el => el.dataset.file === newId);
    if (copiedEl) {
      const itemRect = copiedEl.getBoundingClientRect();
      const listRect = fileList.getBoundingClientRect();
      if (itemRect.bottom > listRect.bottom) fileList.scrollTop += itemRect.bottom - listRect.bottom + 4;
      else if (itemRect.top < listRect.top) fileList.scrollTop -= listRect.top - itemRect.top + 4;
    }
    showToast(`已复制文件：${record.name}`, 'success');
  }

  function deleteFileRecord(id) {
    if (BUILTIN_FILE_IDS.has(id)) return;
    const idx = fileRecords.findIndex(r => r.id === id);
    if (idx < 0) return;
    const mode = fileModes[id];
    const activeOthers = Object.entries(fileModes).some(([key, value]) => key !== id && value !== 'disabled');
    if (mode !== 'disabled' && !activeOthers) {
      shakeFileList();
      showToast('至少保留一个未禁用的文件', 'info');
      return;
    }
    fileRecords.splice(idx, 1);
    delete fileModes[id];
    renderFileList();
  }

  function showFileView(view) {
    hideCodeCompletion();
    if (view !== 'paste') exitCodeEditorFullscreen();
    mainView.hidden = view !== 'main';
    uploadView.hidden = view !== 'upload';
    pasteView.hidden = view !== 'paste';
    fileTitle.textContent = view === 'upload' ? '上传文件' : view === 'paste' ? '粘贴JSON' : '译名文件';
    requestAnimationFrame(() => {
      pasteCode?._codeScrollbarsUpdate?.();
      uploadCandidateScrollbar?.schedule();
      fileListScrollbar?.schedule();
    });
  }

  let fileModalSnapshot = null;

  function snapshotFileState() {
    return {
      records: fileRecords.map(record => ({ ...record })),
      modes: { ...fileModes },
      originalOnly: !!(originalOnlyCheck && originalOnlyCheck.checked)
    };
  }

  function restoreFileState(snapshot) {
    if (!snapshot) return;
    fileRecords.splice(0, fileRecords.length, ...snapshot.records.map(record => ({ ...record })));
    Object.keys(fileModes).forEach(key => { delete fileModes[key]; });
    Object.assign(fileModes, snapshot.modes);
    if (originalOnlyCheck) originalOnlyCheck.checked = snapshot.originalOnly;
    renderFileList();
  }

  function closeFileModal() {
    fileModal.hidden = true;
    fileModalSnapshot = null;
    uploadToken++;
    uploadState = null;
    editingFileId = null;
    editingCandidateIdx = null;
    clearTimeout(pasteValidateTimer);
    showFileView('main');
  }

  fileBtn.addEventListener('click', () => {
    fileModalSnapshot = snapshotFileState();
    editingFileId = null;
    editingCandidateIdx = null;
    // 每次打开文件页面都回到列表顶部，避免沿用上次的滚动位置；同时清理残留的抖动类
    fileList.scrollTop = 0;
    fileList.classList.remove('denied');
    if (!officialBedrockLoaded) {
      loadBedrockOfficialData().then(() => {
        if (!fileModal.hidden) renderFileList();
      });
    }
    renderFileList();
    showFileView('main');
    fileModal.hidden = false;
  });
  fileModal.addEventListener('click', (e) => { if (e.target === fileModal) closeFileModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !fileModal.hidden) closeFileModal();
  });
  fileList.addEventListener('click', (e) => {
    const actionBtn = e.target.closest('.file-action-btn');
    if (actionBtn) {
      const item = actionBtn.closest('.file-item');
      const id = item.dataset.file;
      const action = actionBtn.dataset.action;
      if (action === 'delete') deleteFileRecord(id);
      else if (action === 'edit') {
        const record = fileRecords.find(r => r.id === id);
        if (record) openEditFile(record);
      } else if (action === 'copy') copyFileRecord(id);
      else if (action === 'up') moveFileRecord(id, -1);
      else if (action === 'down') moveFileRecord(id, 1);
      return;
    }
    const sw = e.target.closest('.file-mode-switch');
    if (!sw) return;
    const item = sw.closest('.file-item');
    const file = item.dataset.file;
    const current = fileModes[file] || 'source';
    let next = current;
    if (!e.detail) {
      // 键盘触发的 click 没有坐标，按顺序循环切换
      next = FILE_MODE_ORDER[(FILE_MODE_ORDER.indexOf(current) + 1) % FILE_MODE_ORDER.length];
    } else {
      // 点击滑轨上对应文字的位置，滑块直接定位到该选项
      const track = sw.querySelector('.file-mode-track') || sw;
      const rect = track.getBoundingClientRect();
      const idx = Math.floor(((e.clientX - rect.left) / rect.width) * 3);
      next = FILE_MODE_ORDER[Math.min(2, Math.max(0, idx))];
    }
    if (next === current) return;
    if (next === 'disabled') {
      // 所有文件中至少保留一个非禁用状态
      const activeFiles = Object.entries(fileModes)
        .filter(([key, value]) => key !== file && value !== 'disabled');
      if (activeFiles.length === 0 && fileModes[file] !== 'disabled') {
        shakeFileList();
        showToast('至少保留一个未禁用的文件', 'info');
        return;
      }
    }
    fileModes[file] = next;
    renderFileModes();
  });

  // ---------- 解析工具 ----------
  function isTranslationObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    if (!keys.length) return false;
    return keys.every(k => typeof value[k] === 'string');
  }

  function decodeUnicodeText(str) {
    return str.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  function applyUnicodeOption(data, decode) {
    if (!decode) return data;
    const out = {};
    for (const [k, v] of Object.entries(data)) {
      out[k] = typeof v === 'string' ? decodeUnicodeText(v) : v;
    }
    return out;
  }

  // 关闭 Unicode 解码时，把 JSON 源码里的 \uXXXX 转义保留为字面量文本
  function preserveUnicodeEscapes(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch !== '\\') { out += ch; continue; }
      let j = i;
      while (j < text.length && text[j] === '\\') j++;
      const count = j - i;
      const hex = text.slice(j + 1, j + 5);
      if (count % 2 === 1 && text[j] === 'u' && /^[0-9a-fA-F]{4}$/.test(hex)) {
        out += '\\'.repeat(count + 1) + 'u' + hex;
        i = j + 4;
      } else {
        out += '\\'.repeat(count);
        i = j - 1;
      }
    }
    return out;
  }

  function parseJsonTextWithOption(text, decode) {
    const parsed = JSON.parse(decode ? text : preserveUnicodeEscapes(text));
    if (!isTranslationObject(parsed)) {
      throw new Error('该 JSON 不符合译名文件标准（需为键值均为字符串的对象）');
    }
    return decode ? applyUnicodeOption(parsed, true) : parsed;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function setUploadError(msg) {
    uploadErrorEl.textContent = msg || '';
    uploadErrorEl.hidden = !msg;
  }

  function renderUploadCandidates() {
    const hasCandidates = !!(uploadState && uploadState.candidates.length);
    uploadCandidates.hidden = !hasCandidates;
    uploadCandidateList.innerHTML = '';
    if (!hasCandidates) {
      uploadCandidateScrollbar?.schedule();
      return;
    }
    uploadCandidatesTitle.textContent = `压缩包内找到 ${uploadState.candidates.length} 个有效译名文件，请选择要解析的文件`;
    const pencilIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 20l4-1L19 8l-3-3L5 16l-1 4zM14 6l3 3"/></svg>';
    uploadState.candidates.forEach((cand, idx) => {
      const selected = uploadState.selected === idx;
      const card = document.createElement('div');
      card.className = 'file-candidate-card px-box' + (selected ? ' is-selected' : '');
      card.dataset.index = String(idx);
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.setAttribute('aria-pressed', String(selected));
      const pathParts = cand.path.split('/');
      const fileName = pathParts.pop() || cand.path;
      const location = pathParts.join('/');
      const count = Object.keys(cand.data).length;
      const metaText = `${count} 条${location ? ` · ${location}` : ''}`;
      card.innerHTML = `<div class="file-candidate-info">`
        + `<span class="file-candidate-path" data-tip="${escapeHtml(cand.path)}">${escapeHtml(fileName)}</span>`
        + `<span class="file-candidate-meta" data-tip="${escapeHtml(cand.path)}">${escapeHtml(metaText)}</span>`
        + '</div>'
        + `<button type="button" class="file-candidate-edit file-action-btn" data-candidate-edit="${idx}" data-tip="编辑" aria-label="编辑">${pencilIcon}</button>`;
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-candidate-edit]')) return;
        selectUploadCandidate(idx);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectUploadCandidate(idx);
        }
      });
      card.querySelector('[data-candidate-edit]').addEventListener('click', (e) => {
        e.stopPropagation();
        openEditCandidate(idx);
      });
      uploadCandidateList.appendChild(card);
    });
    uploadCandidateScrollbar?.schedule();
  }

  function openEditCandidate(idx) {
    if (!uploadState || !uploadState.candidates[idx]) return;
    editingFileId = null;
    editingCandidateIdx = idx;
    clearTimeout(pasteValidateTimer);
    pasteName.value = uploadName.value.trim() || uploadState.filename.replace(/\.(json|lang|zip|mcpack)$/i, '');
    const cand = uploadState.candidates[idx];
    let text;
    try {
      text = formatJsonCode(cand.raw);
    } catch (err) {
      text = JSON.stringify(cand.data, null, 2);
    }
    pasteCode.value = text;
    resetCodeEditorHorizontalOffset(pasteCode);
    pasteCode.setSelectionRange(0, 0);
    pasteCode.scrollTop = 0;
    resetCodeEditorUndo(pasteCode.closest('.code-editor'));
    setPasteStatus('');
    setCodeEditorError(pasteCode, null);
    showFileView('paste');
    fileTitle.textContent = '编辑待选文件';
    pasteName.focus();
  }

  function selectUploadCandidate(idx) {
    if (!uploadState) return;
    uploadState.selected = idx;
    uploadState.data = uploadState.candidates[idx].data;
    uploadState.raw = uploadState.candidates[idx].raw;
    setUploadError('');
    renderUploadCandidates();
  }

  // .lang 为 Minecraft 的 key=value 文本格式，转换为与 JSON 文件一致的字符串键值对象
  function parseLangText(text) {
    const data = {};
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!key) continue;
      data[key] = line.slice(eq + 1).trim();
    }
    return data;
  }

  async function parseUploadedFile(file) {
    const lower = (file.name || '').toLowerCase();
    if (lower.endsWith('.json')) {
      let text;
      try {
        text = await file.text();
      } catch (err) {
        throw new Error('读取文件失败：' + err.message);
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        throw new Error('JSON 解析失败：' + err.message);
      }
      if (!isTranslationObject(data)) {
        throw new Error('该 JSON 不符合译名文件标准（需为键值均为字符串的对象）');
      }
      return { raw: text, data };
    }
    if (lower.endsWith('.lang')) {
      let text;
      try {
        text = await file.text();
      } catch (err) {
        throw new Error('读取文件失败：' + err.message);
      }
      const data = parseLangText(text);
      if (!isTranslationObject(data)) {
        throw new Error('该 .lang 文件中未找到有效的译名条目');
      }
      return { raw: JSON.stringify(data, null, 2), data };
    }
    if (lower.endsWith('.zip') || lower.endsWith('.mcpack')) {
      if (typeof JSZip === 'undefined') throw new Error('JSZip 未加载，无法解析压缩包文件');
      let zip;
      try {
        zip = await JSZip.loadAsync(await file.arrayBuffer());
      } catch (err) {
        throw new Error('压缩包解析失败：' + err.message);
      }
      const candidates = [];
      for (const [path, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const lowerPath = path.toLowerCase();
        const isJson = lowerPath.endsWith('.json');
        const isLang = lowerPath.endsWith('.lang');
        if (!isJson && !isLang) continue;
        let text;
        try { text = await entry.async('string'); } catch { continue; }
        if (isJson) {
          let data;
          try { data = JSON.parse(text); } catch { continue; }
          if (isTranslationObject(data)) candidates.push({ path, raw: text, data });
        } else {
          const data = parseLangText(text);
          if (isTranslationObject(data)) candidates.push({ path, raw: JSON.stringify(data, null, 2), data });
        }
      }
      return { candidates };
    }
    throw new Error('仅支持上传 .json、.lang、.zip 或 .mcpack 文件');
  }

  // ---------- 上传文件 ----------
  uploadInput.addEventListener('change', async () => {
    const file = uploadInput.files && uploadInput.files[0];
    uploadInput.value = '';
    if (!file) return;
    const token = ++uploadToken;
    uploadState = {
      filename: file.name,
      size: file.size,
      candidates: [],
      selected: null,
      data: null,
      raw: null
    };
    uploadName.value = file.name.replace(/\.(json|lang|zip|mcpack)$/i, '');
    uploadCandidates.hidden = false;
    uploadCandidatesTitle.textContent = '正在解析文件…';
    uploadCandidateList.innerHTML = '';
    setUploadError('');
    showFileView('upload');
    try {
      const result = await parseUploadedFile(file);
      if (token !== uploadToken) return;
      const candidates = result.candidates || [{ path: file.name, raw: result.raw, data: result.data }];
      uploadState.candidates = candidates;
      if (candidates.length) {
        selectUploadCandidate(0); // 可用 JSON 默认选中第一项
      } else {
        const msg = '压缩包内未找到符合译名文件标准的 JSON 或 LANG 文件';
        setUploadError(msg);
        renderUploadCandidates();
        showToast(msg, 'error');
      }
    } catch (err) {
      if (token !== uploadToken) return;
      uploadState.data = null;
      uploadState.candidates = [];
      renderUploadCandidates();
      setUploadError(err.message);
      showToast(err.message, 'error');
    }
  });

  uploadBtn.addEventListener('click', () => uploadInput.click());
  uploadRepickBtn.addEventListener('click', () => uploadInput.click());
  uploadCancelBtn.addEventListener('click', () => {
    uploadToken++;
    uploadState = null;
    setUploadError('');
    showFileView('main');
  });
  uploadConfirmBtn.addEventListener('click', () => {
    if (!uploadState) { setUploadError('请先选择文件'); return; }
    const name = uploadName.value.trim();
    if (!name) { setUploadError('请输入文件名称'); uploadName.focus(); return; }
    if (!uploadState.data || uploadState.raw == null) {
      setUploadError(uploadState.candidates.length > 1 ? '请选择要解析的译名文件' : '文件尚未成功解析，请重新上传');
      return;
    }
    let data;
    try {
      data = parseJsonTextWithOption(uploadState.raw, true);
    } catch (err) {
      setUploadError(err.message);
      return;
    }
    const added = addFileRecord(name, data);
    uploadToken++;
    uploadState = null;
    setUploadError('');
    showFileView('main');
    showToast(`已添加文件：${added.name}`, 'success');
  });

  // ---------- 粘贴 JSON ----------
  function setPasteStatus(text, isOk) {
    pasteStatus.textContent = text || '';
    pasteStatus.hidden = !text;
    pasteStatus.classList.toggle('is-ok', !!isOk);
  }

  let pasteValidationCacheValue = null;
  let pasteValidationCacheResult = null;

  function analyzePasteContent() {
    const text = pasteCode.value;
    if (pasteValidationCacheResult && pasteValidationCacheValue === text) {
      return pasteValidationCacheResult;
    }
    const result = analyzePasteContentUncached(text);
    pasteValidationCacheValue = text;
    pasteValidationCacheResult = result;
    return result;
  }

  // 先尝试原生 JSON.parse，仅解析失败时才执行全量词法分析以生成友好错误提示
  function analyzePasteContentUncached(text) {
    if (!text.trim()) return { empty: true, errors: [], data: null };
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (err) {
      const analysis = analyzeJsonCode(text);
      let errors = analysis.errors;
      if (!errors.length) {
        const index = extractJsonErrorIndex(err.message, text);
        errors = [{
          index,
          end: Math.min(text.length, index + 1),
          message: 'JSON 格式错误：' + err.message
        }];
      }
      return { empty: false, errors, data: null };
    }
    if (!isTranslationObject(data)) {
      const analysis = analyzeJsonCode(text);
      const firstTok = analysis.tokens[0];
      const index = firstTok ? firstTok.start : 0;
      const end = firstTok ? firstTok.end : Math.min(text.length, 1);
      return {
        empty: false,
        errors: [{ index, end, message: 'JSON 顶层需为对象，且所有值都必须是字符串' }],
        data: null
      };
    }
    return { empty: false, errors: [], data };
  }

  function applyPasteResult(result) {
    if (result.empty) {
      setPasteStatus('');
      setCodeEditorError(pasteCode, null);
      return;
    }
    const firstError = result.errors[0];
    if (firstError) {
      const pos = getLineColumnPosition(pasteCode.value, firstError.index);
      const total = result.errors.length;
      const more = total > 1 ? `，共 ${total} 处问题，已标出第一处` : '';
      setPasteStatus(`第 ${pos.line} 行 ${pos.column} 列：${firstError.message}${more}`, false);
      setCodeEditorError(pasteCode, firstError);
      return;
    }
    setPasteStatus(`格式正确：共 ${Object.keys(result.data || {}).length} 条译名`, true);
    setCodeEditorError(pasteCode, null);
  }

  function refreshPasteValidation() {
    applyPasteResult(analyzePasteContent());
  }

  function formatPasteJson() {
    if (pasteFormatting) return;
    if (!pasteCode.value.trim()) {
      setPasteStatus('请输入 JSON 内容', false);
      setCodeEditorError(pasteCode, null);
      pasteCode.focus();
      return;
    }
    // 先让「正在整理」提示完成渲染，再在下一帧执行整理，避免大 JSON 阻塞点击反馈
    pasteFormatting = true;
    const source = pasteCode.value;
    setPasteStatus('正在整理格式…', true);
    requestAnimationFrame(() => {
      setTimeout(() => {
        pasteFormatting = false;
        if (pasteCode.value !== source) {
          refreshPasteValidation();
          return;
        }
        // 容错整理：保留原始字符串转义（不自动解码 Unicode），存在语法错误时也尽量整理
        const formatted = formatJsonCode(source);
        if (formatted !== source) recordCodeEditorUndo(pasteCode.closest('.code-editor'));
        pasteCode.value = formatted;
        resetCodeEditorHorizontalOffset(pasteCode);
        pasteCode.setSelectionRange(0, 0);
        pasteCode.scrollTop = 0;
        refreshPasteValidation();
        pasteCode.focus();
      }, 0);
    });
  }

  pasteBtn.addEventListener('click', () => {
    editingFileId = null;
    editingCandidateIdx = null;
    clearTimeout(pasteValidateTimer);
    pasteName.value = '';
    pasteCode.value = '';
    resetCodeEditorHorizontalOffset(pasteCode);
    resetCodeEditorUndo(pasteCode.closest('.code-editor'));
    setPasteStatus('');
    setCodeEditorError(pasteCode, null);
    showFileView('paste');
    pasteName.focus();
  });
  pasteCode.addEventListener('input', () => {
    if (pasteCode._codeError) {
      pasteCode._codeError = null;
      pasteCode.closest('.code-editor')?.classList.remove('has-error');
    }
    clearTimeout(pasteValidateTimer);
    pasteValidateTimer = setTimeout(refreshPasteValidation, 300);
  });
  pasteCode.addEventListener('code-editor-submit', () => pasteConfirmBtn.click());
  pasteCode.addEventListener('code-editor-format', formatPasteJson);
  pasteCancelBtn.addEventListener('click', () => {
    if (editingCandidateIdx != null) {
      editingCandidateIdx = null;
      clearTimeout(pasteValidateTimer);
      setPasteStatus('');
      setCodeEditorError(pasteCode, null);
      showFileView('upload');
      return;
    }
    editingFileId = null;
    clearTimeout(pasteValidateTimer);
    setPasteStatus('');
    setCodeEditorError(pasteCode, null);
    showFileView('main');
  });
  pasteConfirmBtn.addEventListener('click', () => {
    const name = pasteName.value.trim();
    if (!name) { setPasteStatus('请输入文件名称', false); pasteName.focus(); return; }
    const result = analyzePasteContent();
    if (result.empty) { setPasteStatus('请输入 JSON 内容', false); pasteCode.focus(); return; }
    if (result.errors.length) {
      applyPasteResult(result);
      pasteCode.focus();
      return;
    }
    if (editingCandidateIdx != null) {
      const cand = uploadState && uploadState.candidates[editingCandidateIdx];
      const idx = editingCandidateIdx;
      editingCandidateIdx = null;
      if (cand) {
        cand.data = result.data;
        cand.raw = pasteCode.value;
        if (uploadState.selected === idx) {
          uploadState.data = result.data;
          uploadState.raw = cand.raw;
        }
        uploadName.value = name;
        clearTimeout(pasteValidateTimer);
        setPasteStatus('');
        setCodeEditorError(pasteCode, null);
        renderUploadCandidates();
        showFileView('upload');
        showToast(`已更新待选文件：${cand.path}`, 'success');
        return;
      }
    }
    const editingId = editingFileId;
    editingFileId = null;
    let message;
    if (editingId) {
      const record = fileRecords.find(r => r.id === editingId);
      if (record) {
        record.name = uniqueFileName(name, record.id);
        record.data = result.data;
        message = `已更新文件：${record.name}`;
      } else {
        const added = addFileRecord(name, result.data);
        message = `已添加文件：${added.name}`;
      }
    } else {
      const added = addFileRecord(name, result.data);
      message = `已添加文件：${added.name}`;
    }
    clearTimeout(pasteValidateTimer);
    setPasteStatus('');
    setCodeEditorError(pasteCode, null);
    renderFileList();
    showFileView('main');
    showToast(message, 'success');
  });

  function openEditFile(record) {
    if (BUILTIN_FILE_IDS.has(record.id)) return;
    editingCandidateIdx = null;
    editingFileId = record.id;
    clearTimeout(pasteValidateTimer);
    pasteName.value = record.name;
    let text = '{}';
    try {
      text = JSON.stringify(getFileData(record), null, 2);
    } catch (err) {
      text = '{}';
    }
    pasteCode.value = text;
    resetCodeEditorHorizontalOffset(pasteCode);
    pasteCode.setSelectionRange(0, 0);
    pasteCode.scrollTop = 0;
    resetCodeEditorUndo(pasteCode.closest('.code-editor'));
    setPasteStatus('');
    setCodeEditorError(pasteCode, null);
    showFileView('paste');
    fileTitle.textContent = '编辑文件';
    pasteName.focus();
  }

  function addFileRecord(name, data) {
    const id = 'upload-' + (++uploadSeq);
    const finalName = uniqueFileName(name);
    const record = { id, name: finalName, data };
    fileRecords.push(record);
    fileModes[id] = 'disabled';
    renderFileList();
    fileList.scrollTop = fileList.scrollHeight;
    return record;
  }

  // ---------- 确认应用：按文件顺序组合全部卡片 ----------
  function getFileData(record) {
    if (record.data) return record.data;
    if (record.id === 'english') return officialEnUsData || {};
    if (record.id === 'standard') return officialZhCnData || {};
    if (record.id === 'bedrock-english') return officialBedrockEnUsData || {};
    if (record.id === 'bedrock-standard') return officialBedrockZhCnData || {};
    return {};
  }

  function addCommunityTranslation(entry, value) {
    if (!value) return;
    // 与原版译名相同或已存在的社区译名不重复显示在右侧
    if (value === entry.official) return;
    if (entry.community.some(c => c.translation === value)) return;
    // 非原版键卡片：仅展示译名本身，不显示待提交/待审核标签与下载次数
    if (entry.isNonOriginalKey) {
      entry.community.push({ translation: value, downloads: 0, state: undefined });
      return;
    }
    const dbList = officialCommunityData[entry.id] || [];
    if (dbList.some(c => c.translation === value)) {
      entry.community.push({
        translation: value,
        downloads: countMap.get(itemKey(entry.id, value)) || 0,
        state: undefined
      });
      return;
    }
    // 四个原版文件中已有的译名仅展示为官方译名，不标记待提交/待审核
    if (isOfficialTranslationText(value)) {
      entry.community.push({ translation: value, downloads: 0, state: undefined });
      return;
    }
    // 数据库中不存在：优先沿用隐藏表/本地提交记录的状态，否则记为待提交并写入隐藏表
    const stateKey = itemKey(entry.id, value);
    const existingSub = localSubmissions.find(s => s.entry_id === entry.id && s.translation === value);
    let state = uploadedTranslationStates.get(stateKey);
    if (!state && existingSub) state = existingSub.state || 'pending';
    if (!state) {
      state = 'pending';
      uploadedTranslationStates.set(stateKey, 'pending');
    }
    entry.community.push({ translation: value, downloads: 0, state });
  }

  function buildEntriesFromSelectedFiles() {
    const entries = [];
    const byId = new Map();
    const originalKeys = new Set([
      ...Object.keys(officialEnUsData || {}),
      ...Object.keys(officialZhCnData || {}),
      ...Object.keys(officialBedrockEnUsData || {}),
      ...Object.keys(officialBedrockZhCnData || {})
    ]);
    // 「仅使用原版键」以两个英文原文文件为准
    const originalSourceKeys = new Set([
      ...Object.keys(officialEnUsData || {}),
      ...Object.keys(officialBedrockEnUsData || {})
    ]);
    const originalOnly = !!(originalOnlyCheck && originalOnlyCheck.checked);
    for (const record of fileRecords) {
      const mode = fileModes[record.id];
      if (mode !== 'source' && mode !== 'translation') continue;
      const data = getFileData(record);
      const slot = mode === 'source' ? 'source' : 'official';
      for (const [key, value] of Object.entries(data)) {
        if (!key || typeof value !== 'string') continue;
        if (originalOnly && !originalSourceKeys.has(key)) continue;
        // 判定一：此键已有则写入，否则创建新键
        let entry = byId.get(key);
        if (!entry) {
          entry = { id: key, source: '', official: '', community: [] };
          entries.push(entry);
          byId.set(key, entry);
        }
        if (!entry[slot]) {
          entry[slot] = value;
          // 后续写入官方译文时，移除右侧此前因占用而暂存的同内容译名，避免重复
          if (slot === 'official') {
            const dupKey = itemKey(entry.id, value);
            if (uploadedTranslationStates.has(dupKey)) uploadedTranslationStates.delete(dupKey);
            entry.community = entry.community.filter(c => c.translation !== value);
          }
        } else if (entry[slot] !== value) {
          addCommunityTranslation(entry, value);
        }
        // 判定二：此键属于原版则不加标签，不属于原版则该文件追加一个来源标签，与是否新建无关
        if (originalKeys.has(key)) {
          delete entry.fileLabels;
          delete entry.isNonOriginalKey;
        } else {
          entry.isNonOriginalKey = true;
          if (!Array.isArray(entry.fileLabels)) entry.fileLabels = [];
          entry.fileLabels.push(record.name);
        }
      }
    }
    // 插入隐藏的本地手动记录（仅填充已存在的键，找不到键则忽略）
    for (const sub of localSubmissions) {
      if (!sub || !sub.entry_id || !sub.translation) continue;
      const entry = byId.get(sub.entry_id);
      if (!entry) continue;
      if (entry.official === sub.translation) continue;
      if (entry.community.some(c => c.translation === sub.translation)) continue;
      const dbList = officialCommunityData[entry.id] || [];
      if (dbList.some(c => c && c.translation === sub.translation)) continue;
      entry.community.push({
        translation: sub.translation,
        downloads: 0,
        state: isOfficialTranslationText(sub.translation) ? undefined : (sub.state || 'pending')
      });
    }
    // 最后使用云端 translation.json 填充右侧社区译名，仅填充已存在的键
    for (const entry of entries) {
      const dbList = officialCommunityData[entry.id] || [];
      for (const item of dbList) {
        if (!item || typeof item.translation !== 'string') continue;
        addCommunityTranslation(entry, item.translation);
      }
    }
    return entries;
  }

  function applyFileSelection() {
    const entries = buildEntriesFromSelectedFiles();
    customFileEntriesActive = true;
    allEntries = entries;
    heightCache.wide.clear();
    heightCache.narrow.clear();
    heightStats.wide.sum = 0;
    heightStats.wide.count = 0;
    heightStats.narrow.sum = 0;
    heightStats.narrow.count = 0;
    pruneSelectedSet();
    filteredEntries = computeFilteredEntries();
    invalidatePrefix();
    resetToTop();
    updateSelectedCount();
    updateViewAnchor();
    updateListScrollbar();
    closeFileModal();
    showToast(entries.length ? `已应用：共 ${entries.length} 条` : '未生成任何卡片', entries.length ? 'success' : 'info');
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      restoreFileState(fileModalSnapshot);
      closeFileModal();
    });
  }
  applyBtn.addEventListener('click', applyFileSelection);

  downloadRuleProvider = () => fileRecords.map(record => {
    const data = getFileData(record) || {};
    return {
      id: record.id,
      name: record.name,
      count: Object.keys(data).length,
      data,
      // 原文 / 译文对应规则「隐藏」，禁用对应规则「禁用」
      rule: fileModes[record.id] === 'disabled' ? 'disabled' : 'hidden'
    };
  });

  renderFileList();
}

// 提交所有待提交译名给 Worker（合并创建 Issue）
document.getElementById('submit-all-btn').addEventListener('click', async () => {
  const pending = [];
  for (const e of allEntries) {
    const hasOfficialKey = Object.prototype.hasOwnProperty.call(officialEnUsData, e.id)
      || Object.prototype.hasOwnProperty.call(officialZhCnData, e.id)
      || Object.prototype.hasOwnProperty.call(officialBedrockEnUsData, e.id)
      || Object.prototype.hasOwnProperty.call(officialBedrockZhCnData, e.id);
    if (!hasOfficialKey) continue; // 拒绝原版不存在的键
    for (const c of (e.community || [])) {
      if (c.state !== 'pending') continue;
      if (!c.translation) continue;
      if (isOfficialTranslationText(c.translation)) continue; // 四个原版文件已有的译名不再提交
      pending.push({ id: e.id, translation: c.translation });
    }
  }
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

// 下载页高级选项：规则五档状态（覆盖 / 补位 / 空置 / 隐藏 / 禁用）
const DOWNLOAD_RULE_MODES = ['overwrite', 'fill', 'blank', 'hidden', 'disabled'];
const DOWNLOAD_RULE_LABELS = {
  overwrite: '覆盖',
  fill: '补位',
  blank: '空置',
  hidden: '隐藏',
  disabled: '禁用'
};
const downloadBodyEl = document.querySelector('.download-body');
const downloadFormPaneEl = document.querySelector('.download-pane-form');
const downloadBodyScrollbar = downloadFormPaneEl
  ? createOverlayScrollbar(
    () => downloadFormPaneEl,
    [downloadFormPaneEl, downloadBodyEl],
    [downloadFormPaneEl],
    114,
    'overlay-scrollbar--download-body',
    () => downloadFormPaneEl,
    () => downloadBodyEl
  )
  : null;
const downloadRuleListEl = document.getElementById('rule-list');
const downloadRuleScrollbar = downloadRuleListEl
  ? createOverlayScrollbar(
    () => downloadRuleListEl,
    [downloadRuleListEl, downloadBodyEl],
    [downloadRuleListEl],
    115,
    'overlay-scrollbar--rule-list',
    () => downloadRuleListEl,
    () => downloadBodyEl,
    () => downloadBodyEl,
    downloadBodyEl
  )
  : null;
const DEFAULT_PACK_ICON = './images/Unknown_pack.png';
// 下载弹窗关闭后保留的表单与规则状态
const downloadModalState = {
  edition: 'java',
  rules: null,
  packIconBytes: null,
  iconPreviewUrl: '',
  iconLoadToken: 0
};
let defaultPackIconBytesPromise = null;
// 基岩版未上传图标时使用默认资源包图标，懒加载一次并复用
function loadDefaultPackIconBytes() {
  if (!defaultPackIconBytesPromise) {
    defaultPackIconBytesPromise = fetch(DEFAULT_PACK_ICON)
      .then(res => (res.ok ? res.arrayBuffer() : null))
      .then(buf => (buf ? new Uint8Array(buf) : null))
      .catch(() => null);
  }
  return defaultPackIconBytesPromise;
}
const downloadLangMenuEl = document.getElementById('lang-menu');
const downloadLangScrollbar = downloadLangMenuEl
  ? createOverlayScrollbar(() => downloadLangMenuEl, [downloadLangMenuEl], [downloadLangMenuEl], 118)
  : null;

// 可用语言列表（来源：Minecraft Wiki「语言」页面「可用语言」章节）
// 每项：[实际使用代码, 名称, 语言, 版本标志(1=仅Java版 2=仅基岩版 3=两者皆有), 基岩版代码(可选)]
const DOWNLOAD_LANGUAGE_DEFAULT = { code: 'zh_cn', name: '简体中文 (中国大陆)' };

// 按当前版本在语言列表中查找代码对应的语言条目
function findDownloadLanguageByCode(code, edition) {
  if (!code) return null;
  const isBedrock = edition === 'bedrock';
  for (const entry of downloadLanguages) {
    const supported = isBedrock ? entry.bedrock : entry.java;
    if (!supported) continue;
    const effectiveCode = isBedrock && entry.bedrockCode ? entry.bedrockCode : entry.code;
    if (effectiveCode === code) return entry;
  }
  return null;
}

// 拆分语言名称：去掉最后一个完整英文括号，括号内内容作为 region
function splitLanguageName(raw) {
  const text = String(raw || '').trim();
  const stack = [];
  let lastOpen = -1;
  let lastClose = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') {
      stack.push(i);
    } else if (ch === ')' && stack.length) {
      lastOpen = stack.pop();
      lastClose = i;
    }
  }
  if (lastOpen >= 0 && lastClose > lastOpen) {
    return {
      name: (text.slice(0, lastOpen) + text.slice(lastClose + 1)).trim(),
      region: text.slice(lastOpen + 1, lastClose).trim()
    };
  }
  return { name: text, region: '' };
}

// 按规则列表由上到下生成下载用的键值表
// selectionKeys 为用户已选译名的 itemKey 集合；rules 中每项包含 rule 与 data
function buildDownloadLanguageMap(selectionKeys, rules) {
  // 使用 null 原型对象避免原型链干扰，逐模式专用循环减少分支与中间数组分配
  const map = Object.create(null);
  const userSelected = new Set();
  for (const k of selectionKeys) {
    const idx = k.indexOf('\0');
    const entryId = k.slice(0, idx);
    const translation = k.slice(idx + 1);
    map[entryId] = translation;
    userSelected.add(entryId);
  }
  for (let i = 0; i < (rules || []).length; i++) {
    const rule = rules[i];
    const mode = rule.rule;
    if (mode === 'disabled' || !rule.data) continue;
    const data = rule.data;
    if (mode === 'overwrite') {
      // 覆盖：无论用户是否已选，都改为此文件的译名
      for (const key in data) {
        const value = data[key];
        if (typeof value === 'string') map[key] = value;
      }
    } else if (mode === 'fill') {
      // 补位：用户未选择时使用此文件的译名
      for (const key in data) {
        if (userSelected.has(key)) continue;
        const value = data[key];
        if (typeof value === 'string') map[key] = value;
      }
    } else if (mode === 'blank') {
      // 空置：用户未选择时写为空字符串
      for (const key in data) {
        if (userSelected.has(key) || typeof data[key] !== 'string') continue;
        map[key] = '';
      }
    } else if (mode === 'hidden') {
      // 隐藏：用户未选择时不写入此键
      for (const key in data) {
        if (userSelected.has(key) || typeof data[key] !== 'string') continue;
        if (key in map) delete map[key];
      }
    }
  }
  // 忽略所有出现在译名开头/结尾的换行符
  for (const key in map) {
    const value = map[key];
    if (typeof value === 'string') map[key] = trimEdgeNewlines(value);
  }
  return map;
}

// 资源包图标裁剪：在 256×256 画布中拖动、缩放图片，确认后统一转换为 PNG
function openIconCropper(img) {
  const overlay = document.getElementById('icon-crop-modal');
  const canvas = document.getElementById('icon-crop-canvas');
  const zoomInput = document.getElementById('icon-crop-zoom');
  const info = document.getElementById('icon-crop-info');
  const cancelBtn = document.getElementById('icon-crop-cancel');
  const confirmBtn = document.getElementById('icon-crop-confirm');
  if (!overlay || !canvas) return Promise.resolve(null);
  const SIZE = canvas.width;
  const ctx = canvas.getContext('2d');
  const imgW = img.naturalWidth || img.width || 1;
  const imgH = img.naturalHeight || img.height || 1;
  const baseScale = Math.max(SIZE / imgW, SIZE / imgH);
  let scale = 1;
  let offsetX = (SIZE - imgW * baseScale) / 2;
  let offsetY = (SIZE - imgH * baseScale) / 2;
  let drag = null;

  function clamp() {
    const w = imgW * baseScale * scale;
    const h = imgH * baseScale * scale;
    offsetX = w <= SIZE ? (SIZE - w) / 2 : Math.min(0, Math.max(SIZE - w, offsetX));
    offsetY = h <= SIZE ? (SIZE - h) / 2 : Math.min(0, Math.max(SIZE - h, offsetY));
  }

  function draw() {
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, offsetX, offsetY, imgW * baseScale * scale, imgH * baseScale * scale);
  }

  function syncZoomSlider() {
    if (!zoomInput) return;
    const slider = zoomInput.closest('ore-slider');
    if (!slider) return;
    const min = parseFloat(zoomInput.min) || 0;
    const max = parseFloat(zoomInput.max) || 1;
    const value = parseFloat(zoomInput.value) || min;
    const ratio = max > min ? (value - min) / (max - min) : 0;
    slider.style.setProperty('--ore-slider-progress-end', String(Math.min(1, Math.max(0, ratio))));
  }

  function setScale(next) {
    next = Math.min(4, Math.max(1, next));
    if (!Number.isFinite(next) || Math.abs(next - scale) < 0.0001) return;
    const ratio = next / scale;
    offsetX = SIZE / 2 - (SIZE / 2 - offsetX) * ratio;
    offsetY = SIZE / 2 - (SIZE / 2 - offsetY) * ratio;
    scale = next;
    if (zoomInput) zoomInput.value = String(scale);
    syncZoomSlider();
    clamp();
    draw();
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: offsetX, oy: offsetY };
    if (canvas.setPointerCapture) {
      try { canvas.setPointerCapture(e.pointerId); } catch {}
    }
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const rect = canvas.getBoundingClientRect();
    const factor = SIZE / (rect.width || SIZE);
    offsetX = drag.ox + (e.clientX - drag.x) * factor;
    offsetY = drag.oy + (e.clientY - drag.y) * factor;
    clamp();
    draw();
  }

  function onPointerUp(e) {
    if (drag && e.pointerId === drag.id) drag = null;
  }

  function onWheel(e) {
    e.preventDefault();
    setScale(scale * Math.exp(-e.deltaY * 0.0015));
  }

  function onZoomInput() {
    setScale(parseFloat(zoomInput.value));
  }

  return new Promise(resolve => {
    function cleanup() {
      overlay.hidden = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      zoomInput?.removeEventListener('input', onZoomInput);
      cancelBtn?.removeEventListener('click', onCancel);
      confirmBtn?.removeEventListener('click', onConfirm);
      overlay.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKey, true);
      drag = null;
    }
    function finish(result) {
      cleanup();
      resolve(result);
    }
    function onCancel() { finish(null); }
    function onOverlay(e) { if (e.target === overlay) onCancel(); }
    function onConfirm() {
      const out = document.createElement('canvas');
      out.width = SIZE;
      out.height = SIZE;
      out.getContext('2d').drawImage(canvas, 0, 0);
      out.toBlob(blob => {
        if (!blob) { finish(null); return; }
        blob.arrayBuffer().then(buffer => {
          finish({ blob, bytes: new Uint8Array(buffer), width: SIZE, height: SIZE });
        }).catch(() => finish(null));
      }, 'image/png');
    }
    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key === 'Enter') {
        if (e.target instanceof Element && e.target.closest('button, ore-button, input[type="range"]')) return;
        e.preventDefault();
        onConfirm();
      }
    }

    scale = 1;
    offsetX = (SIZE - imgW * baseScale) / 2;
    offsetY = (SIZE - imgH * baseScale) / 2;
    if (zoomInput) zoomInput.value = '1';
    syncZoomSlider();
    if (info) info.textContent = `原图 ${imgW}×${imgH}，将输出 256×256 PNG`;
    clamp();
    draw();
    overlay.hidden = false;
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    zoomInput?.addEventListener('input', onZoomInput);
    cancelBtn?.addEventListener('click', onCancel);
    confirmBtn?.addEventListener('click', onConfirm);
    overlay.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKey, true);
  });
}

// 下载前弹窗：填写 zip 文件名（必填）与描述（可选），取消返回 null
function promptDownloadOptions() {
  const overlay = document.getElementById('download-modal');
  const nameInput = document.getElementById('zip-name-input');
  const descInput = document.getElementById('zip-desc-input');
  const confirmBtn = document.getElementById('download-confirm');
  const cancelBtn = document.getElementById('download-cancel');
  const formPane = document.getElementById('download-pane-form');
  const rulesPane = document.getElementById('download-pane-rules');
  const paneToggles = document.getElementById('download-pane-toggles');
  const paneButtons = paneToggles ? Array.from(paneToggles.querySelectorAll('ore-tab-button')) : [];
  const previewIconEl = document.getElementById('zip-preview-icon');
  const previewTitleEl = document.getElementById('zip-preview-title');
  const previewDescEl = document.getElementById('zip-preview-desc');
  const langCodeInput = document.getElementById('zip-lang-code');
  const langNameInput = document.getElementById('zip-lang-name');
  const langPicker = document.getElementById('lang-picker');
  const langTrigger = document.getElementById('lang-picker-trigger');
  const langMenu = document.getElementById('lang-menu');
  const langRow = langPicker ? langPicker.closest('.lang-row') : null;
  const ruleList = downloadRuleListEl;
  const editionSwitch = document.getElementById('download-edition-switch');
  const iconInput = document.getElementById('zip-icon-input');
  const iconPickBtn = document.getElementById('zip-icon-pick');
  const iconRemoveBtn = document.getElementById('zip-icon-remove');
  const iconPreviewImg = document.getElementById('zip-icon-img');
  const iconPlaceholder = document.getElementById('zip-icon-placeholder');
  const iconInfo = document.getElementById('zip-icon-info');
  const ICON_INFO_DEFAULT = iconInfo ? iconInfo.textContent : '';

  let edition = downloadModalState.edition === 'bedrock' ? 'bedrock' : 'java';
  let packIconBytes = downloadModalState.packIconBytes;
  let iconPreviewUrl = downloadModalState.iconPreviewUrl;
  let iconLoadToken = downloadModalState.iconLoadToken;
  let ruleShakeTimer = 0;

  // 每次开启都重新读取文件页面内容：已有规则保持原顺序与模式，新文件追加到最下方
  function refreshRulesFromProvider() {
    const freshRules = downloadRuleProvider ? downloadRuleProvider() : [];
    const previousRules = Array.isArray(downloadModalState.rules) ? downloadModalState.rules : null;
    if (!previousRules || !previousRules.length) return freshRules.map(rule => ({ ...rule }));
    const freshById = new Map(freshRules.map(rule => [rule.id, rule]));
    const merged = [];
    for (const prev of previousRules) {
      const fresh = freshById.get(prev.id);
      if (!fresh) continue;
      freshById.delete(prev.id);
      const prevMode = DOWNLOAD_RULE_MODES.includes(prev.rule) ? prev.rule : fresh.rule;
      merged.push({ ...fresh, rule: fresh.rule === 'disabled' ? 'disabled' : prevMode });
    }
    for (const fresh of freshRules) {
      if (freshById.has(fresh.id)) merged.push({ ...fresh });
    }
    return merged;
  }

  let rules = refreshRulesFromProvider();

  // 使用 OreUI Toggles 切换设置页与规则页
  function setDownloadPane(index) {
    const showRules = index === 1;
    if (formPane) formPane.hidden = showRules;
    if (rulesPane) rulesPane.hidden = !showRules;
    paneButtons.forEach(btn => {
      const active = (btn.dataset.pane === 'rules') === showRules;
      btn.toggleAttribute('selected', active);
      btn.setAttribute('aria-selected', String(active));
    });
    if (showRules) setLangMenuOpen(false);
    requestAnimationFrame(() => {
      downloadBodyScrollbar?.schedule();
      downloadRuleScrollbar?.schedule();
    });
  }

  function onPaneToggleClick(e) {
    const btn = e.target instanceof Element ? e.target.closest('ore-tab-button') : null;
    if (!btn || !paneToggles?.contains(btn)) return;
    setDownloadPane(btn.dataset.pane === 'rules' ? 1 : 0);
  }

  // 资源包预览：标题取文件名、描述取简介，文字按 Minecraft 格式代码解析
  const PREVIEW_DESC_MAX_LINES = 2;

  function renderPreviewDesc(rawText, isPlaceholder) {
    if (!previewDescEl) return;
    previewDescEl.textContent = '';
    previewDescEl.classList.toggle('is-placeholder', !!isPlaceholder);
    const lines = rawText.split('\n');
    for (const line of lines) {
      const lineEl = document.createElement('span');
      lineEl.className = 'mcfc pack-preview-desc-line';
      lineEl.dataset.rawText = line;
      lineEl.textContent = line;
      previewDescEl.appendChild(lineEl);
    }
    if (typeof renderAllMinecraftText === 'function') renderAllMinecraftText();
  }

  function measurePreviewDescLines() {
    if (!previewDescEl) return 0;
    const lineHeight = parseFloat(getComputedStyle(previewDescEl).lineHeight) || 1;
    let total = 0;
    previewDescEl.querySelectorAll('.pack-preview-desc-line').forEach(lineEl => {
      total += Math.max(1, Math.round(lineEl.getBoundingClientRect().height / lineHeight));
    });
    return total;
  }

  // 收集可截断位置：不拆开 § 格式代码与它的后续字符
  function collectPreviewBreakpoints(text) {
    const points = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '§' && i + 1 < text.length) {
        i++;
        continue;
      }
      points.push(i + 1);
    }
    return points;
  }

  function fitPreviewDesc(rawText) {
    const points = collectPreviewBreakpoints(rawText);
    renderPreviewDesc(rawText, false);
    if (measurePreviewDescLines() <= PREVIEW_DESC_MAX_LINES || !points.length) return;
    // 描述超过两行时，二分查找能放进两行且末尾带省略号的最大前缀
    let lo = 0;
    let hi = points.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      renderPreviewDesc(rawText.slice(0, points[mid]) + '...', false);
      if (measurePreviewDescLines() <= PREVIEW_DESC_MAX_LINES) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    renderPreviewDesc(rawText.slice(0, points[best]) + '...', false);
  }

  function renderPackPreview() {
    if (typeof setMcfcEdition === 'function') setMcfcEdition(edition);
    const rawName = nameInput.value.trim().replace(/\.(zip|mcpack)$/i, '');
    const rawDesc = unescapeInputNewlines(descInput.value.trim());
    if (previewTitleEl) {
      const titleText = rawName || '未命名资源包';
      previewTitleEl.classList.toggle('is-placeholder', !rawName);
      previewTitleEl.dataset.rawText = titleText;
      previewTitleEl.textContent = titleText;
    }
    if (previewDescEl) {
      if (rawDesc) fitPreviewDesc(rawDesc);
      else renderPreviewDesc('暂无描述', true);
    }
    if (typeof renderAllMinecraftText === 'function') renderAllMinecraftText();
  }

  function onPreviewInput() {
    renderPackPreview();
  }

  function shakeRuleList() {
    if (!ruleList) return;
    ruleList.classList.remove('denied');
    void ruleList.offsetWidth; // 重启抖动动画
    ruleList.classList.add('denied');
    clearTimeout(ruleShakeTimer);
    // 动画结束后移除类名，避免弹窗关闭再打开时重新播放抖动
    ruleShakeTimer = setTimeout(() => ruleList.classList.remove('denied'), 320);
  }

  function resetIconState() {
    iconLoadToken++;
    packIconBytes = null;
    if (iconPreviewUrl) {
      URL.revokeObjectURL(iconPreviewUrl);
      iconPreviewUrl = '';
    }
    if (previewIconEl) previewIconEl.src = DEFAULT_PACK_ICON;
    if (iconPreviewImg) {
      iconPreviewImg.hidden = true;
      iconPreviewImg.removeAttribute('src');
    }
    if (iconPlaceholder) iconPlaceholder.hidden = false;
    if (iconRemoveBtn) iconRemoveBtn.hidden = true;
    if (iconPickBtn) iconPickBtn.textContent = '上传图片';
    if (iconInfo) iconInfo.textContent = ICON_INFO_DEFAULT;
  }

  function handleIconFile(file) {
    if (!file) return;
    const looksLikeImage = /^image\//i.test(file.type || '') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
    if (!looksLikeImage) {
      showToast('请选择图片文件', 'error');
      return;
    }
    const token = ++iconLoadToken;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = async () => {
      if (token !== iconLoadToken) {
        URL.revokeObjectURL(url);
        return;
      }
      const result = await openIconCropper(img);
      URL.revokeObjectURL(url);
      if (token !== iconLoadToken) return;
      if (!result) return;
      packIconBytes = result.bytes;
      if (iconPreviewUrl) URL.revokeObjectURL(iconPreviewUrl);
      iconPreviewUrl = URL.createObjectURL(result.blob);
      if (iconPreviewImg) {
        iconPreviewImg.src = iconPreviewUrl;
        iconPreviewImg.hidden = false;
      }
      if (previewIconEl) previewIconEl.src = iconPreviewUrl;
      if (iconPlaceholder) iconPlaceholder.hidden = true;
      if (iconRemoveBtn) iconRemoveBtn.hidden = false;
      if (iconPickBtn) iconPickBtn.textContent = '重新上传';
      if (iconInfo) iconInfo.textContent = `已设置：${result.width}×${result.height} PNG`;
      showToast('已设置资源包图标', 'success');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      if (token !== iconLoadToken) return;
      showToast('图片读取失败，请更换图片', 'error');
    };
    img.src = url;
  }

  function onIconPickClick() {
    iconInput?.click();
  }

  function onIconInputChange() {
    const file = iconInput && iconInput.files && iconInput.files[0];
    if (iconInput) iconInput.value = '';
    handleIconFile(file);
  }

  function onIconRemoveClick() {
    resetIconState();
  }

  function getLanguageCodeForEdition(entry) {
    return edition === 'bedrock' && entry.bedrockCode ? entry.bedrockCode : entry.code;
  }

  function findLanguageByCode(code) {
    return findDownloadLanguageByCode(code, edition);
  }

  // 左侧代码仅允许小写字母与下划线；与列表匹配时立即同步右侧名称
  function syncLanguageNameFromCode() {
    if (!langCodeInput) return;
    const raw = langCodeInput.value;
    const cleaned = raw.toLowerCase().replace(/[^a-z_]/g, '');
    if (cleaned !== raw) {
      const caret = typeof langCodeInput.selectionStart === 'number' ? langCodeInput.selectionStart : raw.length;
      const keptBefore = raw.slice(0, caret).toLowerCase().replace(/[^a-z_]/g, '').length;
      langCodeInput.value = cleaned;
      const nextCaret = Math.min(cleaned.length, keptBefore);
      try { langCodeInput.setSelectionRange(nextCaret, nextCaret); } catch {}
    }
    const matched = findLanguageByCode(langCodeInput.value);
    if (matched && langNameInput) {
      const targetName = matched.name || '';
      if (langNameInput.value !== targetName) langNameInput.value = targetName;
    }
  }

  function renderLanguageOptions() {
    if (!langMenu) return;
    const currentCode = langCodeInput ? langCodeInput.value.trim() : '';
    const currentName = langNameInput ? langNameInput.value.trim() : '';
    const list = [];
    for (const entry of downloadLanguages) {
      const supported = edition === 'bedrock' ? entry.bedrock : entry.java;
      if (!supported) continue;
      list.push({
        code: getLanguageCodeForEdition(entry),
        name: entry.name || '',
        zh: entry.language || ''
      });
    }
    // 按语言代码升序排列，与左侧代码列对应
    list.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    const html = [];
    for (const item of list) {
      const code = item.code;
      const name = item.name;
      const selected = code === currentCode && name === currentName;
      html.push(
        `<button type="button" class="lang-option${selected ? ' is-active' : ''}" role="option" aria-selected="${selected}" data-code="${escapeHtml(code)}" data-name="${escapeHtml(name)}" data-tip="${escapeHtml(item.zh)}">`
        + `<span class="lang-option-code">${escapeHtml(code)}</span>`
        + `<span class="lang-option-name">${escapeHtml(name)}</span>`
        + '</button>'
      );
    }
    langMenu.innerHTML = html.join('') || '<p class="lang-empty">当前版本没有可用语言</p>';
    downloadLangScrollbar?.schedule();
  }

  // 内容区高度不足时，把语言下拉框限制在可用高度内并自动选择展开方向
  function positionLangMenu() {
    if (!langMenu || !langRow || !formPane || langMenu.hidden) return;
    const rowRect = langRow.getBoundingClientRect();
    const paneRect = formPane.getBoundingClientRect();
    const gap = 4;
    const edgePad = 6;
    const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const maxMenu = 15 * rootFontSize;
    langMenu.style.maxHeight = '';
    const natural = Math.min(maxMenu, langMenu.scrollHeight);
    const spaceBelow = paneRect.bottom - rowRect.bottom - gap - edgePad;
    const spaceAbove = rowRect.top - paneRect.top - gap - edgePad;
    const openUp = natural > spaceBelow && spaceAbove > spaceBelow;
    const available = Math.max(0, openUp ? spaceAbove : spaceBelow);
    langMenu.classList.toggle('open-up', openUp);
    langMenu.style.maxHeight = `${Math.min(maxMenu, available)}px`;
    langMenu.scrollTop = 0;
  }

  function onDownloadPaneScroll() {
    if (langPicker?.classList.contains('open')) setLangMenuOpen(false);
  }

  function onLangMenuResize() {
    if (langPicker?.classList.contains('open')) {
      positionLangMenu();
      downloadLangScrollbar?.schedule();
    }
  }

  function setLangMenuOpen(open) {
    if (!langPicker || !langTrigger || !langMenu) return;
    if (open) {
      renderLanguageOptions();
      if (!downloadLanguages.length) {
        fetchLanguages().then(() => {
          if (langMenu && !langMenu.hidden) {
            renderLanguageOptions();
            positionLangMenu();
            downloadLangScrollbar?.schedule();
          }
        });
      }
    }
    langPicker.classList.toggle('open', open);
    langTrigger.setAttribute('aria-expanded', String(open));
    langMenu.hidden = !open;
    document.body.classList.toggle('lang-menu-open', open);
    if (open) {
      positionLangMenu();
      requestAnimationFrame(() => {
        positionLangMenu();
        downloadLangScrollbar?.schedule();
      });
    } else {
      langMenu.classList.remove('open-up');
      langMenu.style.maxHeight = '';
      downloadLangScrollbar?.schedule();
      downloadRuleScrollbar?.schedule();
    }
  }

  function onLangTriggerClick() {
    const open = !langPicker?.classList.contains('open');
    if (open) closeDropdowns(langPicker);
    setLangMenuOpen(open);
  }

  function onLangMenuClick(e) {
    const option = e.target.closest?.('.lang-option');
    if (!option) return;
    if (langCodeInput) langCodeInput.value = option.dataset.code || '';
    if (langNameInput) langNameInput.value = option.dataset.name || '';
    setLangMenuOpen(false);
    hideTip();
  }

  function onLangKeyCapture(e) {
    if (e.key !== 'Escape' || !langPicker?.classList.contains('open')) return;
    e.preventDefault();
    e.stopPropagation();
    setLangMenuOpen(false);
  }

  function setEdition(next) {
    edition = next === 'bedrock' ? 'bedrock' : 'java';
    // 切换版本时重置语言代码与名称
    if (langCodeInput) langCodeInput.value = DOWNLOAD_LANGUAGE_DEFAULT.code;
    if (langNameInput) langNameInput.value = DOWNLOAD_LANGUAGE_DEFAULT.name;
    setLangMenuOpen(false);
    const label = edition === 'bedrock' ? '基岩版' : 'Java版';
    if (!editionSwitch) return;
    editionSwitch.dataset.mode = edition;
    editionSwitch.setAttribute('aria-label', `切换版本，当前：${label}`);
    const knob = editionSwitch.querySelector('.file-mode-knob');
    if (knob) knob.textContent = label;
  }

  function renderRules() {
    if (!ruleList) return;
    const scrollTop = ruleList.scrollTop;
    const icons = {
      up: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
      down: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M6 13l6 6 6-6"/></svg>'
    };
    const labelsHtml = DOWNLOAD_RULE_MODES
      .map(mode => `<span class="rule-mode-label">${DOWNLOAD_RULE_LABELS[mode]}</span>`)
      .join('');
    ruleList.innerHTML = rules.map((rule, idx) => {
      const mode = DOWNLOAD_RULE_MODES.includes(rule.rule) ? rule.rule : 'hidden';
      const label = DOWNLOAD_RULE_LABELS[mode];
      const name = escapeHtml(rule.name);
      return `<li class="file-item rule-item px-box${mode === 'disabled' ? ' is-disabled' : ''}" data-rule-id="${escapeHtml(rule.id)}">`
        + '<div class="file-main">'
        + '<div class="file-modes rule-modes">'
        + `<button type="button" class="rule-mode-switch" data-mode="${mode}" data-no-tip aria-label="切换规则，当前：${label}">`
        + `<span class="rule-mode-track" aria-hidden="true">${labelsHtml}</span>`
        + `<span class="rule-mode-knob" aria-hidden="true">${label}</span>`
        + '</button>'
        + '</div>'
        + '<span class="file-title">'
        + `<span class="file-name" data-tip="${name}">${name}</span>`
        + `<span class="file-count">${rule.count} 条</span>`
        + '</span>'
        + '</div>'
        + '<div class="file-actions">'
        + `<button type="button" class="file-action-btn" data-rule-action="up" data-tip="上移" aria-label="上移"${idx === 0 ? ' disabled' : ''}>${icons.up}</button>`
        + `<button type="button" class="file-action-btn" data-rule-action="down" data-tip="下移" aria-label="下移"${idx === rules.length - 1 ? ' disabled' : ''}>${icons.down}</button>`
        + '</div></li>';
    }).join('');
    ruleList.scrollTop = scrollTop;
    downloadRuleScrollbar?.schedule();
  }

  function onEditionClick(e) {
    if (!editionSwitch) return;
    let next = edition;
    if (!e.detail) {
      next = edition === 'java' ? 'bedrock' : 'java';
    } else {
      const rect = editionSwitch.getBoundingClientRect();
      const pos = Math.max(0, Math.min(0.9999, (e.clientX - rect.left) / rect.width));
      next = pos < 0.5 ? 'java' : 'bedrock';
    }
    if (next !== edition) {
      setEdition(next);
      renderPackPreview();
    }
  }

  function onRuleListClick(e) {
    const actionBtn = e.target.closest('.file-action-btn');
    if (actionBtn) {
      const item = actionBtn.closest('.rule-item');
      const idx = item ? rules.findIndex(r => r.id === item.dataset.ruleId) : -1;
      if (idx < 0) return;
      const target = idx + (actionBtn.dataset.ruleAction === 'up' ? -1 : 1);
      if (target < 0 || target >= rules.length) return;
      reorderListWithMotion(ruleList, '.rule-item', 'ruleId', item.dataset.ruleId, () => {
        [rules[idx], rules[target]] = [rules[target], rules[idx]];
        renderRules();
      });
      return;
    }
    const sw = e.target.closest('.rule-mode-switch');
    if (!sw) return;
    const item = sw.closest('.rule-item');
    const idx = item ? rules.findIndex(r => r.id === item.dataset.ruleId) : -1;
    if (idx < 0) return;
    const current = sw.dataset.mode;
    let next = current;
    if (!e.detail) {
      next = DOWNLOAD_RULE_MODES[(DOWNLOAD_RULE_MODES.indexOf(current) + 1) % DOWNLOAD_RULE_MODES.length];
    } else {
      const rect = sw.getBoundingClientRect();
      const pos = Math.max(0, Math.min(0.9999, (e.clientX - rect.left) / rect.width));
      next = DOWNLOAD_RULE_MODES[Math.floor(pos * DOWNLOAD_RULE_MODES.length)];
    }
    if (next === current) return;
    // 不允许把所有规则同时设为禁用，至少保留一条可用规则
    if (next === 'disabled' && rules.every((rule, i) => i === idx
      || (DOWNLOAD_RULE_MODES.includes(rule.rule) ? rule.rule : 'hidden') === 'disabled')) {
      shakeRuleList();
      showToast('无法将所有规则同时禁用', 'info');
      return;
    }
    rules[idx].rule = next;
    const label = DOWNLOAD_RULE_LABELS[next];
    sw.dataset.mode = next;
    sw.setAttribute('aria-label', `切换规则，当前：${label}`);
    const knob = sw.querySelector('.rule-mode-knob');
    if (knob) knob.textContent = label;
    item.classList.toggle('is-disabled', next === 'disabled');
  }

  ruleList?.classList.remove('denied');
  clearTimeout(ruleShakeTimer);
  renderRules();
  if (langPicker) dropdownClosers.set(langPicker, () => setLangMenuOpen(false));
  overlay.hidden = false;
  // 每次打开都回到设置页
  setDownloadPane(0);
  renderPackPreview();
  // 像素字体加载完成后重新测量描述是否超过两行
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (!overlay.hidden) renderPackPreview();
    });
  }
  downloadBodyScrollbar?.schedule();
  downloadRuleScrollbar?.schedule();
  nameInput.focus();
  nameInput.select();

  return new Promise(resolve => {
    function cleanup() {
      overlay.hidden = true;
      clearTimeout(ruleShakeTimer);
      ruleList?.classList.remove('denied');
      downloadBodyScrollbar?.schedule();
      downloadRuleScrollbar?.schedule();
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlay);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onLangKeyCapture, true);
      paneToggles?.removeEventListener('click', onPaneToggleClick);
      nameInput.removeEventListener('input', onPreviewInput);
      descInput.removeEventListener('input', onPreviewInput);
      formPane?.removeEventListener('scroll', onDownloadPaneScroll);
      window.removeEventListener('resize', onLangMenuResize);
      editionSwitch?.removeEventListener('click', onEditionClick);
      ruleList?.removeEventListener('click', onRuleListClick);
      langTrigger?.removeEventListener('click', onLangTriggerClick);
      langMenu?.removeEventListener('click', onLangMenuClick);
      langCodeInput?.removeEventListener('input', syncLanguageNameFromCode);
      iconPickBtn?.removeEventListener('click', onIconPickClick);
      iconRemoveBtn?.removeEventListener('click', onIconRemoveClick);
      iconInput?.removeEventListener('change', onIconInputChange);
      if (langPicker) dropdownClosers.delete(langPicker);
      setLangMenuOpen(false);
      // 取消尚未完成的图标读取，但保留已填写的内容供下次打开继续使用
      iconLoadToken++;
      downloadModalState.edition = edition;
      downloadModalState.rules = rules;
      downloadModalState.packIconBytes = packIconBytes;
      downloadModalState.iconPreviewUrl = iconPreviewUrl;
      downloadModalState.iconLoadToken = iconLoadToken;
      document.body.classList.remove('lang-menu-open');
      hideTip();
    }
    function onConfirm() {
      // 去掉用户可能输入的扩展名，统一由程序补全
      const name = nameInput.value.trim().replace(/\.(zip|mcpack)$/i, '');
      if (!name) {
        showToast('文件名不能为空', 'error');
        setDownloadPane(0);
        nameInput.focus();
        return;
      }
      const description = unescapeInputNewlines(descInput.value.trim()).trim();
      const languageCode = langCodeInput ? langCodeInput.value.trim() : DOWNLOAD_LANGUAGE_DEFAULT.code;
      const languageName = langNameInput ? langNameInput.value.trim() : '';
      if (!languageCode) {
        showToast('语言代码不能为空', 'error');
        setDownloadPane(0);
        langCodeInput?.focus();
        return;
      }
      if (!languageName) {
        showToast('语言名称不能为空', 'error');
        setDownloadPane(0);
        langNameInput?.focus();
        return;
      }
      const iconPng = packIconBytes ? new Uint8Array(packIconBytes) : null;
      cleanup();
      resolve({
        name: name + (edition === 'bedrock' ? '.mcpack' : '.zip'),
        description,
        edition,
        languageCode,
        languageName,
        iconPng,
        rules: rules.map(rule => ({ ...rule }))
      });
    }
    function onCancel() { cleanup(); resolve(null); }
    function onOverlay(e) { if (e.target === overlay) onCancel(); }
    function onKey(e) {
      // 裁剪弹窗打开时由裁剪弹窗自行处理按键，避免同时关闭下载弹窗
      const cropModal = document.getElementById('icon-crop-modal');
      if (cropModal && !cropModal.hidden) return;
      if (e.key === 'Escape') { onCancel(); }
      else if (e.key === 'Enter') {
        // 焦点在按钮上时交给按钮自身的 Enter 行为，避免误触发下载
        if (e.target instanceof Element && e.target.closest('button, ore-button')) return;
        onConfirm();
      }
    }
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlay);
    document.addEventListener('keydown', onKey);
    document.addEventListener('keydown', onLangKeyCapture, true);
    paneToggles?.addEventListener('click', onPaneToggleClick);
    nameInput.addEventListener('input', onPreviewInput);
    descInput.addEventListener('input', onPreviewInput);
    formPane?.addEventListener('scroll', onDownloadPaneScroll, { passive: true });
    window.addEventListener('resize', onLangMenuResize);
    editionSwitch?.addEventListener('click', onEditionClick);
    ruleList?.addEventListener('click', onRuleListClick);
    langTrigger?.addEventListener('click', onLangTriggerClick);
    langMenu?.addEventListener('click', onLangMenuClick);
    langCodeInput?.addEventListener('input', syncLanguageNameFromCode);
    iconPickBtn?.addEventListener('click', onIconPickClick);
    iconRemoveBtn?.addEventListener('click', onIconRemoveClick);
    iconInput?.addEventListener('change', onIconInputChange);
  });
}

// 将界面使用的小写语言代码转换为基岩版语言 ID（语言小写，地区大写）
function toBedrockLanguageCode(code) {
  const text = String(code || '').trim();
  const idx = text.indexOf('_');
  if (idx <= 0) return text;
  return `${text.slice(0, idx).toLowerCase()}_${text.slice(idx + 1).toUpperCase()}`;
}

// 将键值表转换为基岩版 .lang 文本（每行 key=value）
function buildBedrockLangText(map) {
  const lines = [];
  for (const key in map) {
    const raw = map[key];
    const value = (typeof raw === 'string' ? raw : String(raw ?? '')).replace(/\r\n|\r|\n/g, '\\n');
    lines.push(`${key}=${value}`);
  }
  if (!lines.length) return '';
  return lines.join('\r\n') + '\r\n';
}

// 生成资源包 manifest 所需的 UUID
function generatePackUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

// 打包进度弹窗：显示当前进度与已用时间
function createPackingProgress() {
  const overlay = document.getElementById('packing-modal');
  if (!overlay) return null;
  const statusEl = document.getElementById('packing-status');
  const barEl = document.getElementById('packing-bar');
  const fillEl = document.getElementById('packing-fill');
  const timeEl = document.getElementById('packing-time');
  const startedAt = performance.now();
  if (statusEl) statusEl.textContent = '正在准备打包…';
  if (fillEl) fillEl.style.width = '0%';
  if (barEl) barEl.setAttribute('aria-valuenow', '0');
  if (timeEl) timeEl.textContent = '已用时 0 秒';
  overlay.hidden = false;
  const updateTime = () => {
    if (!timeEl) return;
    const seconds = Math.floor((performance.now() - startedAt) / 1000);
    timeEl.textContent = `已用时 ${seconds} 秒`;
  };
  const timer = setInterval(updateTime, 200);
  return {
    status(text) {
      if (statusEl) statusEl.textContent = text;
    },
    percent(value) {
      const percent = Math.max(0, Math.min(100, Math.round(value)));
      if (statusEl) statusEl.textContent = `正在打包… ${percent}%`;
      if (fillEl) fillEl.style.width = `${percent}%`;
      if (barEl) barEl.setAttribute('aria-valuenow', String(percent));
    },
    close() {
      clearInterval(timer);
      updateTime();
      overlay.hidden = true;
    }
  };
}

// 打包下载：生成资源包 zip（pack.mcmeta + zh_cn.json）+ 计数
document.getElementById('download-btn').addEventListener('click', async () => {
  const options = await promptDownloadOptions();
  if (!options) return;

  // 下载内容生成：先放入用户已选择的译名，再按规则列表由上到下逐文件处理
  const items = [];
  for (const k of selectedSet) {
    const idx = k.indexOf('\0');
    items.push({ entry_id: k.slice(0, idx), translation: k.slice(idx + 1) });
  }
  const map = buildDownloadLanguageMap(selectedSet, options.rules || []);
  if (Object.keys(map).length === 0) {
    showToast('打包内容为空，无法下载', 'info');
    return;
  }

  if (typeof JSZip === 'undefined') { showToast('JSZip 未加载', 'error'); return; }

  const packing = createPackingProgress();
  // 等待一帧确保进度弹窗完成绘制，再执行可能阻塞主线程的打包操作
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

  // 生成资源包 zip
  try {
    const zip = new JSZip();
    packing?.status('正在生成译名内容…');
    let iconBytes = options.iconPng;
    if (!iconBytes && options.edition === 'bedrock') {
      packing?.status('正在准备默认资源包图标…');
      iconBytes = await loadDefaultPackIconBytes();
    }
    if (iconBytes) {
      const iconName = options.edition === 'bedrock' ? 'pack_icon.png' : 'pack.png';
      zip.file(iconName, iconBytes, { binary: true });
    }
    const languageCode = options.languageCode || DOWNLOAD_LANGUAGE_DEFAULT.code;
    if (options.edition === 'bedrock') {
      // 基岩版资源包：manifest.json + texts/<语言代码>.lang + texts/languages.json
      // 自定义语言额外写入 texts/language_names.json
      const bedrockCode = toBedrockLanguageCode(languageCode);
      const packName = options.name.replace(/\.(mcpack|zip)$/i, '');
      const manifest = {
        format_version: 2,
        header: {
          name: packName,
          description: options.description,
          uuid: generatePackUuid(),
          version: [1, 0, 0],
          min_engine_version: [1, 16, 0]
        },
        modules: [
          {
            type: 'resources',
            uuid: generatePackUuid(),
            version: [1, 0, 0]
          }
        ]
      };
      zip.file('manifest.json', JSON.stringify(manifest, null, 2));
      zip.file('texts/languages.json', JSON.stringify([bedrockCode], null, 2));
      if (!findDownloadLanguageByCode(languageCode, 'bedrock')) {
        zip.file('texts/language_names.json', JSON.stringify([[bedrockCode, options.languageName || bedrockCode]], null, 2));
      }
      zip.file(`texts/${bedrockCode}.lang`, buildBedrockLangText(map));
    } else {
      const packMeta = {
        pack: {
          pack_format: 42,
          supported_formats: [16, 999],
          min_format: [16],
          max_format: [999],
          description: options.description
        }
      };
      // 语言代码不在当前版本可用语言列表中时，在 pack.mcmeta 中补充语言信息
      if (!findDownloadLanguageByCode(languageCode, options.edition)) {
        const { name, region } = splitLanguageName(options.languageName || '');
        packMeta.language = {
          [languageCode]: { name, region }
        };
      }
      zip.file('pack.mcmeta', JSON.stringify(packMeta, null, 2));
      const langJson = JSON.stringify(map, null, 2);
      zip.file(`assets/minecraft/lang/${languageCode}.json`, langJson);
    }
    packing?.status('正在压缩资源包…');
    const blob = await zip.generateAsync({ type: 'blob' }, (metadata) => {
      if (metadata && typeof metadata.percent === 'number') {
        packing?.percent(metadata.percent);
      }
    });
    packing?.close();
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
    packing?.close();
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
const formatPanel = document.getElementById('format-panel');
const formatCopyBtn = document.getElementById('format-copy-btn');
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
const THEME_LABELS = { system: '自动', light: '亮色', dark: '暗色' };
const themeLabelEl = themeBtn.querySelector('.top-icon-label');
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
  if (themeLabelEl) themeLabelEl.textContent = label;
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
const FONT_LABELS = { pixel: '像素', system: '清晰' };
const fontLabelEl = fontBtn.querySelector('.top-icon-label');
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
  if (fontLabelEl) fontLabelEl.textContent = label;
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
const BACK_TOP_THRESHOLD = 240; // 滚动超过该距离才显示按钮 / 判定为滑动离开当前位置
let backTopMode = 'top'; // 'top' 回到顶部 | 'back' 回到刚才位置
let backTopSavedPos = 0;
let backTopSavedAnchor = null; // 跳转前的视野锚点，用于精确还原原位置
// 由「已选改动」跳转触发的回到刚才位置：跳到远处后仍保持该模式，直到用户滑动一段距离或点击按钮
let backTopKeepBack = false;
let backTopAnchorPos = null; // 进入「回到刚才位置」时的滚动位置，用于判断是否滑动过一段距离
let backTopAwaitingJump = false; // 跳转尚未完成，暂不进行滑动重置判断

function currentScrollPos() {
  return isNarrow()
    ? document.getElementById('entries-section').scrollTop
    : window.scrollY;
}

function setBackTopMode(mode) {
  if (mode !== 'back') {
    backTopKeepBack = false;
    backTopAwaitingJump = false;
    backTopAnchorPos = null;
  }
  backTopMode = mode;
  backTopBtn.classList.toggle('is-back', mode === 'back');
  const label = mode === 'back' ? '回到刚才位置' : '回到顶部';
  backTopBtn.dataset.tip = label;
  backTopBtn.setAttribute('aria-label', label);
}

// 已选改动触发跳转前记录当前位置与视野锚点，并将按钮切换为「回到刚才位置」
function rememberPositionForChangeJump() {
  backTopSavedPos = currentScrollPos();
  backTopSavedAnchor = captureAnchor();
  backTopKeepBack = true;
  backTopAwaitingJump = true;
  backTopAnchorPos = null;
  setBackTopMode('back');
  backTopBtn.hidden = false;
}

function updateBackTopButton() {
  // 窄屏滑到「已选改动」页时条目列表不在视野内，隐藏回到顶部按钮
  if (isNarrow() && panelOnChanges()) {
    backTopBtn.hidden = true;
    return;
  }
  const pos = currentScrollPos();
  if (backTopMode === 'back') {
    if (!backTopKeepBack) {
      // 回到顶部后用户再次向下滑动超过阈值：重置为「回到顶部」
      if (pos > BACK_TOP_THRESHOLD) setBackTopMode('top');
      else { backTopBtn.hidden = false; return; }
    } else if (!backTopAwaitingJump && !jumpInProgress && backTopAnchorPos != null
      && Math.abs(pos - backTopAnchorPos) > BACK_TOP_THRESHOLD) {
      // 跳转后用户自己滑动过一段距离：按钮还原为「回到顶部」
      setBackTopMode('top');
    } else {
      backTopBtn.hidden = false;
      return;
    }
  }
  backTopBtn.hidden = pos <= BACK_TOP_THRESHOLD;
}

function resetBackTopState() {
  backTopSavedPos = 0;
  backTopSavedAnchor = null;
  setBackTopMode('top');
  backTopBtn.hidden = true;
}

// 回到刚才位置：按记录的条目锚点挂载窗口并还原其相对视口的偏移，保证定位精确
function restoreBackTopPosition(anchor, fallbackPos) {
  const idx = anchor ? filteredEntries.findIndex(entry => entry.id === anchor.id) : -1;
  if (idx < 0) { setScrollPos(fallbackPos); return; }
  const token = ++scrollJumpToken;
  jumpInProgress = true;
  if (prefixDirty) rebuildPrefix();
  const start = Math.max(0, idx - OVERSCAN_ABOVE);
  mountWindow(start, Math.min(filteredEntries.length, start + WINDOW_SIZE));
  const el = document.querySelector(`.entry[data-entry-id="${CSS.escape(anchor.id)}"]`);
  if (!el) { jumpInProgress = false; setScrollPos(fallbackPos); return; }
  const measure = () => {
    const base = isNarrow()
      ? document.getElementById('entries-section').getBoundingClientRect().top
      : 0;
    return el.getBoundingClientRect().top - base - anchor.offset;
  };
  scrollByPx(measure());
  settleJumpPosition(token, measure);
}

backTopBtn.addEventListener('click', () => {
  if (backTopMode === 'top') {
    const pos = currentScrollPos();
    if (pos <= 0) return;
    backTopSavedPos = pos;
    backTopSavedAnchor = null;
    backTopKeepBack = false;
    setBackTopMode('back');
    backTopAnchorPos = 0;
    backTopAwaitingJump = false;
    backTopBtn.hidden = false;
    resetToTop();
    return;
  }
  const pos = backTopSavedPos;
  const anchor = backTopSavedAnchor;
  setBackTopMode('top');
  if (anchor) restoreBackTopPosition(anchor, pos);
  else setScrollPos(pos);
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

// 右下角悬浮窗互斥：批量替换 / 批量选取 / §格式复制同一时间只展开一个
function toggleAutoPanel(name) {
  const wasReplace = !autoReplacePanel.hidden;
  const wasSelect = !autoSelectPanel.hidden;
  const showReplace = name === 'replace' && autoReplacePanel.hidden;
  const showSelect = name === 'select' && autoSelectPanel.hidden;
  const showFormat = !!formatPanel && name === 'format' && formatPanel.hidden;
  autoReplacePanel.hidden = !showReplace;
  autoSelectPanel.hidden = !showSelect;
  if (formatPanel) formatPanel.hidden = !showFormat;
  // 悬浮窗关闭时自动重置内容，下次展开是干净状态
  if (wasReplace && !showReplace) resetAutoReplacePanel();
  if (wasSelect && !showSelect) resetAutoSelectPanel();
  if (showFormat) formatPanelController?.render();
  autoReplaceBtn.classList.toggle('active', showReplace);
  autoSelectBtn.classList.toggle('active', showSelect);
  formatCopyBtn?.classList.toggle('active', showFormat);
  autoFabs.hidden = showReplace || showSelect || showFormat; // 悬浮窗展开时隐藏入口按钮组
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
  autoSelectIgnoreExisting = true;
  refreshIgnoreButton();
  autoSelectStatus.classList.remove('flash');
  setAutoStatus(autoSelectStatus, '');
}
autoReplaceBtn.addEventListener('click', () => toggleAutoPanel('replace'));
autoSelectBtn.addEventListener('click', () => toggleAutoPanel('select'));
// 底部收起按钮：折叠整组悬浮按钮，只保留自己；
// 窄屏下同时折叠顶部工具栏与页脚：收起时先收侧边按钮再折叠上下，展开时先展开上下再展开侧边
const autoFabsToggle = document.getElementById('auto-fabs-toggle');
const AUTO_FABS_COLLAPSE_DELAY = 380; // 侧边按钮收起动画总时长（含依次延迟）
const TOOLBAR_EXPAND_DELAY = 300; // 上下展开动画时长
let autoFabsCollapsed = false;
let fabsSeqTimer = 0;
function updateAutoFabsToggleUi(collapsed) {
  const label = collapsed ? '展开' : '收起';
  autoFabsToggle.dataset.tip = label;
  autoFabsToggle.setAttribute('aria-label', label);
  autoFabsToggle.setAttribute('aria-expanded', String(!collapsed));
}
autoFabsToggle.addEventListener('click', () => {
  const collapsed = !autoFabsCollapsed;
  autoFabsCollapsed = collapsed;
  updateAutoFabsToggleUi(collapsed);
  clearTimeout(fabsSeqTimer);
  if (!NARROW_LAYOUT.matches) {
    autoFabs.classList.toggle('collapsed', collapsed);
    return;
  }
  if (collapsed) {
    // 先收起侧边按钮，动画结束后再折叠顶部工具栏与页脚
    autoFabs.classList.add('collapsed');
    fabsSeqTimer = setTimeout(() => setToolbarCollapsed(true), AUTO_FABS_COLLAPSE_DELAY);
  } else {
    // 先展开顶部工具栏与页脚，动画结束后再展开侧边按钮
    setToolbarCollapsed(false);
    fabsSeqTimer = setTimeout(() => autoFabs.classList.remove('collapsed'), TOOLBAR_EXPAND_DELAY);
  }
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
  const from = unescapeInputNewlines(autoReplaceFrom.value.trim()).trim();
  const to = unescapeInputNewlines(autoReplaceTo.value.trim()).trim();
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
    if (!next || entry.official === next || isOfficialTranslationText(next) || (entry.community || []).some(c => c.translation === next)) { skipped++; continue; }
    addPendingTranslation(entry.id, next);
    insertPendingIntoDom(entry.id, next);
    added++;
  }
  setAutoStatus(autoReplaceStatus, matched
    ? `匹配 ${matched} 条：新增待提交 ${added} 条${skipped ? `，跳过 ${skipped} 条（已存在或结果为空）` : ''}`
    : '当前列表没有官方译名包含该内容', true);
});

// 批量选取状态：query/idx/count 记录进度；waiting 为 true 时暂停在多个候选的条目上
let autoSelectIgnoreExisting = true;
let batchSelect = null;

function refreshIgnoreButton() {
  autoSelectIgnoreBtn.checked = autoSelectIgnoreExisting;
}
refreshIgnoreButton();
autoSelectIgnoreBtn.addEventListener('change', () => {
  autoSelectIgnoreExisting = autoSelectIgnoreBtn.checked;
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
    if (selectedTranslationFor(entry.id) != null && autoSelectIgnoreExisting) { batchSelect.idx++; continue; }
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
  const query = unescapeInputNewlines(autoSelectQuery.value.trim()).trim().toLowerCase();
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
let keyboardVisibleH = -1;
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
  const visibleH = Math.round(visualViewport.height);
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
  if (inset === keyboardInset && gap === keyboardGap && visibleH === keyboardVisibleH) return;
  keyboardInset = inset;
  keyboardGap = gap;
  keyboardVisibleH = visibleH;
  const root = document.documentElement;
  root.classList.toggle('keyboard-open', inset > 0);
  root.style.setProperty('--keyboard-inset', inset + 'px');
  root.style.setProperty('--keyboard-gap', gap + 'px');
  // 当前可视视口高度（键盘上方区域）：供格式代码面板限制高度，始终落在可视区域内
  root.style.setProperty('--keyboard-visible-h', visibleH + 'px');
}

if (visualViewport) {
  visualViewport.addEventListener('resize', syncKeyboardInset);
  visualViewport.addEventListener('scroll', syncKeyboardInset);
  window.addEventListener('resize', syncKeyboardInset);
  document.addEventListener('focusin', syncKeyboardInset);
  document.addEventListener('focusout', () => setTimeout(syncKeyboardInset, 60));
  syncKeyboardInset();
}

// 窄屏折叠顶部工具栏：仅隐藏搜索行与页脚，标题行及操作按钮保留；
// 折叠入口已合并到右下角 auto-fabs-toggle 按钮
const topBar = document.getElementById('top-bar');
const siteFooter = document.getElementById('site-footer');
function setToolbarCollapsed(collapsed) {
  if (!NARROW_LAYOUT.matches) return;
  if (topBar.classList.contains('collapsed') === collapsed) return;
  topBar.classList.toggle('collapsed', collapsed);
  if (siteFooter) siteFooter.classList.toggle('collapsed', collapsed);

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
}

// 窄屏时把图标组移到页脚之后，使其悬浮显示在页脚上方；宽屏保留在顶栏原位
const topLinksNav = document.querySelector('.top-links');
function placeTopLinks() {
  const row = topBar.querySelector('.top-bar-row');
  if (!topLinksNav || !row || !siteFooter) return;
  if (NARROW_LAYOUT.matches) {
    if (topLinksNav.parentElement !== siteFooter) siteFooter.appendChild(topLinksNav);
  } else if (topLinksNav.parentElement !== row) {
    row.insertBefore(topLinksNav, row.querySelector('.top-actions'));
  }
}
placeTopLinks();

// 窄屏标题行宽度不足时隐藏品牌文字（仅保留 Logo），避免挤压文件/提交/下载按钮
let brandFitFrame = 0;
function fitTopBarBrand() {
  brandFitFrame = 0;
  if (!NARROW_LAYOUT.matches) {
    topBar.classList.remove('brand-text-hidden');
    return;
  }
  const row = topBar.querySelector('.top-bar-row');
  const brand = row && row.querySelector('.brand');
  const actionsInner = row && row.querySelector('.top-actions-inner');
  if (!row || !brand || !actionsInner) return;
  // 先按显示品牌文字测量自然宽度，放不下再隐藏
  topBar.classList.remove('brand-text-hidden');
  const rowStyle = getComputedStyle(row);
  const gap = parseFloat(rowStyle.columnGap) || parseFloat(rowStyle.gap) || 0;
  const needed = brand.offsetWidth + actionsInner.scrollWidth + gap;
  if (needed > row.clientWidth + 0.5) topBar.classList.add('brand-text-hidden');
}
function scheduleBrandFit() {
  if (brandFitFrame) return;
  brandFitFrame = requestAnimationFrame(fitTopBarBrand);
}
scheduleBrandFit();
window.addEventListener('resize', scheduleBrandFit);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleBrandFit);

// 跨断点切换布局时清除折叠状态：窄屏折叠时 --site-footer-h 被置为 0，
// 若带到宽屏会导致页脚高度被忽略（内容被页脚遮挡、右侧面板过高）
function resetCollapseState() {
  const toolbarCollapsed = topBar.classList.contains('collapsed') || (siteFooter && siteFooter.classList.contains('collapsed'));
  const fabsCollapsed = autoFabs.classList.contains('collapsed') || autoFabsCollapsed;
  clearTimeout(fabsSeqTimer);
  if (!toolbarCollapsed && !fabsCollapsed) return;
  topBar.classList.remove('collapsed');
  if (siteFooter) siteFooter.classList.remove('collapsed');
  autoFabs.classList.remove('collapsed');
  autoFabsCollapsed = false;
  if (autoFabsToggle) updateAutoFabsToggleUi(false);
  if (toolbarCollapsed) {
    clearTimeout(collapseSyncTimer);
    collapseAnimating = false;
    lastFooterH = -1; // 强制重新测量并写入页脚高度
    syncFooterHeight();
    syncPanelStickyOffset();
  }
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
fetchLanguages();
startRefreshTimer();
