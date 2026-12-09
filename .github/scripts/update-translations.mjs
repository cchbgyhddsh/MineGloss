import fs from 'node:fs';
import path from 'node:path';

const TRANSLATIONS_PATH = path.resolve('data/translations.json');
const ISSUES_JSON = process.env.ISSUES_JSON;

function fail(msg) {
  console.error(`FATAL: ${msg}`);
  process.exit(1);
}

function parseIssueBody(body) {
  try {
    const obj = JSON.parse(body);
    if (obj.type !== 'translation_suggestion') return null;
    if (typeof obj.entry_id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(obj.entry_id)) return null;
    if (typeof obj.suggested_translation !== 'string' || obj.suggested_translation.length < 1 || obj.suggested_translation.length > 2048) return null;
    if (typeof obj.submitted_by !== 'string' || obj.submitted_by.length < 1 || obj.submitted_by.length > 64) return null;
    return obj;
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

    const list = data.community[parsed.entry_id] || [];

    // 清洗：同一翻译键下已存在相同译名文本则跳过
    const existing = list.find(c => c.translation === parsed.suggested_translation);
    if (existing) {
      console.warn(`Skip issue #${issue.number}: duplicate translation "${parsed.suggested_translation}"`);
      continue;
    }

    list.push({
      translation: parsed.suggested_translation,
      by: parsed.submitted_by
    });
    data.community[parsed.entry_id] = list;
    changed = true;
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
