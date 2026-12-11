import fs from 'node:fs';
import path from 'node:path';

const TRANSLATIONS_PATH = path.resolve('data/translations.json');
const ISSUES_JSON = process.env.ISSUES_JSON;

function fail(msg) {
  console.error(`FATAL: ${msg}`);
  process.exit(1);
}

// 解析 Issue 正文：新格式为 [[id, translation], ...]；兼容旧 Issue 的单对象格式
function parseIssueBody(body) {
  try {
    const obj = JSON.parse(body);
    const items = Array.isArray(obj) ? obj : [obj];
    const out = [];
    for (const it of items) {
      const id = Array.isArray(it) ? it[0] : it?.id ?? it?.entry_id;
      const translation = Array.isArray(it) ? it[1] : it?.translation ?? it?.suggested_translation;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) continue;
      if (typeof translation !== 'string' || translation.length < 1 || translation.length > 2048) continue;
      out.push({ id, translation });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

function main() {
  if (!ISSUES_JSON) fail('ISSUES_JSON env missing');
  let issues;
  try {
    issues = JSON.parse(ISSUES_JSON);
  } catch {
    fail('ISSUES_JSON invalid');
  }
  if (!Array.isArray(issues) || issues.length === 0) fail('no issues');

  const raw = fs.readFileSync(TRANSLATIONS_PATH, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    fail('translations.json invalid');
  }

  if (!data.community || typeof data.community !== 'object') data.community = {};

  let changed = false;

  for (const issue of issues) {
    const parsed = parseIssueBody(issue.body);
    if (!parsed) {
      console.warn(`Skip issue #${issue.number}: invalid body`);
      continue;
    }

    for (const item of parsed) {
      const list = data.community[item.id] || [];

      // 清洗：同一翻译键下已存在相同译名文本则跳过
      const existing = list.find(c => c.translation === item.translation);
      if (existing) {
        console.warn(`Skip issue #${issue.number}: duplicate translation "${item.translation}"`);
        continue;
      }

      list.push({
        translation: item.translation
      });
      data.community[item.id] = list;
      changed = true;
    }
  }

  if (!changed) {
    console.log('No changes');
    return;
  }

  data.version += 1;
  data.updated_at = new Date().toISOString();
  fs.writeFileSync(TRANSLATIONS_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(`Updated translations.json to version ${data.version}`);
}

main();
