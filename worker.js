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
      return jsonResponse({ error: "找不到這個路徑" }, 404);
    } catch (err) {
      return jsonResponse({ error: String(err && err.message ? err.message : err) }, 502);
    }
  },
};
