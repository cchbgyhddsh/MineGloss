// MineGloss-麦译拾遗 Worker（最小可运行样本）
// 职责：
//   1) GET  /stats                    仅返回下载计数（官方数据由前端直读本仓库 data/java_official/）
//   2) POST /api/download             批量记录所选译名的下载次数
//   3) POST /api/submit-translations  批量提交新译名（创建 Issue 待人工审核）
// 官方数据（键/英文/中文）由 Actions 同步到本仓库，Worker 仅存社区译名。

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

// 无 D1 时的内存计数兜底（仅演示，进程重启即清零）
const memoryCounts = new Map();

function countKey(entryId, translation) {
  return entryId + "\u0000" + translation;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra }
  });
}

async function getAllCounts(env) {
  const map = new Map();
  if (env.DB) {
    const { results } = await env.DB.prepare(
      "SELECT entry_id, translation, count FROM download_count"
    ).all();
    for (const r of results) map.set(countKey(r.entry_id, r.translation), r.count);
  } else {
    for (const [k, v] of memoryCounts) map.set(k, v);
  }
  return map;
}

async function incrementDownload(env, entryId, translation) {
  if (env.DB) {
    await env.DB.prepare(
      "INSERT INTO download_count (entry_id, translation, count) VALUES (?, ?, 1) ON CONFLICT(entry_id, translation) DO UPDATE SET count = count + 1"
    ).bind(entryId, translation).run();
    const row = await env.DB.prepare(
      "SELECT count FROM download_count WHERE entry_id = ? AND translation = ?"
    ).bind(entryId, translation).first();
    return row ? row.count : 1;
  }
  const k = countKey(entryId, translation);
  const next = (memoryCounts.get(k) || 0) + 1;
  memoryCounts.set(k, next);
  return next;
}

const ISSUE_BODY_LIMIT = 60000; // GitHub Issue 正文上限 65536，留出余量
const ISSUE_TITLE_LIMIT = 200; // 标题上限 256，留出余量

// 按正文体积切分提交项：每组序列化后不超过正文上限
function chunkByBodyLimit(pairs) {
  const chunks = [];
  let current = [];
  let size = 2; // "[]"
  for (const pair of pairs) {
    const len = JSON.stringify(pair).length + (current.length ? 1 : 0); // 逗号分隔
    if (current.length && size + len > ISSUE_BODY_LIMIT) {
      chunks.push(current);
      current = [];
      size = 2;
    }
    current.push(pair);
    size += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// 标题：【N个】首个 id 首个译名（超长译名截断）
function buildTitle(count, entryId, translation) {
  const head = `【${count}个】${entryId} `;
  const room = ISSUE_TITLE_LIMIT - head.length;
  return head + (translation.length > room ? translation.slice(0, Math.max(0, room - 1)) + "…" : translation);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;

      // CORS 预检
      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // GET /stats：仅返回下载计数
      if (method === "GET" && path === "/stats") {
        try {
          const counts = await getAllCounts(env);
          const obj = {};
          for (const [k, v] of counts) obj[k] = v;
          return json(obj, 200, CORS_HEADERS);
        } catch {
          return json({}, 200, CORS_HEADERS);
        }
      }

      // POST /api/download：批量计数
      if (method === "POST" && path === "/api/download") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid_body" }, 400, CORS_HEADERS);
        }
        const items = body?.items;
        if (!Array.isArray(items) || items.length < 1 || items.length > 1000) {
          return json({ error: "invalid_items" }, 400, CORS_HEADERS);
        }
        const results = [];
        for (const it of items) {
          const entryId = it?.entry_id;
          const translation = it?.translation;
          if (typeof entryId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(entryId)) continue;
          if (typeof translation !== "string" || translation.length < 1 || translation.length > 2048) continue;
          try {
            const count = await incrementDownload(env, entryId, translation);
            results.push({ entry_id: entryId, translation, count });
          } catch {
            // 忽略单条计数失败
          }
        }
        return json({ results }, 200, CORS_HEADERS);
      }

      // POST /api/submit-translations：批量提交 → 合并为 Issue（超限时拆分）
      if (method === "POST" && path === "/api/submit-translations") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid_body" }, 400, CORS_HEADERS);
        }
        const submissions = body?.submissions;
        if (!Array.isArray(submissions) || submissions.length < 1 || submissions.length > 500) {
          return json({ error: "invalid_submissions" }, 400, CORS_HEADERS);
        }

        // 校验并压缩为 [id, translation] 对，跳过非法项
        const pairs = [];
        for (const s of submissions) {
          const entryId = s?.id ?? s?.entry_id;
          const translation = s?.translation;
          if (typeof entryId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(entryId)) continue;
          if (typeof translation !== "string" || translation.length < 1 || translation.length > 2048) continue;
          pairs.push([entryId, translation]);
        }
        if (!pairs.length) return json({ error: "invalid_submissions" }, 400, CORS_HEADERS);

        // 演示模式：无 GITHUB_TOKEN 时不真实创建 Issue
        if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
          return json({ demo: true, total: pairs.length, issue_count: 1 }, 200, CORS_HEADERS);
        }

        const issues = [];
        for (const chunk of chunkByBodyLimit(pairs)) {
          const [firstId, firstTranslation] = chunk[0];
          const title = buildTitle(chunk.length, firstId, firstTranslation);
          const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.GITHUB_TOKEN}`,
              Accept: "application/vnd.github+json",
              "User-Agent": "toy-translation-worker",
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ title, body: JSON.stringify(chunk), labels: ["pending-review"] })
          });
          if (res.status === 201) {
            const created = await res.json();
            issues.push({ number: created.number, count: chunk.length });
          }
        }

        return json({ total: pairs.length, issue_count: issues.length, issues }, 200, CORS_HEADERS);
      }

      return json({ error: "not_found" }, 404, CORS_HEADERS);
    } catch (e) {
      return json({ error: "internal_error", detail: String(e && e.message || e) }, 500, CORS_HEADERS);
    }
  }
};
