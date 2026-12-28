// 台中公車查詢代理（Cloudflare Workers）
// 手機網頁 / App -> 這個代理 -> TDX。Client Secret 只放在 Workers Secrets，不進前端。
// 需要設定的 Secrets：TDX_CLIENT_ID、TDX_CLIENT_SECRET

const TDX_TOKEN_URL =
  "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token";
const TDX_BASE = "https://tdx.transportdata.tw/api/basic/v2";
const CITY = "Taichung";

// Token 快取在記憶體，效期一天，提前 5 分鐘換新
let cachedToken = null;
let tokenExpiresAt = 0;

// 路線站序 L1 記憶體快取（搭配下方 Cloudflare Edge Cache 當 L2，快取 24 小時）
const routeStopsCache = new Map(); // routeName -> { at, stops }
const ROUTE_STOPS_TTL_SEC = 24 * 60 * 60;
const ROUTE_STOPS_TTL_MS = ROUTE_STOPS_TTL_SEC * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getToken(env, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedToken && now < tokenExpiresAt - 5 * 60 * 1000) {
    return cachedToken;
  }
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: env.TDX_CLIENT_ID,
    client_secret: env.TDX_CLIENT_SECRET,
  });
  const res = await fetch(TDX_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error("TDX token 取得失敗：" + res.status);
  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiresAt = now + (data.expires_in || 86400) * 1000;
  return cachedToken;
}

// 統一封裝 TDX GET：401 自動換 token 重試，429 退避重試（最多 2 次）
async function tdxGet(env, path, { maxRetries = 2 } = {}) {
  let tokenRefreshed = false;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const token = await getToken(env, tokenRefreshed);
    const res = await fetch(TDX_BASE + path, {
      headers: { authorization: "Bearer " + token, accept: "application/json" },
    });
    if (res.status === 401 && !tokenRefreshed) {
      cachedToken = null;
      tokenExpiresAt = 0;
      tokenRefreshed = true;
      continue;
    }
    if (res.status === 429 && attempt < maxRetries) {
      await sleep(1500 * (attempt + 1)); // 1.5s, 3s
      continue;
    }
    if (!res.ok) throw new Error("TDX 查詢失敗：" + res.status + " " + path);
    return res.json();
  }
}

function jsonResponse(data, status = 200, maxAge = 25) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      // 錯誤回應絕不快取，避免 503 卡住 25 秒
      "cache-control": status === 200 ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

// ===== 路線站序雙層快取（L1 記憶體 + L2 Cloudflare Edge Cache）=====
function routeCacheKey(routeName) {
  return new Request(
    `https://tbus-cache.internal/stop-of-route/${CITY}/${encodeURIComponent(routeName)}`
  );
}

async function getCachedRouteStops(routeName) {
  const mem = routeStopsCache.get(routeName);
  if (mem && Date.now() - mem.at < ROUTE_STOPS_TTL_MS) return mem.stops;
  try {
    const edge = await caches.default.match(routeCacheKey(routeName));
    if (edge) {
      const stops = await edge.json();
      routeStopsCache.set(routeName, { at: Date.now(), stops });
      return stops;
    }
  } catch (_) {}
  return null;
}

async function setCachedRouteStops(routeName, stops) {
  routeStopsCache.set(routeName, { at: Date.now(), stops });
  try {
    const res = new Response(JSON.stringify(stops), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${ROUTE_STOPS_TTL_SEC}`,
      },
    });
    await caches.default.put(routeCacheKey(routeName), res);
  } catch (_) {}
}

// 批次查多條路線站序：先吃快取，未命中的合併成 1 次 TDX $filter 請求（且精準比對路線名）
async function getRouteStopsBatch(env, routeNames) {
  const result = new Map();
  const missing = [];
  for (const name of routeNames) {
    const hit = await getCachedRouteStops(name);
    if (hit) {
      result.set(name, hit);
    } else {
      missing.push(name);
    }
  }
  if (missing.length) {
    const filter = missing
      .map((r) => `RouteName/Zh_tw eq '${r.replace(/'/g, "''")}'`)
      .join(" or ");
    const allGroups = await tdxGet(
      env,
      `/Bus/StopOfRoute/City/${CITY}?$filter=${encodeURIComponent(filter)}&$format=JSON`
    );
    const grouped = new Map(missing.map((r) => [r, []]));
    for (const g of allGroups || []) {
      const rName = g.RouteName && g.RouteName.Zh_tw;
      if (rName && grouped.has(rName)) grouped.get(rName).push(g);
    }
    for (const [rName, groups] of grouped.entries()) {
      result.set(rName, groups);
      await setCachedRouteStops(rName, groups);
    }
  }
  return result;
}

// 附近站牌：用 TDX 的 spatialFilter 找半徑內的站位，再分批查預估到站
async function nearby(env, lat, lon, radius) {
  const stations = await tdxGet(
    env,
    `/Bus/Station/City/${CITY}?$spatialFilter=nearby(${lat},${lon},${radius})&$format=JSON`
  );
  const stopUids = [
    ...new Set(stations.flatMap((st) => (st.Stops || []).map((s) => s.StopUID))),
  ];
  let etas = [];
  for (let i = 0; i < stopUids.length; i += 40) {
    if (i > 0) await sleep(200);
    const filter = stopUids
      .slice(i, i + 40)
      .map((u) => `StopUID eq '${u}'`)
      .join(" or ");
    const batch = await tdxGet(
      env,
      `/Bus/EstimatedTimeOfArrival/City/${CITY}?$filter=${encodeURIComponent(filter)}&$format=JSON`
    );
    etas = etas.concat(batch);
  }
  return { stations, etas, updatedAt: new Date().toISOString() };
}

// 兩點距離（公尺）
function distanceM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function walkMinutesOf(distM) {
  return Math.max(1, Math.ceil(distM / 80));
}

// 到站標籤與等車分鐘（修正 Worker UTC 時區 -> 台灣時間 UTC+8）
function etaInfo(eta) {
  if (!eta) return { label: "暫無資料", waitMinutes: null };
  switch (eta.StopStatus) {
    case 1: {
      if (eta.NextBusTime) {
        const t = new Date(eta.NextBusTime);
        if (!Number.isNaN(t.getTime())) {
          const tw = new Date(t.getTime() + 8 * 60 * 60 * 1000);
          const hh = String(tw.getUTCHours()).padStart(2, "0");
          const mm = String(tw.getUTCMinutes()).padStart(2, "0");
          const wait = Math.max(0, Math.round((t.getTime() - Date.now()) / 60000));
          return { label: `尚未發車・${hh}:${mm} 發車`, waitMinutes: wait };
        }
      }
      return { label: "尚未發車", waitMinutes: null };
    }
    case 2: return { label: "交管不停靠", waitMinutes: null };
    case 3: return { label: "末班車已過", waitMinutes: null };
    case 4: return { label: "今日未營運", waitMinutes: null };
  }
  if (eta.EstimateTime == null) return { label: "暫無資料", waitMinutes: null };
  const waitMinutes = Math.floor(eta.EstimateTime / 60);
  if (eta.EstimateTime < 60) return { label: "即將進站", waitMinutes: 0 };
  return { label: "約 " + waitMinutes + " 分鐘", waitMinutes };
}

// 起訖規劃：起點座標 + 目的地站名關鍵字 -> 直達方案
async function planTrip(env, lat, lon, dest) {
  const originStations = await tdxGet(
    env,
    `/Bus/Station/City/${CITY}?$spatialFilter=nearby(${lat},${lon},500)&$format=JSON`
  );
  const destFilter = `contains(StationName/Zh_tw,'${dest.replace(/'/g, "")}')`;
  const destStations = await tdxGet(
    env,
    `/Bus/Station/City/${CITY}?$filter=${encodeURIComponent(destFilter)}&$top=30&$format=JSON`
  );
  if (!destStations.length) {
    return {
      dest,
      plans: [],
      message: `找不到「${dest}」相關站牌，換個關鍵字試試`,
      updatedAt: new Date().toISOString(),
    };
  }

  const destByRoute = new Map();
  for (const st of destStations) {
    const stationName = st.StationName && st.StationName.Zh_tw;
    for (const s of st.Stops || []) {
      const routeName = s.RouteName && s.RouteName.Zh_tw;
      if (!routeName || !s.StopUID) continue;
      if (!destByRoute.has(routeName)) destByRoute.set(routeName, []);
      destByRoute.get(routeName).push({ stationName, stopUID: s.StopUID });
    }
  }

  const candidates = [];
  const seenCandidate = new Set();
  for (const st of originStations) {
    const name = st.StationName && st.StationName.Zh_tw;
    const pos = st.StationPosition || {};
    if (!name || pos.PositionLat == null) continue;
    const dist = Math.round(
      distanceM({ lat, lon }, { lat: pos.PositionLat, lon: pos.PositionLon })
    );
    for (const s of st.Stops || []) {
      const routeName = s.RouteName && s.RouteName.Zh_tw;
      if (!routeName || !s.StopUID || !destByRoute.has(routeName)) continue;
      const key = routeName + "|" + s.StopUID;
      if (seenCandidate.has(key)) continue;
      seenCandidate.add(key);
      candidates.push({
        route: routeName,
        boardName: name,
        boardLat: pos.PositionLat,
        boardLon: pos.PositionLon,
        boardStopUID: s.StopUID,
        boardDistanceM: dist,
        walkMinutes: walkMinutesOf(dist),
      });
    }
  }
  if (!candidates.length) {
    return { dest, plans: [], message: "附近沒有直達車", updatedAt: new Date().toISOString() };
  }

  const boardUids = [...new Set(candidates.map((c) => c.boardStopUID))];
  let etas = [];
  for (let i = 0; i < boardUids.length; i += 40) {
    if (i > 0) await sleep(200);
    const filter = boardUids
      .slice(i, i + 40)
      .map((u) => `StopUID eq '${u}'`)
      .join(" or ");
    const batch = await tdxGet(
      env,
      `/Bus/EstimatedTimeOfArrival/City/${CITY}?$filter=${encodeURIComponent(filter)}&$format=JSON`
    );
    etas = etas.concat(batch);
  }
  const etaByKey = new Map();
  for (const e of etas) {
    const routeName = e.RouteName && e.RouteName.Zh_tw;
    if (!e.StopUID || !routeName) continue;
    const key = `${e.StopUID}|${routeName}|${e.Direction}`;
    const prev = etaByKey.get(key);
    const t = e.EstimateTime != null ? e.EstimateTime : Infinity;
    const pt = prev && prev.EstimateTime != null ? prev.EstimateTime : Infinity;
    if (!prev || t < pt) etaByKey.set(key, e);
  }

  const expanded = [];
  for (const c of candidates) {
    const dirs = [0, 1].filter((d) => etaByKey.has(`${c.boardStopUID}|${c.route}|${d}`));
    if (!dirs.length) {
      expanded.push({ ...c, direction: null, eta: null });
    } else {
      for (const d of dirs) {
        expanded.push({ ...c, direction: d, eta: etaByKey.get(`${c.boardStopUID}|${c.route}|${d}`) });
      }
    }
  }
  for (const c of expanded) {
    const info = etaInfo(c.eta);
    c.etaLabel = info.label;
    c.waitMinutes = info.waitMinutes;
    c.totalMinutes = c.walkMinutes + (info.waitMinutes == null ? 9999 : info.waitMinutes);
  }
  expanded.sort((a, b) => a.totalMinutes - b.totalMinutes || a.boardDistanceM - b.boardDistanceM);

  const routesToCheck = [...new Set(expanded.map((c) => c.route))].slice(0, 6);
  const stopsByRoute = await getRouteStopsBatch(env, routesToCheck);
  const plans = [];

  for (const routeName of routesToCheck) {
    const groups = stopsByRoute.get(routeName) || [];
    const destStops = destByRoute.get(routeName) || [];
    for (const c of expanded.filter((x) => x.route === routeName)) {
      let best = null;
      for (const g of groups) {
        if (c.direction != null && g.Direction !== c.direction) continue;
        const seq = g.Stops || [];
        let boardIdx = seq.findIndex((s) => s.StopUID === c.boardStopUID);
        if (boardIdx < 0) boardIdx = seq.findIndex((s) => s.StopName && s.StopName.Zh_tw === c.boardName);
        if (boardIdx < 0) continue;
        for (const d of destStops) {
          let alightIdx = seq.findIndex((s) => s.StopUID === d.stopUID);
          if (alightIdx < 0) alightIdx = seq.findIndex((s) => s.StopName && s.StopName.Zh_tw === d.stationName);
          if (alightIdx <= boardIdx) continue;
          const rideStops = alightIdx - boardIdx;
          if (!best || rideStops < best.rideStops) {
            best = { direction: g.Direction, alightName: d.stationName, rideStops };
          }
        }
      }
      if (!best) continue;
      plans.push({
        route: c.route,
        direction: best.direction,
        directionLabel: best.direction === 0 ? "去程" : best.direction === 1 ? "返程" : "",
        boardName: c.boardName,
        boardLat: c.boardLat,
        boardLon: c.boardLon,
        boardDistanceM: c.boardDistanceM,
        walkMinutes: c.walkMinutes,
        etaLabel: c.etaLabel,
        waitMinutes: c.waitMinutes,
        alightName: best.alightName,
        rideStops: best.rideStops,
        totalMinutes: c.totalMinutes >= 9999 ? null : c.totalMinutes,
      });
    }
  }

  const deduped = new Map();
  for (const p of plans) {
    const key = `${p.route}|${p.direction}|${p.boardName}`;
    const prev = deduped.get(key);
    if (!prev || (p.totalMinutes ?? Infinity) < (prev.totalMinutes ?? Infinity)) {
      deduped.set(key, p);
    }
  }
  const sorted = [...deduped.values()]
    .sort((a, b) => (a.totalMinutes ?? Infinity) - (b.totalMinutes ?? Infinity) || a.rideStops - b.rideStops)
    .slice(0, 10);

  return {
    dest,
    plans: sorted,
    message: sorted.length ? "" : "附近沒有直達車",
    updatedAt: new Date().toISOString(),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") {
        return jsonResponse({ ok: true, service: "tbus-proxy" });
      }
      if (url.pathname === "/api/nearby") {
        const lat = parseFloat(url.searchParams.get("lat"));
        const lon = parseFloat(url.searchParams.get("lon"));
        const radius = Math.min(
          Math.max(parseInt(url.searchParams.get("radius") || "500", 10), 100),
          1000
        );
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return jsonResponse({ error: "需要 lat 與 lon 參數" }, 400);
        }
        return jsonResponse(await nearby(env, lat, lon, radius));
      }
      if (url.pathname === "/api/eta") {
        const route = url.searchParams.get("route");
        if (!route) return jsonResponse({ error: "需要 route 參數" }, 400);
        const etas = await tdxGet(
          env,
          `/Bus/EstimatedTimeOfArrival/City/${CITY}/${encodeURIComponent(route)}?$format=JSON`
        );
        return jsonResponse({ etas, updatedAt: new Date().toISOString() });
      }
      if (url.pathname === "/api/route-stops") {
        const route = url.searchParams.get("route");
        if (!route) return jsonResponse({ error: "需要 route 參數" }, 400);
        const map = await getRouteStopsBatch(env, [route]);
        return jsonResponse({ stops: map.get(route) || [], updatedAt: new Date().toISOString() }, 200, 3600);
      }
      if (url.pathname === "/api/search-station") {
        const q = url.searchParams.get("q");
        if (!q) return jsonResponse({ error: "需要 q 參數" }, 400);
        const filter = `contains(StationName/Zh_tw,'${q.replace(/'/g, "")}')`;
        const stations = await tdxGet(
          env,
          `/Bus/Station/City/${CITY}?$filter=${encodeURIComponent(filter)}&$top=30&$format=JSON`
        );
        return jsonResponse({ stations, updatedAt: new Date().toISOString() }, 200, 300);
      }
      if (url.pathname === "/api/plan") {
        const lat = parseFloat(url.searchParams.get("lat"));
        const lon = parseFloat(url.searchParams.get("lon"));
        const dest = (url.searchParams.get("dest") || "").trim();
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || !dest) {
          return jsonResponse({ error: "需要 lat、lon 與 dest 參數" }, 400);
        }
        try {
          return jsonResponse(await planTrip(env, lat, lon, dest));
        } catch (err) {
          const msg = String(err && err.message ? err.message : err);
          if (msg.includes("429")) {
            return jsonResponse({ error: "資料忙碌，稍後再試", detail: msg }, 503);
          }
          return jsonResponse({ error: "起訖規劃查詢失敗", detail: msg }, 502);
        }
      }
      return jsonResponse({ error: "找不到這個路徑" }, 404);
    } catch (err) {
      return jsonResponse({ error: String(err && err.message ? err.message : err) }, 502);
    }
  },
};
