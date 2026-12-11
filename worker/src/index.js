// MineGloss-麦译拾遗 Worker（最小可运行样本）
// 职责：
//   1) GET  /stats                    仅返回下载计数（官方数据由前端直读 minecraft-bilin）
//   2) POST /api/download             批量记录所选译名的下载次数
//   3) POST /api/submit-translations  批量提交新译名（创建 Issue 待人工审核）
// 官方数据（键/英文/中文）由前端直读 minecraft-bilin，本地仅存社区译名。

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

      // POST /api/submit-translations：批量提交 → 创建 Issue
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

        const results = [];
        for (const s of submissions) {
          const entryId = s?.entry_id;
          const translation = s?.translation;
          if (typeof entryId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(entryId)) continue;
          if (typeof translation !== "string" || translation.length < 1 || translation.length > 2048) continue;
          const source = typeof s?.source === "string" ? s.source : entryId;
          const official = typeof s?.official === "string" ? s.official : "";

          const payload = {
            type: "translation_suggestion",
            entry_id: entryId,
            source,
            official,
            suggested_translation: translation,
            submitted_by: "anonymous",
            note: ""
          };

          // 演示模式：无 GITHUB_TOKEN 时不真实创建 Issue
          if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
            results.push({ entry_id: entryId, translation, issue_number: 1000 + results.length });
            continue;
          }

          const title = `[译名建议] ${entryId} · ${source}`;
          const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.GITHUB_TOKEN}`,
              Accept: "application/vnd.github+json",
              "User-Agent": "toy-translation-worker",
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ title, body: JSON.stringify(payload), labels: ["pending-review"] })
          });
          if (res.status === 201) {
            const created = await res.json();
            results.push({ entry_id: entryId, translation, issue_number: created.number });
          }
        }

        return json({ results }, 200, CORS_HEADERS);
      }

      return json({ error: "not_found" }, 404, CORS_HEADERS);
    } catch (e) {
      return json({ error: "internal_error", detail: String(e && e.message || e) }, 500, CORS_HEADERS);
    }
  }
};
