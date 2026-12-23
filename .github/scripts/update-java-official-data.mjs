// 同步 Mojang Java 版官方语言数据到 data/java_official/
// 逻辑对齐 minecraft-bilin 的 src/fetch_jar.py：
//   - 默认取 version_manifest_v2.json 的 latest.release
//   - 语言文件优先从 assetIndex 指向的资源 CDN 下载（sha1 校验）
//   - assetIndex 中缺失的语言（如 en_us）从 client.jar 的 assets/minecraft/lang/ 解包
// 产物：data/java_official/en_us.json、zh_cn.json、manifest.json
//
// 用法：
//   node .github/scripts/update-java-official-data.mjs            # 最新正式版
//   node .github/scripts/update-java-official-data.mjs --version 26.4
//   node .github/scripts/update-java-official-data.mjs --dry-run  # 只打印版本与地址

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const VERSION_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const LANG_PREFIX = 'minecraft/lang/';
const TARGET_LANGS = ['en_us', 'zh_cn'];

const ROOT = path.resolve('.');
const OUT_DIR = path.join(ROOT, 'data', 'java_official');

function parseArgs(argv) {
  const args = { version: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version') args.version = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
  }
  return args;
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'MineGloss-sync' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
}

async function fetchBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'MineGloss-sync' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function downloadToFile(url, file) {
  const res = await fetch(url, { headers: { 'User-Agent': 'MineGloss-sync' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

// 从 zip（client.jar）中解出指定路径的文件，避免引入第三方依赖
function readZipEntry(file, entryPath) {
  const buf = fs.readFileSync(file);
  const minEocd = Math.max(0, buf.length - 0xffff - 22);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');

  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip: bad central directory');
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);

    if (name === entryPath) {
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const data = buf.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`zip: unsupported method ${method}`);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`zip: ${entryPath} not found`);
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

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const versionManifest = await fetchJson(VERSION_MANIFEST_URL);
  const version = args.version || versionManifest.latest.release;
  const entry = versionManifest.versions.find(v => v.id === version);
  if (!entry) throw new Error(`版本 ${version} 不在官方版本清单中`);

  const info = await fetchJson(entry.url);
  const index = await fetchJson(info.assetIndex.url);

  const cdnUrls = {};
  for (const lang of TARGET_LANGS) {
    const obj = index.objects[LANG_PREFIX + lang + '.json'];
    cdnUrls[lang] = obj
      ? `https://resources.download.minecraft.net/${obj.hash.slice(0, 2)}/${obj.hash}`
      : null;
  }

  console.log(`version: ${version}`);
  for (const lang of TARGET_LANGS) {
    console.log(`${lang}: ${cdnUrls[lang] || '(client.jar)'}`);
  }
  if (args.dryRun) return;

  const missing = TARGET_LANGS.filter(lang => !cdnUrls[lang]);
  let jarPath = null;
  if (missing.length) {
    jarPath = path.join(os.tmpdir(), `minecraft-client-${version}.jar`);
    console.log(`downloading client.jar (${info.downloads.client.size} bytes) ...`);
    await downloadToFile(info.downloads.client.url, jarPath);
  }

  const langSha1s = {};
  let changed = false;
  for (const lang of TARGET_LANGS) {
    let data;
    if (cdnUrls[lang]) {
      console.log(`downloading ${lang}.json ...`);
      data = await fetchBuffer(cdnUrls[lang]);
      const expected = index.objects[LANG_PREFIX + lang + '.json'].hash;
      if (sha1(data) !== expected) throw new Error(`sha1 校验失败: ${lang}`);
    } else {
      data = readZipEntry(jarPath, `assets/minecraft/lang/${lang}.json`);
    }
    langSha1s[lang] = sha1(data);
    if (writeIfChanged(path.join(OUT_DIR, lang + '.json'), data)) {
      changed = true;
      console.log(`updated ${lang}.json (${data.length} bytes)`);
    } else {
      console.log(`${lang}.json unchanged (${data.length} bytes)`);
    }
  }
  if (jarPath) fs.rmSync(jarPath, { force: true });

  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  const prev = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null;
  const sameVersion = prev
    && prev.mcVersion === version
    && TARGET_LANGS.every(lang => prev.langSha1s && prev.langSha1s[lang] === langSha1s[lang]);

  if (!sameVersion) {
    const manifest = {
      mcVersion: version,
      downloadedAt: new Date().toISOString(),
      assetIndexUrl: info.assetIndex.url,
      langSha1s
    };
    writeIfChanged(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    changed = true;
    console.log(`manifest updated -> ${version}`);
  } else {
    console.log(`manifest unchanged -> ${version}`);
  }

  console.log(changed ? 'CHANGED=true' : 'CHANGED=false');
}

main().catch(err => {
  console.error(`FATAL: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
