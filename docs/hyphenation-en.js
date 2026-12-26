/*! Letter-break helper for MineGloss
 *  不再依赖任何断词/分词规则：任意相邻字母之间都允许断开（通过软连字符 U+00AD 标记断点）。
 *  保持与原先相同的浏览器全局接口：window.Hypher、window.HyphenationEnUs
 */
(function (global) {
  'use strict';

  var SOFT_HYPHEN = '\u00AD';
  var LETTER_RE = /[A-Za-z]/;

  /**
   * 兼容原 Hypher 构造签名；不再使用语言断词规则。
   * @param {Object=} language
   * @constructor
   */
  function Hypher(language) {
    this.language = language || null;
  }

  /**
   * 将文本切分为可在任意相邻字母之间断开的片段数组。
   * 仅字母与字母之间产生断点，非字母字符与其相邻内容保持在同一片段。
   * @param {string} word
   * @return {Array.<string>}
   */
  Hypher.prototype.hyphenate = function (word) {
    if (typeof word !== 'string' || word.length < 2) return [word || ''];
    var parts = [];
    var current = '';
    for (var i = 0; i < word.length; i += 1) {
      var ch = word.charAt(i);
      if (i > 0 && current && LETTER_RE.test(ch) && LETTER_RE.test(word.charAt(i - 1))) {
        parts.push(current);
        current = ch;
      } else {
        current += ch;
      }
    }
    if (current) parts.push(current);
    return parts;
  };

  /**
   * 兼容原接口：在可断开的字母之间插入软连字符。
   * @param {string} str
   * @param {number=} minLength
   * @return {string}
   */
  Hypher.prototype.hyphenateText = function (str, minLength) {
    var min = minLength && minLength > 2 ? minLength : 2;
    return String(str).replace(/[A-Za-z]+/g, function (word) {
      if (word.length < min) return word;
      return this.hyphenate(word).join(SOFT_HYPHEN);
    }.bind(this));
  };

  var HyphenationEnUs = {
    'id': ['en-us', 'en'],
    'leftmin': 1,
    'rightmin': 1,
    'patterns': {}
  };

  global.Hypher = Hypher;
  global.HyphenationEnUs = HyphenationEnUs;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Hypher: Hypher, HyphenationEnUs: HyphenationEnUs };
  }
})(typeof window !== 'undefined' ? window : globalThis);
