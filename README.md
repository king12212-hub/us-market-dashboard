# 每日美股收市與宏觀配置儀表板 (Serverless 即時版)

此專案採用 **純前端靜態頁面 + 零依賴 Netlify Functions v2 後端代理** 架構，無需安裝任何 `npm` 套件即可部署上線，並可公開分享網址給任何人查看。

## 檔案架構
- `index.html`：機構級明亮主題儀表板單頁應用程式（自動呼叫 `/api/market-data`）。
- `netlify.toml`：Netlify 設定檔，將 `/api/*` 轉發至 `netlify/functions/:splat`。
- `netlify/functions/market-data.mjs`：Serverless 後端 API（內建 60 秒快取），負責：
  - 即時抓取 **五大美股指數**（`^GSPC`, `^IXIC`, `^DJI`, `^MID`, `^RUT`）及近 10 日走勢。
  - 即時抓取 **VIX 恐慌指數 (`^VIX`)** 與 **10 年期美債殖利率 (`^TNX`)**。
  - 即時抓取 **標普 11 大板塊 ETF**（`XLE`, `XLI`, `XLF`, `XLB`, `XLU`, `XLV`, `XLP`, `XLRE`, `XLY`, `XLC`, `XLK`）。
  - 即時計算選股器個股的 **最新股價、成交量與真實日線 `MA20 / MA50 / MA200`**。
  - （選配）透過環境變數接入 **Finnhub 即時財經新聞** 及 **FRED 官方美國宏觀數據**。

---

## 如何部署上網（免費公開分享）

> [!IMPORTANT]
> 由於本版本包含 `netlify/functions/` 後端程式，請使用 **GitHub 連結 Netlify** 或 **Netlify CLI** 部署（純拖曳靜態檔的 Netlify Drop 不會執行 Functions）。

### 方法 A：透過 GitHub + Netlify（最推薦）
1. 將整個 `us-market-dashboard` 資料夾上傳到您的 GitHub 儲存庫。
2. 登入 [app.netlify.com](https://app.netlify.com/) → **Add new site** → **Import an existing project** → 選擇該 GitHub 儲存庫。
3. **Build command** 留空，**Publish directory** 填 `.`，按 **Deploy site** 即可上線（五大指數、VIX、10Y 債息、11 大板塊及選股器真實 MA20/50/200 會即時啟用）。

### 方法 B：透過 Netlify CLI（適合本機終端機一鍵發佈）
```bash
cd /Users/chuitszking/.gemini/antigravity/scratch/us-market-dashboard
npx netlify-cli login
npx netlify-cli deploy --prod
```

---

## 選配：開啟即時新聞與官方宏觀數據 (完全免費)

部署完成後，在 Netlify 後台的 **Site configuration → Environment variables** 新增以下免費 API Key，再按 **Trigger deploy** 即可：

1. **`FINNHUB_API_KEY`**（即時財經新聞）
   - 免費申請：[finnhub.io](https://finnhub.io/)
2. **`FRED_API_KEY`**（聯準會基準利率、核心 PCE、GDP、失業率）
   - 免費申請：[fred.stlouisfed.org](https://fred.stlouisfed.org/docs/api/api_key.html)

*(若暫時未設定上述兩個 Key，新聞與宏觀卡片會安全顯示內建快照，其餘五大指數、板塊與選股器均線仍會即時從後端抓取更新。)*
