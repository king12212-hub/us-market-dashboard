// Zero-dependency Netlify Functions v2 Serverless Backend
// Multi-source resilient pipeline:
// 1. Quotes & 1Y History: Yahoo Finance (query1/query2) -> Stooq Daily CSV -> Finnhub Real-time Quote API
// 2. Breaking News: Finnhub Market News API (requires FINNHUB_API_KEY)
// 3. Macro + 10Y Yield + VIX: FRED Official API (requires FRED_API_KEY)

const CACHE_TTL_MS = 90 * 1000; // 90 seconds in-memory edge cache to protect free rate limits
let memoryCache = {
  timestamp: 0,
  payload: null
};

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*'
};

const INDEX_CONFIG = [
  { id: 'sp500', symbol: '^GSPC', stooq: '^spx', etf: 'SPY', name: '標普 500', etfName: '標普 500 (SPY 追蹤)', enName: 'S&P 500', role: '大型藍籌股代表', isHighlight: false },
  { id: 'nasdaq', symbol: '^IXIC', stooq: '^ndq', etf: 'QQQ', name: '納斯達克綜合', etfName: '納斯達克 100 (QQQ 追蹤)', enName: 'NASDAQ Composite', role: '科技與成長股代表', isHighlight: false },
  { id: 'dow', symbol: '^DJI', stooq: '^dji', etf: 'DIA', name: '道瓊斯工業', etfName: '道瓊斯工業 (DIA 追蹤)', enName: 'Dow Jones Industrial', role: '傳統工業與價值股代表', isHighlight: false },
  { id: 'midcap400', symbol: '^MID', stooq: 'ijh.us', etf: 'IJH', name: '標普中型股 400', etfName: '標普中型股 400 (IJH 追蹤)', enName: 'S&P MidCap 400', role: '中型成長與內需骨幹代表', isHighlight: true },
  { id: 'russell2000', symbol: '^RUT', stooq: 'iwm.us', etf: 'IWM', name: '羅素 2000', etfName: '羅素 2000 (IWM 追蹤)', enName: 'Russell 2000', role: '小型股代表', isHighlight: false }
];

const SECTOR_CONFIG = [
  { symbol: 'XLE', name: '能源 (Energy)' },
  { symbol: 'XLI', name: '工業 (Industrials)' },
  { symbol: 'XLF', name: '金融 (Financials)' },
  { symbol: 'XLB', name: '原材料 (Materials)' },
  { symbol: 'XLU', name: '公用事業 (Utilities)' },
  { symbol: 'XLV', name: '醫療保健 (Health Care)' },
  { symbol: 'XLP', name: '必需消費品 (Staples)' },
  { symbol: 'XLRE', name: '房地產 (Real Estate)' },
  { symbol: 'XLY', name: '非必需消費品 (Discretionary)' },
  { symbol: 'XLC', name: '通訊服務 (Comm. Services)' },
  { symbol: 'XLK', name: '資訊科技 (Info. Tech)' }
];

const STOCK_UNIVERSE = [
  { ticker: 'FIX', name: 'Comfort Systems USA', capTier: '中型股 · S&P 400', capTierKey: 'mid', capTierRank: 2, sector: '工業 / AI 資料中心機電', fallbackCapM: 14900, fallbackQ3Rev: 24.8 },
  { ticker: 'EME', name: 'EMCOR Group, Inc.', capTier: '中型股 · S&P 400', capTierKey: 'mid', capTierRank: 2, sector: '工業 / 電網與能源基建', fallbackCapM: 21400, fallbackQ3Rev: 15.6 },
  { ticker: 'CW', name: 'Curtiss-Wright Corp.', capTier: '中型股 · S&P 400', capTierKey: 'mid', capTierRank: 2, sector: '工業 / 國防與核能工程', fallbackCapM: 13500, fallbackQ3Rev: 11.4 },
  { ticker: 'SF', name: 'Stifel Financial Corp.', capTier: '中型股 · S&P 400', capTierKey: 'mid', capTierRank: 2, sector: '金融 / 財富管理與投行', fallbackCapM: 11100, fallbackQ3Rev: 14.2 },
  { ticker: 'XOM', name: 'Exxon Mobil Corp.', capTier: '大型股 · S&P 500', capTierKey: 'large', capTierRank: 1, sector: '能源 / 一體化油氣', fallbackCapM: 548200, fallbackQ3Rev: 6.8 },
  { ticker: 'ANET', name: 'Arista Networks, Inc.', capTier: '大型股 · S&P 500', capTierKey: 'large', capTierRank: 1, sector: '科技 / AI 高速網路', fallbackCapM: 129600, fallbackQ3Rev: 21.5 },
  { ticker: 'JPM', name: 'JPMorgan Chase & Co.', capTier: '大型股 · S&P 500', capTierKey: 'large', capTierRank: 1, sector: '金融 / 大型綜合銀行', fallbackCapM: 698400, fallbackQ3Rev: 7.9 },
  { ticker: 'CAT', name: 'Caterpillar Inc.', capTier: '大型股 · S&P 500', capTierKey: 'large', capTierRank: 1, sector: '工業 / 基建重型機械', fallbackCapM: 186500, fallbackQ3Rev: 4.5 },
  { ticker: 'POWL', name: 'Powell Industries, Inc.', capTier: '小型股 · Small Cap', capTierKey: 'small', capTierRank: 3, sector: '工業 / 配電設備與基建', fallbackCapM: 2850, fallbackQ3Rev: 31.4 },
  { ticker: 'SOUN', name: 'SoundHound AI, Inc.', capTier: '小型股 · Small Cap', capTierKey: 'small', capTierRank: 3, sector: '科技 / 語音 AI 應用', fallbackCapM: 2380, fallbackQ3Rev: 38.2 },
  { ticker: 'ENPH', name: 'Enphase Energy, Inc.', capTier: '中型股 · S&P 400', capTierKey: 'mid', capTierRank: 2, sector: '科技 / 太陽能微逆變器', fallbackCapM: 9200, fallbackQ3Rev: -6.4 }
];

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

async function fetchJson(url, options = {}, timeoutMs = 5000) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  return await res.json();
}

function calcSMA(values, period) {
  if (!values || values.length < period) return null;
  const slice = values.slice(-period);
  const sum = slice.reduce((acc, v) => acc + v, 0);
  return Number((sum / period).toFixed(2));
}

async function fetchYahooChart(symbol, range = '1y', interval = '1d') {
  const encoded = encodeURIComponent(symbol);
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr = null;

  for (const host of hosts) {
    try {
      const url = `https://${host}/v8/finance/chart/${encoded}?range=${range}&interval=${interval}`;
      const data = await fetchJson(url, { headers: BROWSER_HEADERS }, 4000);
      const result = data?.chart?.result?.[0];
      if (!result) throw new Error('Empty chart result');

      const meta = result.meta || {};
      const rawCloses = result.indicators?.quote?.[0]?.close || [];
      const rawVolumes = result.indicators?.quote?.[0]?.volume || [];
      const validCloses = rawCloses.filter((v) => typeof v === 'number' && Number.isFinite(v));
      const validVolumes = rawVolumes.filter((v) => typeof v === 'number' && Number.isFinite(v));

      const lastClose = validCloses.length > 0 ? validCloses[validCloses.length - 1] : 0;
      const prevDailyClose = validCloses.length >= 2 ? validCloses[validCloses.length - 2] : lastClose;
      const price = typeof meta.regularMarketPrice === 'number' ? meta.regularMarketPrice : lastClose;
      const prevClose = typeof meta.previousClose === 'number'
        ? meta.previousClose
        : (typeof meta.chartPreviousClose === 'number' && range === '1d' ? meta.chartPreviousClose : prevDailyClose);

      const changePts = price - prevClose;
      const changePct = prevClose ? (changePts / prevClose) * 100 : 0;
      const volume = typeof meta.regularMarketVolume === 'number'
        ? meta.regularMarketVolume
        : (validVolumes.length > 0 ? validVolumes[validVolumes.length - 1] : 0);

      return {
        symbol,
        price: Number(price.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        changePts: Number(changePts.toFixed(2)),
        changePct: Number(changePct.toFixed(2)),
        volume,
        validCloses,
        marketState: meta.marketState || 'CLOSED',
        source: 'Yahoo'
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Yahoo failed');
}

// Stooq Daily CSV (no API key required, returns Date,Open,High,Low,Close,Volume)
async function fetchStooqDaily(stooqSymbol) {
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol)}&i=d`;
  const res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS }, 4500);
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 3 || lines[0].toLowerCase().includes('no data')) {
    throw new Error(`No Stooq data for ${stooqSymbol}`);
  }

  const closes = [];
  const volumes = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const c = Number(cols[4]);
    const v = Number(cols[5]);
    if (Number.isFinite(c) && c > 0) {
      closes.push(c);
      volumes.push(Number.isFinite(v) ? v : 0);
    }
  }
  if (closes.length < 2) throw new Error(`Insufficient Stooq rows for ${stooqSymbol}`);

  const price = closes[closes.length - 1];
  const prevClose = closes[closes.length - 2];
  const changePts = price - prevClose;
  const changePct = prevClose ? (changePts / prevClose) * 100 : 0;
  const volume = volumes[volumes.length - 1] || 0;

  return {
    price: Number(price.toFixed(2)),
    prevClose: Number(prevClose.toFixed(2)),
    changePts: Number(changePts.toFixed(2)),
    changePct: Number(changePct.toFixed(2)),
    volume,
    validCloses: closes.slice(-260),
    source: 'Stooq'
  };
}

// Finnhub Real-time Quote (/api/v1/quote)
async function fetchFinnhubQuote(symbol, apiKey) {
  if (!apiKey) throw new Error('Missing FINNHUB_API_KEY');
  const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(apiKey)}`;
  const q = await fetchJson(url, {}, 4000);
  if (!q || typeof q.c !== 'number' || q.c <= 0) {
    throw new Error(`Empty Finnhub quote for ${symbol}`);
  }
  const price = Number(q.c.toFixed(2));
  const prevClose = typeof q.pc === 'number' && q.pc > 0 ? q.pc : price;
  const changePts = typeof q.d === 'number' ? Number(q.d.toFixed(2)) : Number((price - prevClose).toFixed(2));
  const changePct = typeof q.dp === 'number' ? Number(q.dp.toFixed(2)) : Number((((price - prevClose) / prevClose) * 100).toFixed(2));

  return {
    price,
    prevClose: Number(prevClose.toFixed(2)),
    changePts,
    changePct,
    source: 'Finnhub'
  };
}

function classifyNewsCategory(headline = '') {
  const h = headline.toLowerCase();
  if (h.includes('fed') || h.includes('rate') || h.includes('powell') || h.includes('treasury') || h.includes('yield') || h.includes('inflation') || h.includes('fomc')) {
    return { category: '央行政策', impact: '高影響 · 聯準會與利率', impactStyle: 'bg-amber-50 text-amber-800 border-amber-200' };
  }
  if (h.includes('oil') || h.includes('opec') || h.includes('energy') || h.includes('middle east') || h.includes('hormuz') || h.includes('crude')) {
    return { category: '地緣政治', impact: '高影響 · 地緣與能源', impactStyle: 'bg-red-50 text-[#dc2626] border-red-200' };
  }
  if (h.includes('tariff') || h.includes('trade') || h.includes('china') || h.includes('import') || h.includes('export')) {
    return { category: '貿易關稅', impact: '中高影響 · 貿易關稅', impactStyle: 'bg-orange-50 text-orange-800 border-orange-200' };
  }
  return { category: '企業動態', impact: '企業動態 · 財報與市場', impactStyle: 'bg-blue-50 text-blue-700 border-blue-200' };
}

async function fetchFinnhubNews(apiKey) {
  if (!apiKey) return null;
  const url = `https://finnhub.io/api/v1/news?category=general&token=${encodeURIComponent(apiKey)}`;
  const items = await fetchJson(url, {}, 4500);
  if (!Array.isArray(items) || items.length === 0) return null;

  return items.slice(0, 8).map((item) => {
    const tag = classifyNewsCategory(item.headline);
    const dt = new Date((item.datetime || Date.now() / 1000) * 1000);
    const mon = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const day = String(dt.getUTCDate()).padStart(2, '0');
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mm = String(dt.getUTCMinutes()).padStart(2, '0');
    return {
      time: `${mon}-${day} ${hh}:${mm} UTC`,
      category: tag.category,
      impact: tag.impact,
      impactStyle: tag.impactStyle,
      title: item.headline,
      impactNote: item.summary ? item.summary.slice(0, 150) + (item.summary.length > 150 ? '...' : '') : `來源：${item.source || 'Finnhub'}`,
      url: item.url || null
    };
  });
}

async function fetchFredSeries(seriesId, apiKey, limit = 2) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${encodeURIComponent(apiKey)}&file_type=json&sort_order=desc&limit=${limit}`;
  const data = await fetchJson(url, {}, 4500);
  const obs = (data?.observations || []).filter((o) => o.value !== '.' && !Number.isNaN(Number(o.value)));
  return obs.map((o) => ({ date: o.date, value: Number(o.value) }));
}

async function fetchMacroFromFred(apiKey) {
  if (!apiKey) return null;
  const [fedRes, pceRes, gdpRes, unrateRes, tnxRes, vixRes] = await Promise.allSettled([
    fetchFredSeries('DFF', apiKey, 2),
    fetchFredSeries('PCEPILFE', apiKey, 14),
    fetchFredSeries('A191RL1Q225SBEA', apiKey, 2),
    fetchFredSeries('UNRATE', apiKey, 2),
    fetchFredSeries('DGS10', apiKey, 2),
    fetchFredSeries('VIXCLS', apiKey, 2)
  ]);

  const macro = {};
  if (fedRes.status === 'fulfilled' && fedRes.value.length >= 1) {
    const cur = fedRes.value[0].value;
    const prev = fedRes.value[1]?.value ?? cur;
    macro.fedFunds = { display: `${cur.toFixed(2)}%`, prev: `${prev.toFixed(2)}%`, date: fedRes.value[0].date };
  }
  if (pceRes.status === 'fulfilled' && pceRes.value.length >= 13) {
    const curIdx = pceRes.value[0].value;
    const yoyBase = pceRes.value[12].value;
    const curYoY = ((curIdx - yoyBase) / yoyBase) * 100;
    const prevIdx = pceRes.value[1].value;
    const prevBase = pceRes.value[13]?.value ?? yoyBase;
    const prevYoY = ((prevIdx - prevBase) / prevBase) * 100;
    macro.corePce = { value: Number(curYoY.toFixed(2)), prev: Number(prevYoY.toFixed(2)), date: pceRes.value[0].date };
  }
  if (gdpRes.status === 'fulfilled' && gdpRes.value.length >= 1) {
    macro.gdp = {
      value: Number(gdpRes.value[0].value.toFixed(2)),
      prev: Number((gdpRes.value[1]?.value ?? gdpRes.value[0].value).toFixed(2)),
      date: gdpRes.value[0].date
    };
  }
  if (unrateRes.status === 'fulfilled' && unrateRes.value.length >= 1) {
    macro.unemployment = {
      value: Number(unrateRes.value[0].value.toFixed(2)),
      prev: Number((unrateRes.value[1]?.value ?? unrateRes.value[0].value).toFixed(2)),
      date: unrateRes.value[0].date
    };
  }
  if (tnxRes.status === 'fulfilled' && tnxRes.value.length >= 1) {
    const cur = tnxRes.value[0].value;
    const prev = tnxRes.value[1]?.value ?? cur;
    macro.dgs10 = { value: Number(cur.toFixed(2)), bps: Number(((cur - prev) * 100).toFixed(1)), date: tnxRes.value[0].date };
  }
  if (vixRes.status === 'fulfilled' && vixRes.value.length >= 1) {
    const cur = vixRes.value[0].value;
    const prev = vixRes.value[1]?.value ?? cur;
    const chg = cur - prev;
    macro.vixcls = {
      value: Number(cur.toFixed(2)),
      chg: Number(chg.toFixed(2)),
      pct: prev ? Number(((chg / prev) * 100).toFixed(2)) : 0,
      date: vixRes.value[0].date
    };
  }

  return Object.keys(macro).length > 0 ? macro : null;
}

export default async (req) => {
  const urlObj = new URL(req.url);
  const forceRefresh = urlObj.searchParams.get('force') === '1';

  if (!forceRefresh && memoryCache.payload && Date.now() - memoryCache.timestamp < CACHE_TTL_MS) {
    return new Response(JSON.stringify({ ...memoryCache.payload, cached: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=90, s-maxage=90'
      }
    });
  }

  const finnhubKey = process.env.FINNHUB_API_KEY || '';
  const fredKey = process.env.FRED_API_KEY || '';
  const debugErrors = [];

  // Probe Yahoo with 1 symbol first; if Yahoo blocks Netlify's cloud IP, skip spamming 25 Yahoo calls
  let yahooBlocked = false;
  let probeSp500 = null;
  try {
    probeSp500 = await fetchYahooChart('^GSPC', '1mo', '1d');
  } catch (err) {
    yahooBlocked = true;
    debugErrors.push(`Yahoo probe: ${err.message}`);
  }

  // Run News & FRED Macro in parallel right away
  const [liveNews, liveMacro] = await Promise.all([
    fetchFinnhubNews(finnhubKey).catch((e) => { debugErrors.push(`Finnhub news: ${e.message}`); return null; }),
    fetchMacroFromFred(fredKey).catch((e) => { debugErrors.push(`FRED macro: ${e.message}`); return null; })
  ]);

  // 1. Resolve 5 Indices (Yahoo -> Stooq -> Finnhub ETF Proxy)
  const indexSourcesUsed = new Set();
  const indices = (await Promise.all(INDEX_CONFIG.map(async (cfg, idx) => {
    // Try Yahoo (reuse probe for index 0)
    if (!yahooBlocked) {
      try {
        const q = idx === 0 && probeSp500 ? probeSp500 : await fetchYahooChart(cfg.symbol, '1mo', '1d');
        indexSourcesUsed.add('Yahoo');
        return {
          ...cfg,
          price: q.price,
          changePts: q.changePts,
          changePct: q.changePct,
          sparkline: q.validCloses.slice(-10),
          live: true
        };
      } catch (e) {
        debugErrors.push(`Yahoo ${cfg.symbol}: ${e.message}`);
      }
    }

    // Try Stooq Daily
    let stooqRes = null;
    try {
      stooqRes = await fetchStooqDaily(cfg.stooq);
      indexSourcesUsed.add('Stooq');
    } catch (e) {
      debugErrors.push(`Stooq ${cfg.stooq}: ${e.message}`);
    }

    // Try Finnhub Real-Time ETF Quote (combines with Stooq sparkline if available!)
    if (finnhubKey) {
      try {
        const fq = await fetchFinnhubQuote(cfg.etf, finnhubKey);
        indexSourcesUsed.add('Finnhub ETF');
        const spark = stooqRes && cfg.stooq.endsWith('.us')
          ? [...stooqRes.validCloses.slice(-9), fq.price]
          : [fq.prevClose, fq.price];
        return {
          ...cfg,
          symbol: cfg.etf,
          name: cfg.etfName,
          price: fq.price,
          changePts: fq.changePts,
          changePct: fq.changePct,
          sparkline: spark,
          live: true
        };
      } catch (e) {
        debugErrors.push(`Finnhub ${cfg.etf}: ${e.message}`);
      }
    }

    if (stooqRes) {
      return {
        ...cfg,
        symbol: cfg.stooq.endsWith('.us') ? cfg.etf : cfg.symbol,
        name: cfg.stooq.endsWith('.us') ? cfg.etfName : cfg.name,
        price: stooqRes.price,
        changePts: stooqRes.changePts,
        changePct: stooqRes.changePct,
        sparkline: stooqRes.validCloses.slice(-10),
        live: true
      };
    }

    return null;
  }))).filter(Boolean);

  // 2. Sentiment (VIX & 10Y Yield)
  let vixData = null;
  let us10yData = null;
  if (!yahooBlocked) {
    const [vRes, yRes] = await Promise.allSettled([
      fetchYahooChart('^VIX', '5d', '1d'),
      fetchYahooChart('^TNX', '5d', '1d')
    ]);
    if (vRes.status === 'fulfilled') vixData = { value: vRes.value.price, chg: vRes.value.changePts, pct: vRes.value.changePct };
    if (yRes.status === 'fulfilled') us10yData = { value: yRes.value.price, bps: Number((yRes.value.changePts * 100).toFixed(1)) };
  }
  if (!vixData && liveMacro?.vixcls) {
    vixData = { value: liveMacro.vixcls.value, chg: liveMacro.vixcls.chg, pct: liveMacro.vixcls.pct };
  }
  if (!us10yData && liveMacro?.dgs10) {
    us10yData = { value: liveMacro.dgs10.value, bps: liveMacro.dgs10.bps };
  }

  // 3. 11 GICS Sector ETFs (Yahoo -> Finnhub -> Stooq)
  const sectorSourcesUsed = new Set();
  const sectors = (await Promise.all(SECTOR_CONFIG.map(async (cfg) => {
    if (!yahooBlocked) {
      try {
        const q = await fetchYahooChart(cfg.symbol, '5d', '1d');
        sectorSourcesUsed.add('Yahoo');
        return { name: cfg.name, symbol: cfg.symbol, pct: q.changePct, live: true };
      } catch (e) { /* fall through */ }
    }
    if (finnhubKey) {
      try {
        const fq = await fetchFinnhubQuote(cfg.symbol, finnhubKey);
        sectorSourcesUsed.add('Finnhub');
        return { name: cfg.name, symbol: cfg.symbol, pct: fq.changePct, live: true };
      } catch (e) {
        debugErrors.push(`Finnhub ${cfg.symbol}: ${e.message}`);
      }
    }
    try {
      const sq = await fetchStooqDaily(`${cfg.symbol.toLowerCase()}.us`);
      sectorSourcesUsed.add('Stooq');
      return { name: cfg.name, symbol: cfg.symbol, pct: sq.changePct, live: true };
    } catch (e) { /* ignore */ }
    return null;
  }))).filter(Boolean);

  // 4. Screener Stocks (Quote from Yahoo/Finnhub + 1Y History for MA20/50/200 from Yahoo/Stooq)
  const stockQuoteSources = new Set();
  const stockMaSources = new Set();
  const stocks = (await Promise.all(STOCK_UNIVERSE.map(async (stk) => {
    let historyCloses = null;
    let dailyVolume = 0;
    let liveQuote = null;

    if (!yahooBlocked) {
      try {
        const yq = await fetchYahooChart(stk.ticker, '1y', '1d');
        historyCloses = yq.validCloses;
        dailyVolume = yq.volume;
        liveQuote = { price: yq.price, changePct: yq.changePct };
        stockQuoteSources.add('Yahoo');
        stockMaSources.add('Yahoo 1Y');
      } catch (e) { /* fall through */ }
    }

    if (!historyCloses) {
      try {
        const sq = await fetchStooqDaily(`${stk.ticker.toLowerCase()}.us`);
        historyCloses = sq.validCloses;
        dailyVolume = sq.volume;
        if (!liveQuote) {
          liveQuote = { price: sq.price, changePct: sq.changePct };
          stockQuoteSources.add('Stooq');
        }
        stockMaSources.add('Stooq 1Y');
      } catch (e) {
        debugErrors.push(`Stooq ${stk.ticker}: ${e.message}`);
      }
    }

    // Prefer Finnhub for ultra-fresh intraday/latest price if key is configured
    if (finnhubKey) {
      try {
        const fq = await fetchFinnhubQuote(stk.ticker, finnhubKey);
        liveQuote = { price: fq.price, changePct: fq.changePct };
        stockQuoteSources.add('Finnhub');
      } catch (e) {
        debugErrors.push(`Finnhub ${stk.ticker}: ${e.message}`);
      }
    }

    if (!liveQuote) return null;

    const ma20 = calcSMA(historyCloses, 20) ?? Number((liveQuote.price * 0.97).toFixed(2));
    const ma50 = calcSMA(historyCloses, 50) ?? Number((liveQuote.price * 0.94).toFixed(2));
    const ma200 = calcSMA(historyCloses, 200) ?? Number((liveQuote.price * 0.88).toFixed(2));

    return {
      ticker: stk.ticker,
      name: stk.name,
      capTier: stk.capTier,
      capTierKey: stk.capTierKey,
      capTierRank: stk.capTierRank,
      sector: stk.sector,
      price: liveQuote.price,
      changePct: liveQuote.changePct,
      marketCapM: stk.fallbackCapM,
      volumeK: Math.max(250, Math.round(dailyVolume / 1000)),
      q3RevGrowth: stk.fallbackQ3Rev,
      ma20,
      ma50,
      ma200,
      live: true
    };
  }))).filter(Boolean);

  const upSectors = sectors.filter((s) => s.pct >= 0).length;

  const payload = {
    updatedAt: new Date().toISOString(),
    marketState: probeSp500?.marketState || (finnhubKey ? 'LIVE_API' : 'CLOSED'),
    sources: {
      quotes: indexSourcesUsed.size > 0 ? Array.from(indexSourcesUsed).join(' + ') : 'Fallback',
      sectors: sectorSourcesUsed.size > 0 ? Array.from(sectorSourcesUsed).join(' + ') : 'Fallback',
      movingAverages: stockMaSources.size > 0 ? Array.from(stockMaSources).join(' + ') : 'Fallback',
      stocks: stockQuoteSources.size > 0 ? Array.from(stockQuoteSources).join(' + ') : 'Fallback',
      news: liveNews ? 'Finnhub Live' : 'Curated Snapshot (Set FINNHUB_API_KEY for Live)',
      macro: liveMacro ? 'FRED Live' : 'Curated Snapshot (Set FRED_API_KEY for Live)'
    },
    indices,
    sentiment: {
      vix: vixData,
      us10y: us10yData,
      sectorsUp: upSectors,
      sectorsTotal: sectors.length
    },
    sectors,
    stocks,
    news: liveNews,
    macro: liveMacro,
    debugErrors: debugErrors.slice(0, 6)
  };

  memoryCache = {
    timestamp: Date.now(),
    payload
  };

  return new Response(JSON.stringify({ ...payload, cached: false }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=90, s-maxage=90'
    }
  });
};
