// Netlify Function: /api/market-overview
// Fetches REAL US Index Quotes (^GSPC, ^NDX, ^IXIC, ^DJI, ^RUT, ^VIX),
// 11 GICS Sector ETFs (Today + 5-Day returns), S&P 500 MA50/MA200,
// 10Y Treasury Yield, Gold & Bitcoin vs 52W High, and optional FRED Macro.
// Strict rule: Never substitute ETFs for the 5 real indices, never return fake mock data.

const CACHE_TTL_MS = 25 * 1000; // 25s cache aligns with 30s frontend auto-refresh
let memoryCache = {
  timestamp: 0,
  payload: null
};

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*'
};

const REAL_INDICES = [
  { id: 'sp500', yahoo: '^GSPC', cnbc: '.SPX', stooq: '^spx', fred: 'SP500', name: '標普 500 指數', enName: 'S&P 500', symbol: '^GSPC', role: '美股大盤基準' },
  { id: 'ndx', yahoo: '^NDX', cnbc: '.NDX', stooq: '^ndq', fred: 'NASDAQ100', name: '納斯達克 100 指數', enName: 'NASDAQ 100', symbol: '^NDX', role: '大型科技與成長' },
  { id: 'dji', yahoo: '^DJI', cnbc: '.DJI', stooq: '^dji', fred: 'DJIA', name: '道瓊斯工業平均指數', enName: 'Dow Jones Industrial', symbol: '^DJI', role: '傳統工業藍籌' },
  { id: 'rut', yahoo: '^RUT', cnbc: '.RUT', stooq: null, fred: null, name: '羅素 2000 指數', enName: 'Russell 2000', symbol: '^RUT', role: '美國中小型股' },
  { id: 'vix', yahoo: '^VIX', cnbc: '.VIX', stooq: null, fred: 'VIXCLS', name: 'VIX 恐慌指數', enName: 'CBOE Volatility Index', symbol: '^VIX', role: '市場隱含波動率' }
];

const SECTOR_ETFS = [
  { symbol: 'XLK', name: '資訊科技', enName: 'Technology', group: 'offensive' },
  { symbol: 'XLV', name: '醫療保健', enName: 'Health Care', group: 'defensive' },
  { symbol: 'XLF', name: '金融', enName: 'Financials', group: 'offensive' },
  { symbol: 'XLE', name: '能源', enName: 'Energy', group: 'cyclical' },
  { symbol: 'XLY', name: '非必需消費', enName: 'Cons. Discretionary', group: 'offensive' },
  { symbol: 'XLP', name: '必需消費', enName: 'Cons. Staples', group: 'defensive' },
  { symbol: 'XLI', name: '工業', enName: 'Industrials', group: 'offensive' },
  { symbol: 'XLB', name: '原材料', enName: 'Materials', group: 'cyclical' },
  { symbol: 'XLRE', name: '房地產', enName: 'Real Estate', group: 'defensive' },
  { symbol: 'XLU', name: '公用事業', enName: 'Utilities', group: 'defensive' },
  { symbol: 'XLC', name: '通訊服務', enName: 'Comm. Services', group: 'offensive' }
];

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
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

async function fetchJson(url, options = {}, timeoutMs = 4500) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  return await res.json();
}

function calcSMA(values, period) {
  if (!values || values.length < period) return null;
  const slice = values.slice(-period);
  return Number((slice.reduce((a, b) => a + b, 0) / period).toFixed(2));
}

function parseNumeric(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[,+%$]/g, '').trim();
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

// Source 1: CNBC Batch Quote Service (Supports real indices .SPX, .NDX, .DJI, .RUT, .VIX + Sector ETFs + US10Y)
async function fetchCnbcBatch(symbols) {
  const joined = symbols.join('|');
  const url = `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(joined)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
  const data = await fetchJson(url, { headers: BROWSER_HEADERS }, 5000);
  const quotes = data?.FormattedQuoteResult?.FormattedQuote || [];
  const map = {};
  for (const q of quotes) {
    const sym = q.symbol;
    const price = parseNumeric(q.last);
    const changePts = parseNumeric(q.change);
    const changePct = parseNumeric(q.change_pct);
    const high52 = parseNumeric(q.yrhiprice);
    const low52 = parseNumeric(q.yrloprice);
    const pe = parseNumeric(q.pe);
    if (sym && price !== null) {
      map[sym] = {
        price: Number(price.toFixed(2)),
        changePts: changePts !== null ? Number(changePts.toFixed(2)) : 0,
        changePct: changePct !== null ? Number(changePct.toFixed(2)) : 0,
        high52,
        low52,
        pe,
        marketStatus: q.curmktstatus || null,
        source: 'CNBC Real-Time'
      };
    }
  }
  return map;
}

// Source 2: Yahoo Finance v8 Chart (Provides 1Y Daily History for MA50/MA200, 5D sector returns, 52W highs)
async function fetchYahooChart(symbol, range = '1y', interval = '1d') {
  const encoded = encodeURIComponent(symbol);
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr = null;

  for (const host of hosts) {
    try {
      const url = `https://${host}/v8/finance/chart/${encoded}?range=${range}&interval=${interval}`;
      const data = await fetchJson(url, { headers: BROWSER_HEADERS }, 4000);
      const result = data?.chart?.result?.[0];
      if (!result) throw new Error('Empty chart');

      const meta = result.meta || {};
      const rawCloses = result.indicators?.quote?.[0]?.close || [];
      const rawHighs = result.indicators?.quote?.[0]?.high || [];
      const closes = rawCloses.filter((v) => typeof v === 'number' && Number.isFinite(v));
      const highs = rawHighs.filter((v) => typeof v === 'number' && Number.isFinite(v));

      const lastClose = closes.length > 0 ? closes[closes.length - 1] : null;
      const prevCloseBar = closes.length >= 2 ? closes[closes.length - 2] : lastClose;
      const price = typeof meta.regularMarketPrice === 'number' ? meta.regularMarketPrice : lastClose;
      const prevClose = typeof meta.chartPreviousClose === 'number' && range === '1d'
        ? meta.chartPreviousClose
        : (typeof meta.previousClose === 'number' ? meta.previousClose : prevCloseBar);

      if (price === null) throw new Error('Missing price');

      const changePts = prevClose ? price - prevClose : 0;
      const changePct = prevClose ? (changePts / prevClose) * 100 : 0;

      // 5-trading-day return
      const base5d = closes.length >= 6 ? closes[closes.length - 6] : (closes[0] || price);
      const pct5d = base5d ? ((price - base5d) / base5d) * 100 : 0;

      const high52 = typeof meta.fiftyTwoWeekHigh === 'number'
        ? meta.fiftyTwoWeekHigh
        : (highs.length > 0 ? Math.max(...highs, price) : null);

      return {
        price: Number(price.toFixed(2)),
        changePts: Number(changePts.toFixed(2)),
        changePct: Number(changePct.toFixed(2)),
        pct5d: Number(pct5d.toFixed(2)),
        closes,
        ma50: calcSMA(closes, 50),
        ma200: calcSMA(closes, 200),
        high52: high52 ? Number(high52.toFixed(2)) : null,
        marketState: meta.marketState || null,
        source: 'Yahoo Finance'
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Yahoo failed');
}

// Source 3: Stooq Daily CSV (Zero-key backup for 1Y history, MA50/MA200, and 5D returns)
async function fetchStooqDaily(stooqSymbol) {
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol)}&i=d`;
  const res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS }, 4500);
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 5 || lines[0].toLowerCase().includes('no data')) {
    throw new Error(`No Stooq data for ${stooqSymbol}`);
  }

  const closes = [];
  const highs = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const h = Number(cols[2]);
    const c = Number(cols[4]);
    if (Number.isFinite(c) && c > 0) {
      closes.push(c);
      highs.push(Number.isFinite(h) && h > 0 ? h : c);
    }
  }
  if (closes.length < 2) throw new Error('Insufficient Stooq rows');

  const recent260 = closes.slice(-260);
  const recentHighs = highs.slice(-260);
  const price = recent260[recent260.length - 1];
  const prevClose = recent260[recent260.length - 2];
  const base5d = recent260.length >= 6 ? recent260[recent260.length - 6] : prevClose;

  return {
    price: Number(price.toFixed(2)),
    changePts: Number((price - prevClose).toFixed(2)),
    changePct: Number((((price - prevClose) / prevClose) * 100).toFixed(2)),
    pct5d: Number((((price - base5d) / base5d) * 100).toFixed(2)),
    closes: recent260,
    ma50: calcSMA(recent260, 50),
    ma200: calcSMA(recent260, 200),
    high52: Number(Math.max(...recentHighs).toFixed(2)),
    source: 'Stooq Daily'
  };
}

// Source 4: CoinGecko Live BTC vs 1Y High (Zero API key)
async function fetchBitcoinLive() {
  const [spotRes, chartRes] = await Promise.allSettled([
    fetchJson('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true', {}, 4000),
    fetchJson('https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily', {}, 4500)
  ]);

  if (spotRes.status !== 'fulfilled' || !spotRes.value?.bitcoin?.usd) {
    throw new Error('CoinGecko unavailable');
  }
  const price = Number(spotRes.value.bitcoin.usd.toFixed(0));
  const change24h = Number((spotRes.value.bitcoin.usd_24h_change || 0).toFixed(2));
  let high52 = price;
  if (chartRes.status === 'fulfilled' && Array.isArray(chartRes.value?.prices)) {
    const allPrices = chartRes.value.prices.map((p) => p[1]).filter((n) => typeof n === 'number');
    if (allPrices.length > 0) high52 = Math.max(...allPrices, price);
  }
  return {
    price,
    changePct: change24h,
    high52: Number(high52.toFixed(0)),
    pctFromHigh52: Number((((price - high52) / high52) * 100).toFixed(2)),
    source: 'CoinGecko Live'
  };
}

// Source 5: Finnhub Quote (requires FINNHUB_API_KEY)
async function fetchFinnhubQuote(symbol, apiKey) {
  const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(apiKey)}`;
  const q = await fetchJson(url, {}, 3800);
  if (!q || typeof q.c !== 'number' || q.c <= 0) throw new Error(`Empty Finnhub ${symbol}`);
  const price = Number(q.c.toFixed(2));
  const prev = q.pc || price;
  return {
    price,
    changePts: typeof q.d === 'number' ? Number(q.d.toFixed(2)) : Number((price - prev).toFixed(2)),
    changePct: typeof q.dp === 'number' ? Number(q.dp.toFixed(2)) : Number((((price - prev) / prev) * 100).toFixed(2)),
    source: 'Finnhub'
  };
}

// Source 6: FRED Official Macro Series (requires FRED_API_KEY)
async function fetchFredSeries(seriesId, apiKey, limit = 2) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${encodeURIComponent(apiKey)}&file_type=json&sort_order=desc&limit=${limit}`;
  const data = await fetchJson(url, {}, 4000);
  return (data?.observations || [])
    .filter((o) => o.value !== '.' && !Number.isNaN(Number(o.value)))
    .map((o) => ({ date: o.date, value: Number(o.value) }));
}

async function fetchMacroFromFred(apiKey) {
  if (!apiKey) return null;
  const [fedRes, pceRes, gdpRes, unrateRes, dgs10Res] = await Promise.allSettled([
    fetchFredSeries('DFF', apiKey, 2),
    fetchFredSeries('PCEPILFE', apiKey, 14),
    fetchFredSeries('A191RL1Q225SBEA', apiKey, 2),
    fetchFredSeries('UNRATE', apiKey, 2),
    fetchFredSeries('DGS10', apiKey, 2)
  ]);

  const macro = {};
  if (fedRes.status === 'fulfilled' && fedRes.value.length >= 1) {
    macro.fedFunds = { value: Number(fedRes.value[0].value.toFixed(2)), prev: Number((fedRes.value[1]?.value ?? fedRes.value[0].value).toFixed(2)), date: fedRes.value[0].date };
  }
  if (pceRes.status === 'fulfilled' && pceRes.value.length >= 13) {
    const curYoY = ((pceRes.value[0].value - pceRes.value[12].value) / pceRes.value[12].value) * 100;
    const prevBase = pceRes.value[13]?.value ?? pceRes.value[12].value;
    const prevYoY = ((pceRes.value[1].value - prevBase) / prevBase) * 100;
    macro.corePce = { value: Number(curYoY.toFixed(2)), prev: Number(prevYoY.toFixed(2)), date: pceRes.value[0].date };
  }
  if (gdpRes.status === 'fulfilled' && gdpRes.value.length >= 1) {
    macro.gdp = { value: Number(gdpRes.value[0].value.toFixed(2)), prev: Number((gdpRes.value[1]?.value ?? gdpRes.value[0].value).toFixed(2)), date: gdpRes.value[0].date };
  }
  if (unrateRes.status === 'fulfilled' && unrateRes.value.length >= 1) {
    macro.unemployment = { value: Number(unrateRes.value[0].value.toFixed(2)), prev: Number((unrateRes.value[1]?.value ?? unrateRes.value[0].value).toFixed(2)), date: unrateRes.value[0].date };
  }
  if (dgs10Res.status === 'fulfilled' && dgs10Res.value.length >= 1) {
    const cur = dgs10Res.value[0].value;
    const prev = dgs10Res.value[1]?.value ?? cur;
    macro.us10y = { value: Number(cur.toFixed(2)), bps: Number(((cur - prev) * 100).toFixed(1)), date: dgs10Res.value[0].date };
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
        'Cache-Control': 'public, max-age=25, s-maxage=25'
      }
    });
  }

  const finnhubKey = process.env.FINNHUB_API_KEY || '';
  const fredKey = process.env.FRED_API_KEY || '';
  const errors = [];

  // Batch CNBC request for real indices + sectors + 10Y + Gold ETF (1 fast HTTP call)
  const cnbcSymbols = [
    ...REAL_INDICES.map((i) => i.cnbc),
    ...SECTOR_ETFS.map((s) => s.symbol),
    'US10Y',
    'GLD'
  ];

  // Probe Yahoo with ^GSPC (also gets MA50 & MA200 for S&P 500!)
  const [cnbcRes, yahooSpRes, stooqSpRes, btcRes, fredMacro] = await Promise.allSettled([
    fetchCnbcBatch(cnbcSymbols),
    fetchYahooChart('^GSPC', '1y', '1d'),
    fetchStooqDaily('^spx'),
    fetchBitcoinLive(),
    fetchMacroFromFred(fredKey)
  ]);

  const cnbcMap = cnbcRes.status === 'fulfilled' ? cnbcRes.value : {};
  if (cnbcRes.status === 'rejected') errors.push(`CNBC: ${cnbcRes.reason?.message}`);

  const yahooBlocked = yahooSpRes.status === 'rejected';
  if (yahooBlocked) errors.push(`Yahoo: ${yahooSpRes.reason?.message}`);

  const spHistory = yahooSpRes.status === 'fulfilled'
    ? yahooSpRes.value
    : (stooqSpRes.status === 'fulfilled' ? stooqSpRes.value : null);

  // 1. Assemble 5 Real Indices (NEVER substitute ETFs)
  const indices = await Promise.all(REAL_INDICES.map(async (cfg, idx) => {
    const cnbcQ = cnbcMap[cfg.cnbc];
    let yahooQ = idx === 0 && yahooSpRes.status === 'fulfilled' ? yahooSpRes.value : null;

    if (!yahooQ && !yahooBlocked) {
      try {
        yahooQ = await fetchYahooChart(cfg.yahoo, '1mo', '1d');
      } catch (e) {
        errors.push(`Yahoo ${cfg.yahoo}: ${e.message}`);
      }
    }

    if (cnbcQ) {
      return {
        ...cfg,
        price: cnbcQ.price,
        changePts: cnbcQ.changePts,
        changePct: cnbcQ.changePct,
        pe: cnbcQ.pe || null,
        high52: cnbcQ.high52 || null,
        ma50: cfg.id === 'sp500' ? (spHistory?.ma50 || null) : null,
        ma200: cfg.id === 'sp500' ? (spHistory?.ma200 || null) : null,
        marketStatus: cnbcQ.marketStatus,
        source: cnbcQ.source,
        available: true
      };
    }

    if (yahooQ) {
      return {
        ...cfg,
        price: yahooQ.price,
        changePts: yahooQ.changePts,
        changePct: yahooQ.changePct,
        pe: null,
        high52: yahooQ.high52 || null,
        ma50: cfg.id === 'sp500' ? yahooQ.ma50 : null,
        ma200: cfg.id === 'sp500' ? yahooQ.ma200 : null,
        marketStatus: yahooQ.marketState,
        source: yahooQ.source,
        available: true
      };
    }

    // Stooq fallback for indices that Stooq carries (^spx, ^ndq, ^dji)
    if (cfg.stooq) {
      try {
        const sq = idx === 0 && stooqSpRes.status === 'fulfilled'
          ? stooqSpRes.value
          : await fetchStooqDaily(cfg.stooq);
        return {
          ...cfg,
          price: sq.price,
          changePts: sq.changePts,
          changePct: sq.changePct,
          pe: null,
          high52: sq.high52,
          ma50: cfg.id === 'sp500' ? sq.ma50 : null,
          ma200: cfg.id === 'sp500' ? sq.ma200 : null,
          marketStatus: 'EOD',
          source: sq.source,
          available: true
        };
      } catch (e) {
        errors.push(`Stooq ${cfg.stooq}: ${e.message}`);
      }
    }

    return {
      ...cfg,
      price: null,
      changePts: null,
      changePct: null,
      available: false,
      source: 'Unavailable'
    };
  }));

  // 2. Assemble 11 GICS Sector ETFs with Today % + 5-Day %
  const sectors = await Promise.all(SECTOR_ETFS.map(async (sec) => {
    const cnbcSec = cnbcMap[sec.symbol];
    let histSec = null;

    if (!yahooBlocked) {
      try {
        histSec = await fetchYahooChart(sec.symbol, '1mo', '1d');
      } catch (e) { /* try Stooq */ }
    }
    if (!histSec) {
      try {
        histSec = await fetchStooqDaily(`${sec.symbol.toLowerCase()}.us`);
      } catch (e) { /* ignore */ }
    }

    let finnhubSec = null;
    if (!cnbcSec && !histSec && finnhubKey) {
      try {
        finnhubSec = await fetchFinnhubQuote(sec.symbol, finnhubKey);
      } catch (e) { /* ignore */ }
    }

    const liveToday = cnbcSec || finnhubSec || histSec;
    if (!liveToday) {
      return { ...sec, pct: null, pct5d: null, available: false };
    }

    // Compute 5-day return using latest live price vs 5 trading days ago close if available
    let pct5d = histSec?.pct5d ?? null;
    if (cnbcSec && histSec?.closes?.length >= 6) {
      const close5dAgo = histSec.closes[histSec.closes.length - 6];
      if (close5dAgo > 0) {
        pct5d = Number((((cnbcSec.price - close5dAgo) / close5dAgo) * 100).toFixed(2));
      }
    }

    return {
      ...sec,
      price: liveToday.price,
      pct: liveToday.changePct,
      pct5d,
      source: liveToday.source + (histSec ? ` + ${histSec.source} 5D` : ''),
      available: true
    };
  }));

  // 3. Valuation & Benchmark Assets for Page 2
  const macroData = fredMacro.status === 'fulfilled' ? fredMacro.value : null;

  // US 10Y Treasury Yield
  let us10y = null;
  if (cnbcMap.US10Y) {
    us10y = { value: cnbcMap.US10Y.price, bps: Number((cnbcMap.US10Y.changePts * 100).toFixed(1)), source: 'CNBC Real-Time' };
  } else if (!yahooBlocked) {
    try {
      const y10 = await fetchYahooChart('^TNX', '5d', '1d');
      us10y = { value: y10.price, bps: Number((y10.changePts * 100).toFixed(1)), source: 'Yahoo Finance' };
    } catch (e) { /* fall through */ }
  }
  if (!us10y && macroData?.us10y) {
    us10y = { value: macroData.us10y.value, bps: macroData.us10y.bps, source: `FRED (${macroData.us10y.date})` };
  }

  // Gold (GC=F via Yahoo -> GLD via CNBC/Stooq)
  let gold = null;
  if (!yahooBlocked) {
    try {
      const yg = await fetchYahooChart('GC=F', '1y', '1d');
      gold = {
        label: 'COMEX 黃金期貨 (GC=F)',
        price: yg.price,
        changePct: yg.changePct,
        high52: yg.high52,
        pctFromHigh52: yg.high52 ? Number((((yg.price - yg.high52) / yg.high52) * 100).toFixed(2)) : null,
        source: 'Yahoo Finance'
      };
    } catch (e) { /* fall through */ }
  }
  if (!gold && cnbcMap.GLD) {
    const g = cnbcMap.GLD;
    gold = {
      label: 'SPDR 黃金 ETF (GLD)',
      price: g.price,
      changePct: g.changePct,
      high52: g.high52,
      pctFromHigh52: g.high52 ? Number((((g.price - g.high52) / g.high52) * 100).toFixed(2)) : null,
      source: 'CNBC Real-Time'
    };
  }
  if (!gold) {
    try {
      const sg = await fetchStooqDaily('gld.us');
      gold = {
        label: 'SPDR 黃金 ETF (GLD)',
        price: sg.price,
        changePct: sg.changePct,
        high52: sg.high52,
        pctFromHigh52: Number((((sg.price - sg.high52) / sg.high52) * 100).toFixed(2)),
        source: 'Stooq Daily'
      };
    } catch (e) { /* ignore */ }
  }

  // Bitcoin
  let bitcoin = btcRes.status === 'fulfilled' ? btcRes.value : null;
  if (!bitcoin && !yahooBlocked) {
    try {
      const yb = await fetchYahooChart('BTC-USD', '1y', '1d');
      bitcoin = {
        price: yb.price,
        changePct: yb.changePct,
        high52: yb.high52,
        pctFromHigh52: yb.high52 ? Number((((yb.price - yb.high52) / yb.high52) * 100).toFixed(2)) : null,
        source: 'Yahoo Finance'
      };
    } catch (e) { /* ignore */ }
  }

  const spIndex = indices.find((i) => i.id === 'sp500');

  const payload = {
    updatedAt: new Date().toISOString(),
    indices,
    sectors,
    sp500Trend: {
      price: spIndex?.price ?? null,
      ma50: spIndex?.ma50 ?? spHistory?.ma50 ?? null,
      ma200: spIndex?.ma200 ?? spHistory?.ma200 ?? null,
      pe: spIndex?.pe ?? null,
      pe10YAvg: 19.5 // Standard historical 10-year FactSet S&P 500 average P/E benchmark
    },
    valuation: {
      us10y,
      gold,
      bitcoin
    },
    macro: macroData,
    errors: errors.slice(0, 6)
  };

  memoryCache = {
    timestamp: Date.now(),
    payload
  };

  return new Response(JSON.stringify({ ...payload, cached: false }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=25, s-maxage=25'
    }
  });
};
