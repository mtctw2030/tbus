# Tbus 台中公車查詢（網頁版）

> `Tbus 公車查詢 V 1.0.0` ・ made by **梅問題**

<img src="tbus_brand.png" alt="Tbus 公車查詢品牌圖示" width="260">

公開網址：https://mtctw2030.github.io/tbus/  
Flutter 原生 App 版：https://github.com/mtctw2030/fbus

## 功能

- **開機品牌啟動畫面（3.5 秒）**：開頁先呈現 3D 圓盤公車與品牌視覺（`tbus_brand.png`），背景同步定位與抓站牌，輕觸任意處可略過。
- **Google Maps 地圖＋浮動資訊卡**：開頁自動定位顯示半徑 500 公尺內最近 8 個站位，藍／紅圓形編號標記與起點綠點，點路線看去程／返程站序並紅字標出「你在這站」。
- **上下欄點地圖自動收合＋📌 大頭針鎖定**：未鎖定時點地圖空白處自動收合上方控制區與下方站牌清單，讓地圖展開至滿版，邊緣附浮動膠囊隨時展開；點右上角「📌 未鎖定 / 已鎖定」可自由固定。
- **三種查詢情境（單欄／雙欄皆可用）**：
  1. 直接查目前位置附近站牌與快進站公車（依到站時間排序，上欄輸入純數字如 `700` 只篩附近路線）。
  2. 只填下欄「要去哪裡？」找直達公車，方案卡片附關閉按鈕，**點選卡片會將地圖移至該上車站**並高亮浮動資訊卡。
  3. 先用上欄搜尋全市站名切換起點（顯示「目前起點：XXX」與一鍵「回到我的位置」），若下欄已有目的地會**自動以新起點重算方案**。

## 架構

```text
手機網頁（index.html）
    ↓ 只呼叫代理，不放 TDX 金鑰
Cloudflare Worker 代理（bus.mtc98.dpdns.org，程式在 worker.js）
    ↓ TDX 金鑰放在 Worker Secrets
交通部 TDX API（公共運輸-公車 v2）
```

- **地圖**：Google Maps JS API（`tbus-web` 專用金鑰，網站限制 `mtctw2030.github.io/tbus/*`）。
- **代理（`worker.js`）**：
  - `/api/plan` 改用 TDX `$filter` 批次一次合併查詢多條路線站序，並加上 **L1 記憶體 + L2 Cloudflare Edge 24 小時雙層快取**，徹底解決 TDX 429 限流。
  - 修正 Worker UTC 時區為台灣時間（UTC+8）、遇 401 自動換新 Token、非 200 錯誤回應設 `no-store` 不快取。

## 檔案

| 檔案 | 說明 |
|---|---|
| `index.html` | 網頁版主程式（繁體中文註解） |
| `worker.js` | Cloudflare Worker 代理程式（最新版） |
| `icon.png` | 3D 圓盤公車圖示（favicon / apple-touch-icon） |
| `tbus_brand.png` | 開機品牌啟動圖（`Tbus 公車查詢 V 1.0.0` / `made by 梅問題`） |
| `README.md` | 本說明 |

## 本機測試

```bash
python3 -m http.server 8000
```

再開 http://localhost:8000

資料來源：交通部 TDX 運輸資料流通服務平臺
