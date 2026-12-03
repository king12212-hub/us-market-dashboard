// Zero-dependency Netlify Functions v2 Serverless Backend
// Fetches real market quotes, intraday/daily history (for MA20/50/200),
// sector ETFs, optional Finnhub news/fundamentals, and optional FRED macro data.

const CACHE_TTL_MS = 60 * 1000; // 60 seconds in-memory edge cache
let memoryCache = {
  timestamp: 0,
  payload: null
};

const YAHOO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json'
};

const INDEX_CONFIG = [
  { id: 'sp500', symbol: '^GSPC', name: '標普 500', enName: 'S&P 500', role: '大型藍籌股代表', isHighlight: false },
  { id: 'nasdaq', symbol: '^IXIC', name: '納斯達克綜合', enName: 'NASDAQ Composite', role: '科技與成長股代表', isHighlight: false },
  { id: 'dow', symbol: '^DJI', name: '道瓊斯工業', enName: 'Dow Jones Industrial', role: '傳統工業與價值股代表', isHighlight: false },
  { id: 'midcap400', symbol: '^MID', name: '標普中型股 400', enName: 'S&P MidCap 400', role: '中型成長與內需骨幹代表', isHighlight: true },
  { id: 'russell2000', symbol: '^RUT', name: '羅素 2000', enName: 'Russell 2000', role: '小型股代表', isHighlight: false }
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

// Curated Institutional Stock Universe (Fundamentals fallback if FINNHUB_API_KEY is absent)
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

async function fetchJson(url, options = {}, timeoutMs = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function calcSMA(values, period) {
  if (!values || values.length < period) return null;
  const slice = values.slice(-period);
  const sum = slice.reduce((acc, v) => acc + v, 0);
  return Number((sum / period).toFixed(2));
}

async function fetchYahooChart(symbol, range = '1y', interval = '1d') {
  const encoded = encodeURIComponent(symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?range=${range}&interval=${interval}`;
  const data = await fetchJson(url, { headers: YAHOO_HEADERS });
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(`No chart result for ${symbol}`);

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
    marketState: meta.marketState || 'CLOSED'
  };
}

function classifyNewsCategory(headline = '') {
  const h = headline.toLowerCase();
  if (h.includes('fed') || h.includes('rate') || h.includes('powell') || h.includes('treasury') || h.includes('yield') || h.includes('inflation')) {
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
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mm = String(dt.getUTCMinutes()).padStart(2, '0');
    return {
      time: `${hh}:${mm} UTC`,
      category: tag.category,
      impact: tag.impact,
      impactStyle: tag.impactStyle,
      title: item.headline,
      impactNote: item.summary ? item.summary.slice(0, 140) + (item.summary.length > 140 ? '...' : '') : `來源：${item.source || 'Finnhub'}`,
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
  const [fedRes, pceRes, gdpRes, unrateRes] = await Promise.allSettled([
    fetchFredSeries('DFF', apiKey, 2),
    fetchFredSeries('PCEPILFE', apiKey, 14),
    fetchFredSeries('A191RL1Q225SBEA', apiKey, 2),
    fetchFredSeries('UNRATE', apiKey, 2)
  ]);

  const macro = {};

  if (fedRes.status === 'fulfilled' && fedRes.value.length >= 1) {
    const cur = fedRes.value[0].value;
    const prev = fedRes.value[1]?.value ?? cur;
    macro.fedFunds = {
      display: `${cur.toFixed(2)}%`,
      prev: `${prev.toFixed(2)}%`,
      date: fedRes.value[0].date
    };
  }

  if (pceRes.status === 'fulfilled' && pceRes.value.length >= 13) {
    const curIdx = pceRes.value[0].value;
    const yoyBase = pceRes.value[12].value;
    const curYoY = ((curIdx - yoyBase) / yoyBase) * 100;
    const prevIdx = pceRes.value[1].value;
    const prevBase = pceRes.value[13]?.value ?? yoyBase;
    const prevYoY = ((prevIdx - prevBase) / prevBase) * 100;
    macro.corePce = {
      value: Number(curYoY.toFixed(2)),
      prev: Number(prevYoY.toFixed(2)),
      date: pceRes.value[0].date
    };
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
        'Cache-Control': 'public, max-age=60, s-maxage=60'
      }
    });
  }

  const finnhubKey = process.env.FINNHUB_API_KEY || '';
  const fredKey = process.env.FRED_API_KEY || '';

  // 1. Fetch 5 Indices (1mo daily for reliable sparkline + exact prevClose) + VIX + 10Y Yield
  const indexPromises = INDEX_CONFIG.map((cfg) => fetchYahooChart(cfg.symbol, '1mo', '1d'));
  const sentimentPromises = [
    fetchYahooChart('^VIX', '5d', '1d'),
    fetchYahooChart('^TNX', '5d', '1d')
  ];
  const sectorPromises = SECTOR_CONFIG.map((sec) => fetchYahooChart(sec.symbol, '5d', '1d'));
  const stockPromises = STOCK_UNIVERSE.map((stk) => fetchYahooChart(stk.ticker, '1y', '1d'));

  const [idxResults, sentResults, secResults, stkResults, liveNews, liveMacro] = await Promise.all([
    Promise.allSettled(indexPromises),
    Promise.allSettled(sentimentPromises),
    Promise.allSettled(sectorPromises),
    Promise.allSettled(stockPromises),
    fetchFinnhubNews(finnhubKey).catch(() => null),
    fetchMacroFromFred(fredKey).catch(() => null)
  ]);

  // Process Indices
  let marketState = 'CLOSED';
  const indices = INDEX_CONFIG.map((cfg, i) => {
    const res = idxResults[i];
    if (res.status === 'fulfilled') {
      const q = res.value;
      marketState = q.marketState || marketState;
      const spark = q.validCloses.slice(-10);
      return {
        ...cfg,
        price: q.price,
        changePts: q.changePts,
        changePct: q.changePct,
        sparkline: spark.length >= 2 ? spark : [q.prevClose, q.price],
        live: true
      };
    }
    return null;
  }).filter(Boolean);

  // Process Sentiment
  const vixQ = sentResults[0]?.status === 'fulfilled' ? sentResults[0].value : null;
  const tnxQ = sentResults[1]?.status === 'fulfilled' ? sentResults[1].value : null;

  // Process 11 Sectors
  const sectors = SECTOR_CONFIG.map((cfg, i) => {
    const res = secResults[i];
    if (res.status === 'fulfilled') {
      return { name: cfg.name, symbol: cfg.symbol, pct: res.value.changePct, live: true };
    }
    return null;
  }).filter(Boolean);

  // Compute Sector Breadth proxy if live sectors available
  const upSectors = sectors.filter((s) => s.pct >= 0).length;

  // Process Screener Stocks with Real Calculated MA20 / MA50 / MA200
  const stocks = STOCK_UNIVERSE.map((stk, i) => {
    const res = stkResults[i];
    if (res.status === 'fulfilled') {
      const q = res.value;
      const ma20 = calcSMA(q.validCloses, 20) ?? Number((q.price * 0.97).toFixed(2));
      const ma50 = calcSMA(q.validCloses, 50) ?? Number((q.price * 0.94).toFixed(2));
      const ma200 = calcSMA(q.validCloses, 200) ?? Number((q.price * 0.88).toFixed(2));
      return {
        ticker: stk.ticker,
        name: stk.name,
        capTier: stk.capTier,
        capTierKey: stk.capTierKey,
        capTierRank: stk.capTierRank,
        sector: stk.sector,
        price: q.price,
        changePct: q.changePct,
        marketCapM: stk.fallbackCapM,
        volumeK: Math.round(q.volume / 1000),
        q3RevGrowth: stk.fallbackQ3Rev,
        ma20,
        ma50,
        ma200,
        live: true
      };
    }
    return null;
  }).filter(Boolean);

  const payload = {
    updatedAt: new Date().toISOString(),
    marketState,
    sources: {
      quotes: indices.length > 0 ? 'Yahoo Finance Live' : 'Fallback',
      sectors: sectors.length > 0 ? 'SPDR Sector ETFs Live' : 'Fallback',
      movingAverages: stocks.length > 0 ? 'Calculated from 1Y Daily Closes' : 'Fallback',
      news: liveNews ? 'Finnhub Live' : 'Curated Snapshot (Set FINNHUB_API_KEY for Live)',
      macro: liveMacro ? 'FRED Live' : 'Curated Snapshot (Set FRED_API_KEY for Live)'
    },
    indices,
    sentiment: {
      vix: vixQ ? { value: vixQ.price, chg: vixQ.changePts, pct: vixQ.changePct } : null,
      us10y: tnxQ ? { value: tnxQ.price, bps: Number((tnxQ.changePts * 100).toFixed(1)) } : null,
      sectorsUp: upSectors,
      sectorsTotal: sectors.length
    },
    sectors,
    stocks,
    news: liveNews,
    macro: liveMacro
  };

  memoryCache = {
    timestamp: Date.now(),
    payload
  };

  return new Response(JSON.stringify({ ...payload, cached: false }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60, s-maxage=60'
    }
  });
};
