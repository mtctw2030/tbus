// 台中公車查詢代理（Cloudflare Workers）
// 手機網頁 -> 這個代理 -> TDX。Client Secret 只放在 Workers 的安全設定（Secrets），不進網頁、不進 GitHub。
// 需要設定的 Secrets：TDX_CLIENT_ID、TDX_CLIENT_SECRET

const TDX_TOKEN_URL =
  "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token";
const TDX_BASE = "https://tdx.transportdata.tw/api/basic/v2";
const CITY = "Taichung";

// Token 快取在記憶體，效期一天，提前 5 分鐘換新，省呼叫次數
let cachedToken = null;
let tokenExpiresAt = 0;

async function getToken(env) {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - 5 * 60 * 1000) return cachedToken;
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

async function tdxGet(env, path) {
  const token = await getToken(env);
  const res = await fetch(TDX_BASE + path, {
    headers: { authorization: "Bearer " + token, accept: "application/json" },
  });
  if (!res.ok) throw new Error("TDX 查詢失敗：" + res.status + " " + path);
  return res.json();
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=25",
    },
  });
}

// 附近站牌：用 TDX 的 spatialFilter 找半徑內的站位，再查這些站牌的預估到站
async function nearby(env, lat, lon, radius) {
  const stations = await tdxGet(
    env,
    `/Bus/Station/City/${CITY}?$spatialFilter=nearby(${lat},${lon},${radius})&$format=JSON`
  );
  // 同一個站牌會停多條路線，先去重；再分批查全部站牌的到站資料
  // （只查前 40 個的話，附近站牌大多會沒資料）
  const stopUids = [...new Set(
    stations.flatMap((st) => (st.Stops || []).map((s) => s.StopUID))
  )];
  let etas = [];
  for (let i = 0; i < stopUids.length; i += 40) {
    // OData 篩選：StopUID eq 'x' or StopUID eq 'y' ...（每批 40 個，避免網址太長）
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

// ===== 起訖規劃 /api/plan =====
// 路線站序幾乎不變，快取 1 天；注意這是 Worker 記憶體快取，冷啟動（重新部署或閒置回收）會清空，屬正常。
const routeStopsCache = new Map(); // routeName -> { at: 毫秒時間, stops: StopOfRoute 回應 }
const ROUTE_STOPS_TTL_MS = 24 * 60 * 60 * 1000;

// TDX 限流（429）時等 3 秒自動重試一次；只給 /api/plan 用，不改現有端點行為
async function tdxGetRetry(env, path) {
  try {
    return await tdxGet(env, path);
  } catch (err) {
    if (!String(err && err.message).includes("429")) throw err;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return tdxGet(env, path);
  }
}

// 兩點距離（公尺），與網頁版算法一致
function distanceM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// 步行分鐘：每分鐘 80 公尺，至少 1 分鐘（與網頁版一致）
function walkMinutesOf(distM) {
  return Math.max(1, Math.ceil(distM / 80));
}

// 到站標籤與等車分鐘；標籤文字與網頁版 etaText 一致
function etaInfo(eta) {
  if (!eta) return { label: "暫無資料", waitMinutes: null };
  switch (eta.StopStatus) {
    case 1: {
      // 尚未發車：有下一班發車時間就顯示，並算出等車分鐘供排序
      if (eta.NextBusTime) {
        const t = new Date(eta.NextBusTime);
        const hh = String(t.getHours()).padStart(2, "0");
        const mm = String(t.getMinutes()).padStart(2, "0");
        const wait = Math.max(0, Math.round((t.getTime() - Date.now()) / 60000));
        return { label: `尚未發車・${hh}:${mm} 發車`, waitMinutes: wait };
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

// 查路線站序（帶 1 天記憶體快取）
async function routeStops(env, routeName) {
  const hit = routeStopsCache.get(routeName);
  if (hit && Date.now() - hit.at < ROUTE_STOPS_TTL_MS) return hit.stops;
  const stops = await tdxGetRetry(
    env,
    `/Bus/StopOfRoute/City/${CITY}/${encodeURIComponent(routeName)}?$format=JSON`
  );
  routeStopsCache.set(routeName, { at: Date.now(), stops });
  return stops;
}

// 起訖規劃：起點座標 + 目的地站名關鍵字 -> 直達方案（第一版只做直達，不做轉乘）
async function planTrip(env, lat, lon, dest) {
  // 1) 起點附近站位（500 公尺）與目的地站位（站名關鍵字）
  const originStations = await tdxGetRetry(
    env,
    `/Bus/Station/City/${CITY}?$spatialFilter=nearby(${lat},${lon},500)&$format=JSON`
  );
  const destFilter = `contains(StationName/Zh_tw,'${dest.replace(/'/g, "")}')`;
  const destStations = await tdxGetRetry(
    env,
    `/Bus/Station/City/${CITY}?$filter=${encodeURIComponent(destFilter)}&$top=30&$format=JSON`
  );
  if (!destStations.length) {
    return { dest, plans: [], message: `找不到「${dest}」相關站牌，換個關鍵字試試`, updatedAt: new Date().toISOString() };
  }

  // 2) 目的地有哪些路線、下車站牌是哪些：routeName -> [{ stationName, stopUID }]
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

  // 3) 共同路線候選上車點：起點附近站位中，路線有到目的地者
  const candidates = [];
  const seenCandidate = new Set();
  for (const st of originStations) {
    const name = st.StationName && st.StationName.Zh_tw;
    const pos = st.StationPosition || {};
    if (!name || pos.PositionLat == null) continue;
    const dist = Math.round(distanceM({ lat, lon }, { lat: pos.PositionLat, lon: pos.PositionLon }));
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

  // 4) 只查候選上車站牌的即時到站，分批 40 個（即時資料不長快取，靠回應的 25 秒 cache-control）
  const boardUids = [...new Set(candidates.map((c) => c.boardStopUID))];
  let etas = [];
  for (let i = 0; i < boardUids.length; i += 40) {
    const filter = boardUids
      .slice(i, i + 40)
      .map((u) => `StopUID eq '${u}'`)
      .join(" or ");
    const batch = await tdxGetRetry(
      env,
      `/Bus/EstimatedTimeOfArrival/City/${CITY}?$filter=${encodeURIComponent(filter)}&$format=JSON`
    );
    etas = etas.concat(batch);
  }
  // ETA 索引：StopUID|路線|方向 -> 最快一筆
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

  // 候選依方向展開（有 ETA 的方向各一筆；完全沒 ETA 就保留一筆方向未知，靠站序判斷）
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
    // 總時間 = 步行 + 等車；等車未知排最後
    c.totalMinutes = c.walkMinutes + (info.waitMinutes == null ? 9999 : info.waitMinutes);
  }
  expanded.sort((a, b) => a.totalMinutes - b.totalMinutes || a.boardDistanceM - b.boardDistanceM);

  // 5) 只對前 4 條不同路線查站序（減少 TDX 呼叫、避免 429 限流），驗證方向：上車站序必須在下車站序之前
  const routesToCheck = [...new Set(expanded.map((c) => c.route))].slice(0, 4);
  const plans = [];
  for (let i = 0; i < routesToCheck.length; i++) {
    const routeName = routesToCheck[i];
    // 逐條間隔 400ms 循序查站序，避免連續打 TDX 被限流（429）
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 400));
    const groups = await routeStops(env, routeName);
    const destStops = destByRoute.get(routeName) || [];
    for (const c of expanded.filter((x) => x.route === routeName)) {
      let best = null;
      for (const g of groups || []) {
        if (c.direction != null && g.Direction !== c.direction) continue;
        const seq = g.Stops || [];
        // 上車站位置：先比 StopUID，找不到再比站名
        let boardIdx = seq.findIndex((s) => s.StopUID === c.boardStopUID);
        if (boardIdx < 0) boardIdx = seq.findIndex((s) => s.StopName && s.StopName.Zh_tw === c.boardName);
        if (boardIdx < 0) continue;
        for (const d of destStops) {
          let alightIdx = seq.findIndex((s) => s.StopUID === d.stopUID);
          if (alightIdx < 0) alightIdx = seq.findIndex((s) => s.StopName && s.StopName.Zh_tw === d.stationName);
          if (alightIdx <= boardIdx) continue; // 方向不對或同站，跳過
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

  // 同路線同方向同上車站只留最好一筆，依總時間排序，最多回 10 個方案
  const deduped = new Map();
  for (const p of plans) {
    const key = `${p.route}|${p.direction}|${p.boardName}`;
    const prev = deduped.get(key);
    if (!prev || (p.totalMinutes ?? Infinity) < (prev.totalMinutes ?? Infinity)) deduped.set(key, p);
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
        // 路線站序：查一條路線去程/返程依序停靠哪些站
        const route = url.searchParams.get("route");
        if (!route) return jsonResponse({ error: "需要 route 參數" }, 400);
        const stops = await tdxGet(
          env,
          `/Bus/StopOfRoute/City/${CITY}/${encodeURIComponent(route)}?$format=JSON`
        );
        return jsonResponse({ stops, updatedAt: new Date().toISOString() });
      }
      if (url.pathname === "/api/search-station") {
        // 全市站名搜尋：關鍵字比對站位名稱，回傳站名與座標
        const q = url.searchParams.get("q");
        if (!q) return jsonResponse({ error: "需要 q 參數" }, 400);
        const filter = `contains(StationName/Zh_tw,'${q.replace(/'/g, "")}')`;
        const stations = await tdxGet(
          env,
          `/Bus/Station/City/${CITY}?$filter=${encodeURIComponent(filter)}&$top=30&$format=JSON`
        );
        return jsonResponse({ stations, updatedAt: new Date().toISOString() });
      }
      if (url.pathname === "/api/plan") {
        // 起訖規劃：/api/plan?lat=&lon=&dest=中友百貨，回直達方案陣列
        const lat = parseFloat(url.searchParams.get("lat"));
        const lon = parseFloat(url.searchParams.get("lon"));
        const dest = (url.searchParams.get("dest") || "").trim();
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || !dest) {
          return jsonResponse({ error: "需要 lat、lon 與 dest 參數" }, 400);
        }
        try {
          return jsonResponse(await planTrip(env, lat, lon, dest));
        } catch (err) {
          // 429 重試後仍失敗：回清楚訊息讓 App 顯示「資料忙碌，稍後再試」，不要整頁失敗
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
