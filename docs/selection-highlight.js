// 选区高亮接管：
// 浏览器原生 ::selection 会在自动换行/块边界行尾多画一个空格宽度的高亮；
// 本脚本完全由自定义高亮接管选区绘制（隐藏原生 ::selection 样式），不修改任何 DOM 文本、词或断词：
// - CSS Custom Highlight API 仅负责修改选中文字的文字颜色（不绘制底色，避免仅有字高）；
// - 通过 Canvas 覆盖层按选区实际文本矩形绘制高亮底色，高度取所在文本的行高，
//   行尾贴合文字不再多出空格宽度；断词连字符保留其半透明文字与更淡的选中底色。
// - 页面滚动时（宽屏）画布按文档坐标绝对定位，随内容一起由浏览器原生滚动，避免逐帧同步滞后；
//   内容处于内部滚动容器或固定定位时（窄屏等）画布固定在视口，按滚动位移平移已缓存的矩形重绘。
(function () {
  'use strict';

  const STYLE_ID = 'mg-selection-highlight-style';
  const CANVAS_ID = 'mg-selection-highlight-canvas';
  const HIGHLIGHT_NAME = 'mg-selection';
  const supportsHighlight = !!(window.CSS && CSS.highlights && typeof window.Highlight === 'function');

  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
::-webkit-selection {
  background-color: transparent !important;
  color: inherit !important;
}
::selection {
  background-color: transparent !important;
  color: inherit !important;
}
${supportsHighlight ? `::highlight(${HIGHLIGHT_NAME}) {
  color: var(--selection-color);
  background-color: transparent;
}` : ''}
#${CANVAS_ID} {
  position: fixed;
  left: 0;
  top: 0;
  pointer-events: none;
  z-index: 1;
  margin: 0;
  padding: 0;
}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  let canvas = null;
  let ctx = null;
  let scheduled = false;
  let dirtyRect = null; // 上一次绘制区域（画布局部 CSS 像素），重绘时只清除该区域
  let appliedBlend = '';
  let appliedZ = '';
  let appliedWidth = 0;
  let appliedHeight = 0;
  let appliedPosition = '';
  let appliedTop = 0;
  let forceRedraw = false;

  // 样式相关缓存：行高、断词标记、裁剪祖先、层叠层级、滚动方式与滚动几何无关，跨帧复用，
  // 避免每帧对成千上万个断词 span 重复调用 getComputedStyle
  const lineHeightCache = new WeakMap();
  const normalLineHeightCache = new Map();
  const hyphCache = new WeakMap();
  const clipAncestorsCache = new WeakMap();
  const layerZCache = new WeakMap();
  const pageScrollCache = new WeakMap();
  const selectableCache = new WeakMap();

  // 复用的工作 Range，避免每个文本节点都创建新对象
  const workRange = document.createRange();

  // 上一次写入 CSS.highlights 的文字范围：选区未变（仅滚动）时跳过重建，避免整页样式重算
  let lastColorNodes = null;
  let lastColorStarts = null;
  let lastColorEnds = null;

  // 上一次完整测量的高亮几何（文档坐标），滚动/布局位移时通过锚点校验后整体平移复用
  let geometry = null;

  function ensureCanvas() {
    if (canvas) return true;
    const host = document.documentElement;
    if (!host) return false;
    canvas = document.createElement('canvas');
    canvas.id = CANVAS_ID;
    canvas.setAttribute('aria-hidden', 'true');
    host.appendChild(canvas);
    ctx = canvas.getContext('2d');
    return !!ctx;
  }

  function measureNormalLineHeight(cs) {
    const key = [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.fontStyle, cs.letterSpacing].join('|');
    if (normalLineHeightCache.has(key)) return normalLineHeightCache.get(key);
    const probe = document.createElement('span');
    probe.textContent = 'Hg国';
    probe.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;white-space:nowrap;line-height:normal;padding:0;border:0;pointer-events:none;';
    probe.style.fontFamily = cs.fontFamily;
    probe.style.fontSize = cs.fontSize;
    probe.style.fontWeight = cs.fontWeight;
    probe.style.fontStyle = cs.fontStyle;
    probe.style.letterSpacing = cs.letterSpacing;
    document.documentElement.appendChild(probe);
    let height = probe.getBoundingClientRect().height;
    probe.remove();
    if (!height || !Number.isFinite(height)) {
      height = (parseFloat(cs.fontSize) || 16) * 1.2;
    }
    normalLineHeightCache.set(key, height);
    return height;
  }

  function getLineHeight(el) {
    const cached = lineHeightCache.get(el);
    if (cached) return cached;
    const cs = getComputedStyle(el);
    let px = parseFloat(cs.lineHeight);
    if (!Number.isFinite(px) || px <= 0) px = measureNormalLineHeight(cs);
    lineHeightCache.set(el, px);
    return px;
  }

  function getColors() {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const isLight = root.dataset.theme === 'light';
    const bg = cs.getPropertyValue('--selection-bg').trim() || (isLight ? 'rgba(111,174,111,0.3)' : 'rgba(108,195,73,0.35)');
    const hyphBg = isLight ? 'rgba(111,174,111,0.13)' : 'rgba(108,195,73,0.15)';
    return { bg, hyphBg, isLight };
  }

  function colorsKey(colors) {
    return colors.bg + '|' + colors.hyphBg + '|' + (colors.isLight ? '1' : '0');
  }

  function isHyphElement(el) {
    let value = hyphCache.get(el);
    if (value === undefined) {
      value = el.classList.contains('hyph') || !!el.closest('.hyph');
      hyphCache.set(el, value);
    }
    return value;
  }

  function isFormatCodeChar(ch) {
    return !!ch && ((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'));
  }

  // 查找选区内被完整覆盖的 §? 格式代码对（? 为格式代码字符）
  function findFormatCodePairs(text, start, end) {
    const pairs = [];
    let i = start;
    while (i + 1 < end) {
      if (text.charCodeAt(i) === 167) { // '§'
        if (isFormatCodeChar(text[i + 1])) pairs.push([i, i + 2]);
        i += 2;
      } else {
        i++;
      }
    }
    return pairs;
  }

  // 不能复制的内容（按钮、开关、勾选框等交互控件或 user-select:none 区域）不绘制选区高光
  const NON_COPYABLE_SELECTOR = 'button, ore-button, ore-switch, ore-checkbox, ore-radio, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"]';
  function isCopyableText(el) {
    let value = selectableCache.get(el);
    if (value !== undefined) return value;
    value = true;
    if (el.closest(NON_COPYABLE_SELECTOR)) {
      value = false;
    } else {
      const cs = getComputedStyle(el);
      const us = cs.userSelect || cs.webkitUserSelect || '';
      if (us === 'none') value = false;
    }
    selectableCache.set(el, value);
    return value;
  }

  // 计算文本所在层叠层级：高亮画布需与该层级一致，才能正确被顶栏/页脚/弹窗等更高层遮挡
  function getLayerZ(el) {
    let z = layerZCache.get(el);
    if (z !== undefined) return z;
    z = 0;
    let p = el;
    while (p && p.nodeType === 1) {
      const val = getComputedStyle(p).zIndex;
      if (val && val !== 'auto') {
        const n = parseInt(val, 10);
        if (Number.isFinite(n) && n > z) z = n;
      }
      p = p.parentElement;
    }
    layerZCache.set(el, z);
    return z;
  }

  // 仅缓存会裁剪内容的祖先元素（样式信息），相同裁剪链共用同一数组引用，便于合并矩形时判定
  const elementIds = new WeakMap();
  const clipAncestorsByName = new Map();
  let nextElementId = 1;

  function getClipAncestors(el) {
    let list = clipAncestorsCache.get(el);
    if (list !== undefined) return list;
    const ancestors = [];
    let p = el;
    while (p && p.nodeType === 1 && p !== document.documentElement) {
      const cs = getComputedStyle(p);
      const ov = (cs.overflowX || '') + ' ' + (cs.overflowY || '');
      if (/hidden|auto|scroll|clip/.test(ov)) ancestors.push(p);
      p = p.parentElement;
    }
    let key = '';
    for (let i = 0; i < ancestors.length; i++) {
      let id = elementIds.get(ancestors[i]);
      if (!id) {
        id = nextElementId++;
        elementIds.set(ancestors[i], id);
      }
      key += (i ? ',' : '') + id;
    }
    list = clipAncestorsByName.get(key);
    if (!list) {
      list = ancestors;
      clipAncestorsByName.set(key, list);
    }
    clipAncestorsCache.set(el, list);
    return list;
  }

  // 判断元素内容是否随页面文档一起滚动：固定/粘性定位或内部滚动容器内的内容不随页面滚动
  function contentScrollsWithPage(el) {
    let value = pageScrollCache.get(el);
    if (value !== undefined) return value;
    value = true;
    let p = el;
    while (p && p.nodeType === 1 && p !== document.documentElement) {
      const cs = getComputedStyle(p);
      const pos = cs.position;
      if (pos === 'fixed' || pos === 'sticky') {
        value = false;
        break;
      }
      const ov = (cs.overflowX || '') + ' ' + (cs.overflowY || '');
      if (/auto|scroll/.test(ov)) {
        value = false;
        break;
      }
      p = p.parentElement;
    }
    pageScrollCache.set(el, value);
    return value;
  }

  function mergeBoxes(boxes) {
    if (!boxes.length) return boxes;
    boxes.sort((a, b) => a.top - b.top || a.left - b.left);
    const merged = [];
    for (const box of boxes) {
      let target = null;
      for (let i = merged.length - 1; i >= 0; i--) {
        const m = merged[i];
        if (m.top < box.top - 1.5) break;
        if (m.clip === box.clip && Math.abs(m.top - box.top) <= 1.2 && Math.abs(m.bottom - box.bottom) <= 1.2 &&
          box.left <= m.right + 1 && box.right >= m.left - 1) {
          target = m;
          break;
        }
      }
      if (target) {
        target.left = Math.min(target.left, box.left);
        target.right = Math.max(target.right, box.right);
      } else {
        merged.push({ left: box.left, right: box.right, top: box.top, bottom: box.bottom, clip: box.clip });
      }
    }
    return merged;
  }

  function collectRangeData(range, out) {
    if (!range || range.collapsed) return 0;
    const root = range.commonAncestorContainer;
    const rootEl = root.nodeType === 3 ? root.parentElement : root;
    if (!rootEl || !rootEl.isConnected) return 0;
    let layerZ = 0;
    const segments = [];
    let anySectionSign = false;

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node = root.nodeType === 3 ? root : walker.nextNode();
    while (node) {
      const text = node.nodeValue;
      if (text) {
        let start = 0;
        let end = text.length;
        if (range.startContainer === node) start = range.startOffset;
        if (range.endContainer === node) end = range.endOffset;
        if (range.startContainer !== node) {
          let before = 0;
          let after = 0;
          let failed = false;
          try {
            before = range.comparePoint(node, 0);
            after = range.comparePoint(node, text.length);
          } catch (e) {
            failed = true;
          }
          if (failed || after === -1) {
            node = walker.nextNode();
            continue;
          }
          // 文本节点按文档顺序遍历，越过选区末尾后可直接结束
          if (before === 1) break;
        }
        start = Math.max(0, start);
        end = Math.min(text.length, end);
        if (end > start) {
          const parent = node.parentElement;
          if (parent) {
            const isHyph = isHyphElement(parent);
            const isNlIcon = !isHyph && parent.classList.contains('nl-icon');
            // 半透明内容（断词连字符、换行图标）：文字沿用自身半透明样式，高亮底色用更淡的半透明色
            const isMuted = isHyph || isNlIcon;
            // 断词/换行图标 span 为内联元素，行高、裁剪与层叠沿用其父元素
            const inlineSpan = isMuted;
            const styleEl = inlineSpan && parent.parentElement ? parent.parentElement : parent;
            if (!isCopyableText(styleEl)) {
              node = walker.nextNode();
              continue;
            }
            if (out.docScroll && !contentScrollsWithPage(styleEl)) out.docScroll = false;
            const lh = getLineHeight(styleEl);
            const clip = getClipAncestors(styleEl);
            const z = getLayerZ(styleEl);
            if (z > layerZ) layerZ = z;
            if (!isMuted) {
              const signIndex = text.indexOf('§', start);
              if (signIndex !== -1 && signIndex < end) anySectionSign = true;
            }
            segments.push({
              node,
              text,
              start,
              end,
              isMuted,
              styleEl,
              lh,
              clip,
              mutedRanges: null
            });
          }
        }
      }
      node = walker.nextNode();
    }

    // 跨文本节点（如社区译名的差异分段、搜索标记）识别完整选中的 §? 代码对
    if (anySectionSign) {
      const chars = [];
      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si];
        for (let off = seg.start; off < seg.end; off++) {
          chars.push({ seg: si, off, ch: seg.text[off], eligible: !seg.isMuted });
        }
      }
      const pushMuted = (segIndex, from, to) => {
        const seg = segments[segIndex];
        if (!seg.mutedRanges) seg.mutedRanges = [];
        const last = seg.mutedRanges[seg.mutedRanges.length - 1];
        if (last && last[1] === from) last[1] = to;
        else seg.mutedRanges.push([from, to]);
      };
      let ci = 0;
      while (ci + 1 < chars.length) {
        const a = chars[ci];
        if (a.ch === '§') {
          const b = chars[ci + 1];
          if (a.eligible && b.eligible && isFormatCodeChar(b.ch)) {
            pushMuted(a.seg, a.off, a.off + 1);
            pushMuted(b.seg, b.off, b.off + 1);
          }
          ci += 2;
        } else {
          ci++;
        }
      }
    }

    for (let si = 0; si < segments.length; si++) {
      const seg = segments[si];
      const segNode = seg.node;
      const addSegment = (segStart, segEnd, muted) => {
        if (segEnd <= segStart) return;
        if (!muted) {
          out.nodes.push(segNode);
          out.starts.push(segStart);
          out.ends.push(segEnd);
        }
        workRange.setStart(segNode, segStart);
        workRange.setEnd(segNode, segEnd);
        const rects = workRange.getClientRects();
        if (!rects.length) return;
        const target = muted ? out.hyphBoxes : out.normalBoxes;
        for (let i = 0; i < rects.length; i++) {
          const rect = rects[i];
          if (rect.width <= 0 || rect.height <= 0) continue;
          const half = (seg.lh - rect.height) / 2;
          // 原始矩形不预先裁剪，统一转为文档坐标，绘制时再平移并求交
          target.push({
            left: rect.left,
            right: rect.right,
            top: rect.top - half,
            bottom: rect.bottom + half,
            clip: seg.clip
          });
        }
      };
      if (seg.isMuted) {
        addSegment(seg.start, seg.end, true);
        continue;
      }
      const ranges = seg.mutedRanges;
      if (!ranges || !ranges.length) {
        addSegment(seg.start, seg.end, false);
        continue;
      }
      let cursor = seg.start;
      for (let ri = 0; ri < ranges.length; ri++) {
        const ms = ranges[ri][0];
        const me = ranges[ri][1];
        if (ms > cursor) addSegment(cursor, ms, false);
        addSegment(ms, me, true);
        cursor = me;
        if (cursor >= seg.end) break;
      }
      if (cursor < seg.end) addSegment(cursor, seg.end, false);
    }
    return layerZ;
  }

  // 仅当选中的文字范围实际变化时才重建 CSS.highlights；滚动时范围不变，直接跳过
  function syncHighlightRanges(nodes, starts, ends) {
    if (!supportsHighlight) return;
    const count = nodes.length;
    let changed = !lastColorNodes || lastColorNodes.length !== count;
    if (!changed) {
      for (let i = 0; i < count; i++) {
        if (lastColorNodes[i] !== nodes[i] || lastColorStarts[i] !== starts[i] || lastColorEnds[i] !== ends[i]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    if (!count) {
      CSS.highlights.delete(HIGHLIGHT_NAME);
      lastColorNodes = null;
      lastColorStarts = null;
      lastColorEnds = null;
      return;
    }
    if (typeof Highlight.prototype.add === 'function') {
      const highlight = new Highlight();
      for (let i = 0; i < count; i++) {
        const r = document.createRange();
        r.setStart(nodes[i], starts[i]);
        r.setEnd(nodes[i], ends[i]);
        highlight.add(r);
      }
      CSS.highlights.set(HIGHLIGHT_NAME, highlight);
    } else {
      const ranges = [];
      for (let i = 0; i < count; i++) {
        const r = document.createRange();
        r.setStart(nodes[i], starts[i]);
        r.setEnd(nodes[i], ends[i]);
        ranges.push(r);
      }
      CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(...ranges));
    }
    lastColorNodes = nodes;
    lastColorStarts = starts;
    lastColorEnds = ends;
  }

  function clearHighlightRanges() {
    if (!supportsHighlight || lastColorNodes === null) return;
    CSS.highlights.delete(HIGHLIGHT_NAME);
    lastColorNodes = null;
    lastColorStarts = null;
    lastColorEnds = null;
  }

  // 输入框 / 文本域：用同字体的隐藏镜像元素获取浏览器真实排版矩形，再按行高绘制高亮
  function drawFieldSelection(field, colors) {
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return false;
    let start = field.selectionStart;
    let end = field.selectionEnd;
    if (start == null || end == null) return false;
    if (start > end) {
      const t = start;
      start = end;
      end = t;
    }
    if (end <= start) return false;
    const rect = field.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cs = getComputedStyle(field);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
    const borderTop = parseFloat(cs.borderTopWidth) || 0;
    const borderRight = parseFloat(cs.borderRightWidth) || 0;
    const borderBottom = parseFloat(cs.borderBottomWidth) || 0;
    const boxLeft = rect.left + borderLeft;
    const boxTop = rect.top + borderTop;
    const boxWidth = Math.max(0, rect.width - borderLeft - borderRight);
    const boxHeight = Math.max(0, rect.height - borderTop - borderBottom);
    if (boxWidth <= 0 || boxHeight <= 0) return false;

    const value = field.value || '';
    const mirror = document.createElement('div');
    mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;margin:0;box-sizing:border-box;overflow:hidden;border:0;';
    mirror.style.left = boxLeft + 'px';
    mirror.style.top = boxTop + 'px';
    mirror.style.width = boxWidth + 'px';
    mirror.style.height = boxHeight + 'px';
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.fontStyle = cs.fontStyle;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.wordSpacing = cs.wordSpacing;
    mirror.style.paddingTop = cs.paddingTop;
    mirror.style.paddingRight = cs.paddingRight;
    mirror.style.paddingBottom = cs.paddingBottom;
    mirror.style.paddingLeft = cs.paddingLeft;
    mirror.style.whiteSpace = cs.whiteSpace;
    mirror.style.wordBreak = cs.wordBreak;
    mirror.style.overflowWrap = cs.overflowWrap;
    mirror.style.tabSize = cs.tabSize;
    mirror.style.textAlign = cs.textAlign;
    mirror.style.textIndent = cs.textIndent;
    let textHost;
    if (field instanceof HTMLInputElement) {
      mirror.style.display = 'flex';
      mirror.style.alignItems = 'center';
      const span = document.createElement('span');
      span.style.whiteSpace = 'pre';
      span.textContent = value;
      mirror.appendChild(span);
      textHost = span.firstChild;
    } else {
      mirror.textContent = value;
      textHost = mirror.firstChild;
    }
    document.documentElement.appendChild(mirror);
    try {
      if (!textHost || textHost.nodeType !== 3) return false;
      const len = textHost.nodeValue.length;
      const s = Math.max(0, Math.min(start, len));
      const e = Math.max(0, Math.min(end, len));
      if (e <= s) return false;
      const range = document.createRange();
      const lh = getLineHeight(field);
      const scrollX = field.scrollLeft || 0;
      const scrollY = field.scrollTop || 0;
      const normalBoxes = [];
      const mutedBoxes = [];
      const collectSegment = (segStart, segEnd, target) => {
        if (segEnd <= segStart) return;
        range.setStart(textHost, segStart);
        range.setEnd(textHost, segEnd);
        const rects = range.getClientRects();
        for (const r of rects) {
          if (r.width <= 0 || r.height <= 0) continue;
          const half = (lh - r.height) / 2;
          const left = Math.max(r.left - scrollX, boxLeft);
          const right = Math.min(r.right - scrollX, boxLeft + boxWidth);
          const top = Math.max(r.top - scrollY - half, boxTop);
          const bottom = Math.min(r.bottom - scrollY + half, boxTop + boxHeight);
          if (right <= left || bottom <= top) continue;
          target.push({ left, right, top, bottom });
        }
      };
      const pairs = findFormatCodePairs(textHost.nodeValue, s, e);
      if (!pairs.length) {
        collectSegment(s, e, normalBoxes);
      } else {
        let cursor = s;
        for (let i = 0; i < pairs.length; i++) {
          const ps = pairs[i][0];
          const pe = pairs[i][1];
          if (ps > cursor) collectSegment(cursor, ps, normalBoxes);
          collectSegment(ps, pe, mutedBoxes);
          cursor = pe;
        }
        if (cursor < e) collectSegment(cursor, e, normalBoxes);
      }
      if (!normalBoxes.length && !mutedBoxes.length) return false;
      ctx.save();
      ctx.beginPath();
      ctx.rect(boxLeft, boxTop, boxWidth, boxHeight);
      ctx.clip();
      if (normalBoxes.length) {
        ctx.fillStyle = colors.bg;
        const mergedNormal = mergeBoxes(normalBoxes);
        for (const b of mergedNormal) ctx.fillRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
      }
      if (mutedBoxes.length) {
        ctx.fillStyle = colors.hyphBg;
        const mergedMuted = mergeBoxes(mutedBoxes);
        for (const b of mergedMuted) ctx.fillRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
      }
      ctx.restore();
      dirtyRect = { left: boxLeft, top: boxTop, right: boxLeft + boxWidth, bottom: boxTop + boxHeight };
      return true;
    } finally {
      mirror.remove();
    }
  }

  function sameSelection(selection, sig) {
    return !!sig &&
      sig.rangeCount === selection.rangeCount &&
      sig.anchorNode === selection.anchorNode &&
      sig.anchorOffset === selection.anchorOffset &&
      sig.focusNode === selection.focusNode &&
      sig.focusOffset === selection.focusOffset;
  }

  function makeAnchor(nodes, starts, ends, i) {
    const range = document.createRange();
    range.setStart(nodes[i], starts[i]);
    range.setEnd(nodes[i], ends[i]);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    // 记录文档坐标，与页面滚动无关
    return { range, left: rect.left + window.scrollX, top: rect.top + window.scrollY };
  }

  // 取选区首 / 中 / 尾的文字锚点，用于判断高亮是否只是整体平移
  function makeAnchors(nodes, starts, ends) {
    const anchors = [];
    const count = nodes.length;
    if (!count) return anchors;
    const used = new Set();
    const addFrom = (start, step) => {
      for (let tries = 0, i = start; tries < 6 && i >= 0 && i < count; tries++, i += step) {
        if (used.has(i)) continue;
        const a = makeAnchor(nodes, starts, ends, i);
        if (a) {
          used.add(i);
          anchors.push(a);
          return;
        }
      }
    };
    addFrom(0, 1);
    addFrom(count >> 1, 1);
    addFrom(count - 1, -1);
    return anchors;
  }

  // 用锚点检测内容在文档坐标中的整体位移；布局发生非均匀变化时返回 null，改为完整重建
  function computeDrift(geom) {
    const anchors = geom.anchors;
    if (!anchors.length) return null;
    const sx = window.scrollX;
    const sy = window.scrollY;
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      const rect = a.range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return null;
      const sdx = rect.left + sx - a.left;
      const sdy = rect.top + sy - a.top;
      if (i === 0) {
        dx = sdx;
        dy = sdy;
      } else if (Math.abs(sdx - dx) > 0.5 || Math.abs(sdy - dy) > 0.5) {
        return null;
      }
    }
    return { dx, dy };
  }

  function applyCanvasLayer(layerZ, isLight) {
    const blend = isLight ? 'multiply' : 'screen';
    if (appliedBlend !== blend) {
      canvas.style.mixBlendMode = blend;
      appliedBlend = blend;
    }
    const z = String(Math.max(1, layerZ));
    if (appliedZ !== z) {
      canvas.style.zIndex = z;
      appliedZ = z;
    }
  }

  // 设置画布尺寸与定位方式（fixed：视口固定；absolute：文档坐标随页面滚动）
  function ensureSurface(width, height, position, top) {
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(width * dpr));
    const ph = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      dirtyRect = null; // 调整画布尺寸会清空已有内容
    }
    if (appliedWidth !== width) {
      canvas.style.width = width + 'px';
      appliedWidth = width;
    }
    if (appliedHeight !== height) {
      canvas.style.height = height + 'px';
      appliedHeight = height;
    }
    if (appliedPosition !== position) {
      canvas.style.position = position;
      appliedPosition = position;
    }
    if (appliedTop !== top) {
      canvas.style.top = top + 'px';
      appliedTop = top;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // 只清除上一次绘制的区域，避免每次重绘都整块清空
  function clearDirty() {
    if (!canvas || !ctx || !dirtyRect) return;
    const r = dirtyRect;
    dirtyRect = null;
    const x = Math.max(0, Math.floor(r.left) - 1);
    const y = Math.max(0, Math.floor(r.top) - 1);
    const right = Math.min(appliedWidth, Math.ceil(r.right) + 1);
    const bottom = Math.min(appliedHeight, Math.ceil(r.bottom) + 1);
    const w = right - x;
    const h = bottom - y;
    if (w <= 0 || h <= 0) return;
    ctx.clearRect(x, y, w, h);
  }

  // 收起画布：清除像素并恢复为 0 尺寸固定元素，避免绝对定位画布残留影响页面滚动范围或占用显存
  function parkCanvas() {
    if (!canvas) return;
    clearDirty();
    if (appliedPosition !== 'fixed') {
      canvas.style.position = 'fixed';
      appliedPosition = 'fixed';
    }
    if (appliedTop !== 0) {
      canvas.style.top = '0px';
      appliedTop = 0;
    }
    if (canvas.width !== 0 || canvas.height !== 0 || appliedWidth !== 0 || appliedHeight !== 0) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.style.width = '0px';
      canvas.style.height = '0px';
      appliedWidth = 0;
      appliedHeight = 0;
    }
    dirtyRect = null;
  }

  // 量取页面真实内容高度：临时让绝对定位画布脱离文档流，避免它自身把滚动高度撑大
  function measureDocHeight(vh) {
    const doc = document.documentElement;
    let canvasPos = '';
    if (canvas && canvas.style.position === 'absolute') {
      canvasPos = 'absolute';
      canvas.style.position = 'fixed';
    }
    const height = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0, vh);
    if (canvasPos) canvas.style.position = canvasPos;
    return height;
  }

  // 固定画布模式：视口坐标绘制（内部滚动容器 / 固定定位内容）
  function renderFixed(geom, drift, colors) {
    if (!geom.normal.length && !geom.hyph.length) {
      clearDirty();
      geom.colorKey = colorsKey(colors);
      forceRedraw = false;
      return;
    }
    if (!ensureCanvas()) return;
    clearDirty();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    ensureSurface(vw, vh, 'fixed', 0);
    applyCanvasLayer(geom.layerZ, colors.isLight);
    const offsetX = drift.dx - window.scrollX;
    const offsetY = drift.dy - window.scrollY;
    const clipRectCache = new Map();
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;

    const drawBoxes = (boxes, color) => {
      if (!boxes.length) return;
      ctx.fillStyle = color;
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        let left = b.left + offsetX;
        let right = b.right + offsetX;
        let top = b.top + offsetY;
        let bottom = b.bottom + offsetY;
        if (right <= 0 || left >= vw || bottom <= 0 || top >= vh) continue;
        if (left < 0) left = 0;
        if (right > vw) right = vw;
        if (top < 0) top = 0;
        if (bottom > vh) bottom = vh;
        const clip = b.clip;
        for (let j = 0; j < clip.length; j++) {
          const a = clip[j];
          let r = clipRectCache.get(a);
          if (!r) {
            r = a.getBoundingClientRect();
            clipRectCache.set(a, r);
          }
          if (r.left > left) left = r.left;
          if (r.top > top) top = r.top;
          if (r.right < right) right = r.right;
          if (r.bottom < bottom) bottom = r.bottom;
          if (right <= left || bottom <= top) break;
        }
        if (right <= left || bottom <= top) continue;
        ctx.fillRect(left, top, right - left, bottom - top);
        if (left < minL) minL = left;
        if (top < minT) minT = top;
        if (right > maxR) maxR = right;
        if (bottom > maxB) maxB = bottom;
      }
    };
    drawBoxes(geom.normal, colors.bg);
    drawBoxes(geom.hyph, colors.hyphBg);
    dirtyRect = minL === Infinity ? null : { left: minL, top: minT, right: maxR, bottom: maxB };
    geom.band = null;
    geom.idle = false;
    geom.colorKey = colorsKey(colors);
    forceRedraw = false;
  }

  // 文档画布模式：画布绝对定位在文档中，随页面原生滚动，无需逐帧重绘
  function renderDoc(geom, drift, colors) {
    const key = colorsKey(colors);
    if (!geom.normal.length && !geom.hyph.length) {
      parkCanvas();
      geom.band = null;
      geom.idle = true;
      geom.colorKey = key;
      forceRedraw = false;
      return;
    }
    if (!ensureCanvas()) return;
    const bounds = geom.bounds;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const dpr = window.devicePixelRatio || 1;
    const buffer = Math.round(vh * 0.5);
    // 限制画布像素量，避免高分屏占用过多显存
    const maxByPixels = Math.max(vh, Math.floor(10e6 / Math.max(1, vw * dpr * dpr)));
    const maxHeight = Math.max(vh, Math.min(Math.round(vh * 3), maxByPixels));
    const selTop = bounds.top + drift.dy;
    const selBottom = bounds.bottom + drift.dy;
    const viewTop = scrollY;
    const viewBottom = scrollY + vh;
    let top = Math.min(selTop, viewTop) - buffer;
    let bottom = Math.max(selBottom, viewBottom) + buffer;
    if (bottom - top > maxHeight) {
      const center = (viewTop + viewBottom) / 2;
      top = center - maxHeight / 2;
      bottom = top + maxHeight;
    }
    top = Math.max(0, Math.floor(top));
    let height = Math.max(1, Math.ceil(bottom - top));
    // 画布必须完全落在页面内容高度内，否则绝对定位元素会撑大页面滚动范围
    const docHeight = measureDocHeight(vh);
    if (height > docHeight) height = docHeight;
    if (top + height > docHeight) top = Math.max(0, docHeight - height);

    clearDirty();
    ensureSurface(vw, height, 'absolute', top);
    applyCanvasLayer(geom.layerZ, colors.isLight);
    const clipRectCache = new Map();
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;

    const drawBoxes = (boxes, color) => {
      if (!boxes.length) return;
      ctx.fillStyle = color;
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        let left = b.left + drift.dx;
        let right = b.right + drift.dx;
        let topDoc = b.top + drift.dy;
        let bottomDoc = b.bottom + drift.dy;
        if (right <= 0 || left >= vw || bottomDoc <= top || topDoc >= top + height) continue;
        const clip = b.clip;
        for (let j = 0; j < clip.length; j++) {
          const a = clip[j];
          let r = clipRectCache.get(a);
          if (!r) {
            r = a.getBoundingClientRect();
            clipRectCache.set(a, r);
          }
          // 裁剪容器当前视口矩形转换为文档坐标
          const cl = r.left + scrollX;
          const ct = r.top + scrollY;
          const cr = r.right + scrollX;
          const cb = r.bottom + scrollY;
          if (cl > left) left = cl;
          if (ct > topDoc) topDoc = ct;
          if (cr < right) right = cr;
          if (cb < bottomDoc) bottomDoc = cb;
          if (right <= left || bottomDoc <= topDoc) break;
        }
        if (right <= left || bottomDoc <= topDoc) continue;
        let x = left;
        let y = topDoc - top;
        let w = right - left;
        let h = bottomDoc - topDoc;
        if (x < 0) {
          w += x;
          x = 0;
        }
        if (y < 0) {
          h += y;
          y = 0;
        }
        if (x + w > vw) w = vw - x;
        if (y + h > height) h = height - y;
        if (w <= 0 || h <= 0) continue;
        ctx.fillRect(x, y, w, h);
        if (x < minL) minL = x;
        if (y < minT) minT = y;
        if (x + w > maxR) maxR = x + w;
        if (y + h > maxB) maxB = y + h;
      }
    };
    drawBoxes(geom.normal, colors.bg);
    drawBoxes(geom.hyph, colors.hyphBg);
    dirtyRect = minL === Infinity ? null : { left: minL, top: minT, right: maxR, bottom: maxB };
    geom.band = { top, height, width: vw };
    geom.docHeight = docHeight;
    geom.idle = false;
    geom.colorKey = key;
    forceRedraw = false;
  }

  function renderDocIfNeeded(geom, drift, colors) {
    const vh = window.innerHeight;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const scrollY = window.scrollY;
    const key = colorsKey(colors);
    if (!geom.bounds) {
      if (!geom.idle || geom.colorKey !== key) {
        parkCanvas();
        geom.band = null;
        geom.idle = true;
        geom.colorKey = key;
      }
      forceRedraw = false;
      return;
    }
    const buffer = Math.round(vh * 0.5);
    const selTop = geom.bounds.top + drift.dy;
    const selBottom = geom.bounds.bottom + drift.dy;
    // 选区远离视口：清空一次后跳过重绘，等待重新滚回
    if (selBottom < scrollY - buffer || selTop > scrollY + vh + buffer) {
      if (!geom.idle || geom.colorKey !== key) {
        parkCanvas();
        geom.band = null;
        geom.idle = true;
        geom.colorKey = key;
      }
      forceRedraw = false;
      return;
    }
    const margin = Math.min(Math.round(vh * 0.25), 200);
    const band = geom.band;
    if (band && !forceRedraw && geom.colorKey === key &&
      Math.abs(drift.dx) < 0.05 && Math.abs(drift.dy) < 0.05 &&
      band.width === vw) {
      const bandBottom = band.top + band.height;
      // 画布贴住文档首尾时该侧不存在额外滚动空间，无需保留安全边距
      const topOk = band.top <= 0 ? scrollY >= 0 : scrollY >= band.top + margin;
      const bottomOk = bandBottom >= geom.docHeight ? scrollY + vh <= bandBottom : scrollY + vh <= bandBottom - margin;
      if (topOk && bottomOk) {
        // 画布随文档原生滚动且仍完整覆盖视口，无需重绘
        return;
      }
    }
    renderDoc(geom, drift, colors);
  }

  function syncHighlight() {
    scheduled = false;
    const colors = getColors();
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      geometry = null;
      clearHighlightRanges();
      if (ensureCanvas()) {
        clearDirty();
        ensureSurface(window.innerWidth, window.innerHeight, 'fixed', 0);
        applyCanvasLayer(getLayerZ(active), colors.isLight);
        drawFieldSelection(active, colors);
      }
      forceRedraw = false;
      return;
    }

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      geometry = null;
      clearHighlightRanges();
      parkCanvas();
      return;
    }

    if (geometry && sameSelection(selection, geometry.sig)) {
      const drift = computeDrift(geometry);
      if (drift) {
        if (geometry.mode === 'doc') renderDocIfNeeded(geometry, drift, colors);
        else renderFixed(geometry, drift, colors);
        return;
      }
    }

    const out = {
      normalBoxes: [], hyphBoxes: [], nodes: [], starts: [], ends: [],
      docScroll: true
    };
    let layerZ = 0;
    for (let i = 0; i < selection.rangeCount; i++) {
      const z = collectRangeData(selection.getRangeAt(i), out);
      if (z > layerZ) layerZ = z;
    }
    syncHighlightRanges(out.nodes, out.starts, out.ends);

    // 统一转为文档坐标（视口矩形 + 当前页面滚动偏移）
    const sx = window.scrollX;
    const sy = window.scrollY;
    const toDoc = boxes => {
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        b.left += sx;
        b.right += sx;
        b.top += sy;
        b.bottom += sy;
      }
      return boxes;
    };
    const normal = mergeBoxes(toDoc(out.normalBoxes));
    const hyph = mergeBoxes(toDoc(out.hyphBoxes));
    let bTop = Infinity;
    let bBottom = -Infinity;
    let bLeft = Infinity;
    let bRight = -Infinity;
    for (const boxes of [normal, hyph]) {
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        if (b.top < bTop) bTop = b.top;
        if (b.bottom > bBottom) bBottom = b.bottom;
        if (b.left < bLeft) bLeft = b.left;
        if (b.right > bRight) bRight = b.right;
      }
    }
    geometry = {
      normal,
      hyph,
      bounds: bTop === Infinity ? null : { left: bLeft, top: bTop, right: bRight, bottom: bBottom },
      layerZ,
      anchors: makeAnchors(out.nodes, out.starts, out.ends),
      sig: {
        rangeCount: selection.rangeCount,
        anchorNode: selection.anchorNode,
        anchorOffset: selection.anchorOffset,
        focusNode: selection.focusNode,
        focusOffset: selection.focusOffset
      },
      mode: out.docScroll ? 'doc' : 'fixed',
      band: null,
      idle: false,
      colorKey: ''
    };
    if (geometry.mode === 'doc') renderDoc(geometry, { dx: 0, dy: 0 }, colors);
    else renderFixed(geometry, { dx: 0, dy: 0 }, colors);
  }

  function scheduleSync() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(syncHighlight);
  }

  document.addEventListener('selectionchange', scheduleSync);
  document.addEventListener('copy', scheduleSync, true);
  document.addEventListener('select', scheduleSync, true);
  document.addEventListener('input', scheduleSync, true);
  document.addEventListener('keyup', scheduleSync, true);
  document.addEventListener('mouseup', scheduleSync, true);
  document.addEventListener('focusin', scheduleSync, true);
  document.addEventListener('focusout', scheduleSync, true);
  document.addEventListener('scroll', scheduleSync, true);
  window.addEventListener('resize', () => {
    geometry = null;
    forceRedraw = true;
    scheduleSync();
  });
  if (window.MutationObserver) {
    new MutationObserver(() => {
      forceRedraw = true;
      scheduleSync();
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme']
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncHighlight, { once: true });
  } else {
    syncHighlight();
  }
})();
