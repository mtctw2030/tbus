# 台中公車查詢（tbus）

<img src="preview.jpg" alt="台中公車查詢畫面示意圖" width="360">

（畫面示意圖）

像 YouBike 站點查詢（fmap2）那樣的公車小工具：打開就看到目前位置附近的公車站牌、地圖標記、停靠路線與即時到站分鐘。台中版先行，網頁版優先，Flutter 版之後共用同一個代理。

公開網址（預定）：https://mtctw2030.github.io/tbus/

## 功能

- 開頁自動定位，顯示半徑 500 公尺內最近 8 個站位，依距離排序
- 地圖標記站牌位置與「你在這裡」，點標記或清單互相連動
- 資訊視窗疊在地圖下方中央，可收合，不離開地圖場景
- 每條路線顯示即時狀態：即將進站／約 N 分鐘／尚未發車／交管不停靠／末班車已過／今日未營運／暫無資料
- 搜尋站名或路線、重新整理、最後更新時間
- 定位失敗時改用中國醫藥大學座標並標示

## 架構

```
手機網頁（index.html）
    ↓ 只呼叫代理，不放金鑰
Cloudflare Worker 代理（bus.mtc98.dpdns.org）
    ↓ 金鑰放在 Worker 安全設定（Secrets）
交通部 TDX API（公共運輸-公車 v2）
```

- 網頁：單一 `index.html`，地圖用 Leaflet + OpenStreetMap，不需要金鑰
- 代理：Cloudflare Workers 免費方案，程式在 `worker.js`，負責換 TDX 通行證、查附近站牌與到站資料、快取 25 秒省額度
- TDX 額度：每月 3 點，公車服務 1 點換 1,500 次呼叫，個人使用足夠，不需付費升級

## 檔案

| 檔案 | 說明 |
|---|---|
| `index.html` | 網頁版主程式（中文註解） |
| `worker.js` | Cloudflare 代理程式（中文註解），部署在 Cloudflare，不放 GitHub 也可以 |
| `README.md` | 本說明 |

## 本機測試

直接用瀏覽器開 `index.html` 即可（定位需要 https 或 localhost，檔案直接開可能無法定位，會改用預設位置）。或在資料夾執行：

```
python3 -m http.server 8000
```

再開 http://localhost:8000

## 部署

1. 網頁：推上 GitHub repo `tbus`，開啟 GitHub Pages（main 分支根目錄）
2. 代理：Cloudflare Workers 建立 `tbus-proxy`，貼上 `worker.js`，在 Settings → Variables and Secrets 新增 `TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`（值從 TDX 會員中心複製）
3. 子網域：在 Worker 的 Domains 綁定 `bus.mtc98.dpdns.org`

## 安全注意

- TDX Client Secret 只放在 Cloudflare 安全設定，不進網頁、不進 GitHub、不貼聊天或截圖
- 網域 `mtc98.dpdns.org` 是 DigitalPlat 免費子網域，到期日 2027-12-27，到期前 120 天內免費續期

## 開發紀錄

- 2026-12-26：等公車時提出想法（中國醫藥大學往崇德一路）
- 2026-12-27：TDX 專用金鑰「台中公車查詢」建立；畫面原型完成（地圖＋浮動視窗）；網域重新註冊並接回 Cloudflare；代理部署完成並實測真資料；原型接上即時資料；站牌標記位置修正
- 詳細過程見進度紀錄文件

資料來源：交通部 TDX 運輸資料流通服務平臺
