// 同步 Mojang 基岩版官方语言数据到 data/bedrock_official/
// 数据源：https://github.com/Mojang/bedrock-samples/tree/main/resource_pack/texts
//   - 下载 en_US.lang、zh_CN.lang
//   - 将 key=value 文本转换为 JSON（去除 BOM，跳过空行与 # 注释行）
// 产物：data/bedrock_official/en_us.json、zh_cn.json、manifest.json
//
// 用法：
//   node .github/scripts/update-bedrock-official-data.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const REPO = 'Mojang/bedrock-samples';
const BRANCH = 'main';
const TEXTS_DIR = 'resource_pack/texts';
const SOURCE_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${TEXTS_DIR}`;
const RELEASES_LATEST_URL = `https://github.com/${REPO}/releases/latest`;
const TARGET_LANGS = [
  { id: 'en_us', file: 'en_US.lang' },
  { id: 'zh_cn', file: 'zh_CN.lang' }
];

const ROOT = path.resolve('.');
const OUT_DIR = path.join(ROOT, 'data', 'bedrock_official');
const USER_AGENT = 'MineGloss-sync';

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.text();
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function convertLangText(text) {
  const data = {};
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    data[key] = line.slice(eq + 1);
  }
  return data;
}

// 仅在内容变化时写文件，输出是否变化
function writeIfChanged(file, buf) {
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file);
    if (old.equals(buf)) return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return true;
}

async function fetchLatestVersion() {
  try {
    const res = await fetch(RELEASES_LATEST_URL, {
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT }
    });
    const location = res.headers.get('location') || '';
    const match = location.match(/\/releases\/tag\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch (err) {
    console.warn(`warn: 获取基岩版最新版本失败 (${err && err.message ? err.message : err})`);
    return null;
  }
}

async function main() {
  const bedrockVersion = await fetchLatestVersion();
  console.log(`version: ${bedrockVersion || '(unknown)'}`);

  const langSha1s = {};
  let changed = false;
  for (const { id, file } of TARGET_LANGS) {
    console.log(`downloading ${file} ...`);
    const text = await fetchText(`${SOURCE_BASE}/${file}`);
    const json = Buffer.from(JSON.stringify(convertLangText(text), null, 2) + '\n');
    langSha1s[id] = sha1(json);
    if (writeIfChanged(path.join(OUT_DIR, id + '.json'), json)) {
      changed = true;
      console.log(`updated ${id}.json (${json.length} bytes)`);
    } else {
      console.log(`${id}.json unchanged (${json.length} bytes)`);
    }
  }

  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  const prev = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null;
  const sameVersion = prev
    && prev.bedrockVersion === bedrockVersion
    && TARGET_LANGS.every(({ id }) => prev.langSha1s && prev.langSha1s[id] === langSha1s[id]);

  if (!sameVersion) {
    const manifest = {
      bedrockVersion,
      downloadedAt: new Date().toISOString(),
      source: `https://github.com/${REPO}/tree/${BRANCH}/${TEXTS_DIR}`,
      langSha1s
    };
    writeIfChanged(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    changed = true;
    console.log(`manifest updated -> ${bedrockVersion || '(unknown)'}`);
  } else {
    console.log(`manifest unchanged -> ${bedrockVersion || '(unknown)'}`);
  }

  console.log(changed ? 'CHANGED=true' : 'CHANGED=false');
}

main().catch(err => {
  console.error(`FATAL: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
