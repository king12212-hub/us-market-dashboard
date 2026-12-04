# 美股市場實時監測與動能配置系統 (3-Page Shared-Data SPA)

## 架構概覽
全站採用 **單一共享數據層 (`AppStore`) + 3 個獨立頁面切換 + 3 支零依賴 Netlify Functions**：
- **Page 1（大盤與板塊）**：
  - 5 大美股真實指數即時報價（`^GSPC`, `^NDX`, `^DJI`, `^RUT`, `^VIX`）— **每 30 秒自動刷新**。
  - GICS 11 大板塊 ETF（`XLK`, `XLV`, `XLF`, `XLE`, `XLY`, `XLP`, `XLI`, `XLB`, `XLRE`, `XLU`, `XLC`）由最好到最差排序（紅綠色塊 + 橫條圖）。
  - 原生中文財經快訊（優先接入 **富途牛牛** 7×24 快訊，受限時自動切換至 **鉅亨網美股** / **華爾街見聞** 原生中文新聞）— **每 5 分鐘獨立刷新**。
- **Page 2（經濟分析）**：
  - 直接讀取共用數據層（無重複請求），自動生成：大市狀態判斷 (Risk On / Risk Off)、板塊輪動分析 (今日 + 5 日)、主要資產相對估值對比（S&P 500 P/E、10Y 債息、黃金及比特幣 vs 52 週高位，僅作客觀估值描述）、以及 3 句白話文總結。
- **Page 3（動能選股器）**：
  - 預設 Universe：**S&P 500 + NASDAQ 100 真實成分股（約 520+ 去重標的）**。
  - 數據源：TradingView US Daily Scanner（或分批 Yahoo Finance / Stooq 1Y 日線收市價、成交量與均線）+ Finnhub 季度營收增長覆核。
  - 零 Mock 數據，保留完整 7 項動能篩選邏輯。

## Netlify 部署檔案
- `index.html`：3 頁式共用數據層前端
- `netlify.toml`：`/api/*` 路由轉發設定
- `netlify/functions/market-overview.mjs`：`/api/market-overview`
- `netlify/functions/chinese-news.mjs`：`/api/chinese-news`
- `netlify/functions/screener-scan.mjs`：`/api/screener-scan`
