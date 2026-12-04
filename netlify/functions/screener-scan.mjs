// Netlify Function: /api/screener-scan
// Real S&P 500 + NASDAQ 100 Universe (~520-600 constituents) Screener
// Modes:
//   ?mode=universe -> returns deduplicated S&P 500 + NASDAQ 100 constituent list
//   ?mode=fast     -> scans full universe using TradingView Scanner (real price, volume, cap, SMA20/50/200)
//                     + Finnhub quarterly YoY revenue growth verification on technical passers (if FINNHUB_API_KEY set)
//   ?mode=batch&offset=0&limit=35 -> Yahoo Finance 1Y Daily / Stooq 1Y Daily fallback chunk scanner
//   ?mode=fundamentals&tickers=AAPL,MSFT,... -> Finnhub /stock/metric revenueGrowthQuarterlyYoy lookup

const UNIVERSE_CACHE_MS = 12 * 60 * 60 * 1000; // 12 hours
const SCAN_CACHE_MS = 120 * 1000; // 2 minutes

let universeCache = { timestamp: 0, list: null, sources: [] };
let fastScanCache = { timestamp: 0, payload: null };

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*'
};

const SECTOR_ZH_MAP = {
  'Information Technology': '資訊科技',
  'Technology': '資訊科技',
  'Electronic Technology': '電子科技',
  'Technology Services': '科技服務',
  'Health Care': '醫療保健',
  'Health Technology': '醫療科技',
  'Health Services': '醫療服務',
  'Financials': '金融',
  'Finance': '金融',
  'Consumer Discretionary': '非必需消費',
  'Consumer Cyclicals': '週期性消費',
  'Retail Trade': '零售貿易',
  'Consumer Services': '消費服務',
  'Consumer Durables': '耐用消費品',
  'Consumer Staples': '必需消費',
  'Consumer Non-Durables': '日常消費品',
  'Communication Services': '通訊服務',
  'Communications': '通訊服務',
  'Industrials': '工業',
  'Producer Manufacturing': '製造業',
  'Industrial Services': '工業服務',
  'Transportation': '交通運輸',
  'Commercial Services': '商業服務',
  'Energy': '能源',
  'Energy Minerals': '能源礦產',
  'Materials': '原材料',
  'Process Industries': '基礎材料',
  'Non-Energy Minerals': '非能源礦產',
  'Real Estate': '房地產',
  'Utilities': '公用事業'
};

function toZhSector(sec) {
  if (!sec) return '美股';
  return SECTOR_ZH_MAP[sec] || sec;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

async function getUniverse() {
  if (universeCache.list && Date.now() - universeCache.timestamp < UNIVERSE_CACHE_MS) {
    return { list: universeCache.list, sources: universeCache.sources };
  }

  const map = new Map();
  const sources = [];

  // 1. Official S&P 500 Constituents CSV (datasets/s-and-p-500-companies)
  try {
    const res = await fetchWithTimeout(
      'https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv',
      { headers: BROWSER_HEADERS },
      5500
    );
    const csv = await res.text();
    const lines = csv.trim().split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const rawSym = cols[0];
      const name = cols[1];
      const sector = cols[2] || '';
      if (rawSym && /^[A-Z.\-]+$/i.test(rawSym)) {
        const ticker = rawSym.toUpperCase();
        map.set(ticker, {
          ticker,
          name: name || ticker,
          sector: toZhSector(sector),
          inSp500: true,
          inNdx: false
        });
      }
    }
    sources.push('S&P 500 Constituents CSV');
  } catch (e) { /* continue */ }

  // 2. Official NASDAQ 100 Constituents API
  try {
    const res = await fetchWithTimeout(
      'https://api.nasdaq.com/api/quote/list-type/nasdaq100',
      {
        headers: {
          ...BROWSER_HEADERS,
          'Referer': 'https://www.nasdaq.com/',
          'Origin': 'https://www.nasdaq.com'
        }
      },
      5500
    );
    const json = await res.json();
    const rows = json?.data?.data?.rows || [];
    for (const r of rows) {
      const ticker = (r.symbol || '').trim().toUpperCase();
      if (!ticker) continue;
      if (map.has(ticker)) {
        map.get(ticker).inNdx = true;
      } else {
        map.set(ticker, {
          ticker,
          name: r.companyName || ticker,
          sector: '科技 / 納斯達克 100',
          inSp500: false,
          inNdx: true
        });
      }
    }
    if (rows.length > 0) sources.push('Nasdaq-100 API');
  } catch (e) { /* continue */ }

  const list = Array.from(map.values()).map((item) => ({
    ...item,
    indexBadge: item.inSp500 && item.inNdx ? 'S&P 500 · NDX' : (item.inNdx ? 'NASDAQ 100' : 'S&P 500')
  }));

  if (list.length > 0) {
    universeCache = { timestamp: Date.now(), list, sources };
  }
  return { list, sources };
}

function calcSMA(values, period) {
  if (!values || values.length < period) return null;
  const slice = values.slice(-period);
  return Number((slice.reduce((a, b) => a + b, 0) / period).toFixed(2));
}

// Fast Scan via TradingView Scanner (1 single POST request for US stocks + SMAs)
async function scanViaTradingView(universeList) {
  const universeMap = new Map();
  universeList.forEach((u) => {
    universeMap.set(u.ticker, u);
    universeMap.set(u.ticker.replace('.', '-'), u);
  });

  const baseCols = ['name', 'description', 'sector', 'close', 'change', 'volume', 'market_cap_basic', 'SMA20', 'SMA50', 'SMA200'];
  const extendedCols = [...baseCols, 'total_revenue_yoy_growth_ttm'];

  const runTvPost = async (columns) => {
    const body = {
      filter: [
        { left: 'type', operation: 'in_range', right: ['stock', 'dr'] },
        { left: 'exchange', operation: 'in_range', right: ['NYSE', 'NASDAQ', 'AMEX'] },
        { left: 'market_cap_basic', operation: 'greater', right: 100000000 }
      ],
      options: { lang: 'en' },
      markets: ['america'],
      symbols: { query: { types: [] }, tickers: [] },
      columns,
      sort: { sortBy: 'market_cap_basic', sortOrder: 'desc' },
      range: [0, 1400]
    };

    const res = await fetchWithTimeout('https://scanner.tradingview.com/america/scan', {
      method: 'POST',
      headers: {
        ...BROWSER_HEADERS,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }, 6500);
    return await res.json();
  };

  let data;
  let hasRevCol = true;
  try {
    data = await runTvPost(extendedCols);
  } catch (e) {
    hasRevCol = false;
    data = await runTvPost(baseCols);
  }

  const rows = data?.data || [];
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('TradingView returned 0 rows');
  }

  const matched = [];
  const seen = new Set();

  for (const row of rows) {
    const d = row.d || [];
    const ticker = (d[0] || '').toUpperCase();
    const u = universeMap.get(ticker) || universeMap.get(ticker.replace('.', '-'));
    if (!u || seen.has(u.ticker)) continue;
    seen.add(u.ticker);

    const price = typeof d[3] === 'number' ? Number(d[3].toFixed(2)) : null;
    const changePct = typeof d[4] === 'number' ? Number(d[4].toFixed(2)) : 0;
    const volume = typeof d[5] === 'number' ? Math.round(d[5]) : 0;
    const marketCap = typeof d[6] === 'number' ? d[6] : 0;
    const ma20 = typeof d[7] === 'number' ? Number(d[7].toFixed(2)) : null;
    const ma50 = typeof d[8] === 'number' ? Number(d[8].toFixed(2)) : null;
    const ma200 = typeof d[9] === 'number' ? Number(d[9].toFixed(2)) : null;
    const revYoY = hasRevCol && typeof d[10] === 'number' ? Number(d[10].toFixed(2)) : null;

    if (price === null || ma20 === null || ma50 === null || ma200 === null) continue;

    matched.push({
      ticker: u.ticker,
      name: d[1] || u.name,
      indexBadge: u.indexBadge,
      sector: u.sector || toZhSector(d[2]),
      price,
      changePct,
      marketCapM: Number((marketCap / 1e6).toFixed(0)),
      volume,
      volumeK: Math.round(volume / 1000),
      ma20,
      ma50,
      ma200,
      revGrowthYoY: revYoY
    });
  }

  return matched;
}

// Finnhub Fundamentals Verification (/stock/metric) for quarterly YoY revenue growth
async function fetchFinnhubMetric(ticker, apiKey) {
  const url = `https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(ticker)}&metric=all&token=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(url, {}, 3800);
  const data = await res.json();
  const m = data?.metric || {};
  const qRev = typeof m.revenueGrowthQuarterlyYoy === 'number'
    ? m.revenueGrowthQuarterlyYoy
    : (typeof m.revenueGrowthTTMYoy === 'number' ? m.revenueGrowthTTMYoy : null);
  const mcap = typeof m.marketCapitalization === 'number' ? m.marketCapitalization : null;
  return {
    revGrowthYoY: qRev !== null ? Number(qRev.toFixed(2)) : null,
    marketCapM: mcap !== null ? Math.round(mcap) : null
  };
}

// Yahoo / Stooq 1Y Daily Batch Scanner (Fallback when TradingView is unavailable)
async function fetchBatchStock(item, yahooAllowed) {
  const ySym = item.ticker.replace('.', '-');
  if (yahooAllowed) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?range=1y&interval=1d`;
      const res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS }, 3500);
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      if (result) {
        const meta = result.meta || {};
        const closes = (result.indicators?.quote?.[0]?.close || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
        const vols = (result.indicators?.quote?.[0]?.volume || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
        const price = typeof meta.regularMarketPrice === 'number' ? meta.regularMarketPrice : closes[closes.length - 1];
        const prev = closes.length >= 2 ? closes[closes.length - 2] : price;
        const vol = typeof meta.regularMarketVolume === 'number' ? meta.regularMarketVolume : (vols[vols.length - 1] || 0);
        const ma20 = calcSMA(closes, 20);
        const ma50 = calcSMA(closes, 50);
        const ma200 = calcSMA(closes, 200);
        if (price && ma20 && ma50 && ma200) {
          return {
            ticker: item.ticker,
            name: item.name,
            indexBadge: item.indexBadge,
            sector: item.sector,
            price: Number(price.toFixed(2)),
            changePct: prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : 0,
            marketCapM: null,
            volume: Math.round(vol),
            volumeK: Math.round(vol / 1000),
            ma20,
            ma50,
            ma200,
            revGrowthYoY: null
          };
        }
      }
    } catch (e) { /* fallback to Stooq */ }
  }

  try {
    const stooqSym = `${ySym.toLowerCase()}.us`;
    const res = await fetchWithTimeout(`https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`, { headers: BROWSER_HEADERS }, 3800);
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 210) return null;
    const closes = [];
    const vols = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      const c = Number(cols[4]);
      const v = Number(cols[5]);
      if (Number.isFinite(c) && c > 0) {
        closes.push(c);
        vols.push(Number.isFinite(v) ? v : 0);
      }
    }
    if (closes.length < 200) return null;
    const price = closes[closes.length - 1];
    const prev = closes[closes.length - 2];
    const vol = vols[vols.length - 1] || 0;
    return {
      ticker: item.ticker,
      name: item.name,
      indexBadge: item.indexBadge,
      sector: item.sector,
      price: Number(price.toFixed(2)),
      changePct: prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : 0,
      marketCapM: null,
      volume: Math.round(vol),
      volumeK: Math.round(vol / 1000),
      ma20: calcSMA(closes, 20),
      ma50: calcSMA(closes, 50),
      ma200: calcSMA(closes, 200),
      revGrowthYoY: null
    };
  } catch (e) {
    return null;
  }
}

export default async (req) => {
  const urlObj = new URL(req.url);
  const mode = urlObj.searchParams.get('mode') || 'fast';
  const force = urlObj.searchParams.get('force') === '1';
  const finnhubKey = process.env.FINNHUB_API_KEY || '';

  const { list: universeList, sources: universeSources } = await getUniverse();
  if (!universeList || universeList.length === 0) {
    return new Response(JSON.stringify({
      error: '無法取得 S&P 500 + NASDAQ 100 成分股清單',
      stocks: [],
      universeCount: 0
    }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }

  if (mode === 'universe') {
    return new Response(JSON.stringify({
      universeCount: universeList.length,
      universeSources,
      constituents: universeList
    }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }

  if (mode === 'fundamentals') {
    if (!finnhubKey) {
      return new Response(JSON.stringify({ error: '尚未設定 FINNHUB_API_KEY', metrics: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }
    const tickersParam = (urlObj.searchParams.get('tickers') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30);
    const results = await Promise.allSettled(tickersParam.map((t) => fetchFinnhubMetric(t, finnhubKey)));
    const metrics = {};
    tickersParam.forEach((t, idx) => {
      if (results[idx].status === 'fulfilled') metrics[t] = results[idx].value;
    });
    return new Response(JSON.stringify({ metrics }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  if (mode === 'batch') {
    const offset = Math.max(0, Number(urlObj.searchParams.get('offset') || 0));
    const limit = Math.min(40, Math.max(5, Number(urlObj.searchParams.get('limit') || 30)));
    const slice = universeList.slice(offset, offset + limit);

    // Quick Yahoo probe
    let yahooAllowed = false;
    try {
      await fetchWithTimeout('https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d', { headers: BROWSER_HEADERS }, 2500);
      yahooAllowed = true;
    } catch (e) {
      yahooAllowed = false;
    }

    const res = await Promise.allSettled(slice.map((item) => fetchBatchStock(item, yahooAllowed)));
    const stocks = res.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);

    return new Response(JSON.stringify({
      mode: 'batch',
      universeCount: universeList.length,
      offset,
      nextOffset: offset + slice.length,
      hasMore: offset + slice.length < universeList.length,
      dataSource: yahooAllowed ? 'Yahoo Finance 1Y Daily' : 'Stooq 1Y Daily',
      stocks
    }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }

  // Default: mode === 'fast'
  if (!force && fastScanCache.payload && Date.now() - fastScanCache.timestamp < SCAN_CACHE_MS) {
    return new Response(JSON.stringify({ ...fastScanCache.payload, cached: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=120, s-maxage=120'
      }
    });
  }

  try {
    const stocks = await scanViaTradingView(universeList);

    // Compute real market breadth across scanned S&P 500 + NASDAQ 100 universe
    const advancers = stocks.filter((s) => s.changePct > 0).length;
    const decliners = stocks.filter((s) => s.changePct < 0).length;

    // If FINNHUB_API_KEY is available and revGrowthYoY is missing, verify top technical-passing candidates (max 25 to respect 60/min)
    let finnhubVerifiedCount = 0;
    if (finnhubKey) {
      const techCandidates = stocks.filter((s) =>
        s.marketCapM > 300 && s.price > 7 && s.volumeK > 200 &&
        s.price > s.ma20 && s.price > s.ma200 && s.ma20 > s.ma50 && s.revGrowthYoY === null
      ).slice(0, 25);

      if (techCandidates.length > 0) {
        const metricsRes = await Promise.allSettled(techCandidates.map((c) => fetchFinnhubMetric(c.ticker, finnhubKey)));
        techCandidates.forEach((c, idx) => {
          if (metricsRes[idx].status === 'fulfilled') {
            c.revGrowthYoY = metricsRes[idx].value.revGrowthYoY;
            if (metricsRes[idx].value.marketCapM) c.marketCapM = metricsRes[idx].value.marketCapM;
            if (c.revGrowthYoY !== null) finnhubVerifiedCount++;
          }
        });
      }
    }

    const payload = {
      updatedAt: new Date().toISOString(),
      mode: 'fast',
      universeName: 'S&P 500 + NASDAQ 100 成分股',
      universeCount: universeList.length,
      scannedCount: stocks.length,
      universeSources,
      dataSource: `TradingView US Daily Scanner (實時收盤/盤中 + SMA20/50/200)${finnhubVerifiedCount > 0 ? ' + Finnhub 營收覆核' : ''}`,
      hasFinnhubKey: Boolean(finnhubKey),
      breadth: { advancers, decliners, total: stocks.length },
      stocks
    };

    fastScanCache = { timestamp: Date.now(), payload };

    return new Response(JSON.stringify({ ...payload, cached: false }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=120, s-maxage=120'
      }
    });
  } catch (e) {
    // Tell frontend to automatically run progressive batch mode (Yahoo/Stooq 1Y daily)
    return new Response(JSON.stringify({
      mode: 'fast_failed',
      needsBatchFallback: true,
      error: e.message,
      universeName: 'S&P 500 + NASDAQ 100 成分股',
      universeCount: universeList.length,
      universeSources,
      hasFinnhubKey: Boolean(finnhubKey),
      stocks: []
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
};
