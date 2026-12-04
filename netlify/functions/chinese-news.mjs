// Netlify Function: /api/chinese-news
// Native Traditional / Simplified Chinese US Market News ONLY (never translates English, never uses mock data).
// Priority:
// 1. 富途牛牛 (Futu Niuniu) 7x24 Flash News API
// 2. 鉅亨網 (Anue / cnyes.com) 美股新聞 API (Traditional Chinese fallback)
// 3. 華爾街見聞 (Wallstreetcn) 美股快訊 API (Chinese fallback)

const CACHE_TTL_MS = 270 * 1000; // 4.5 min cache (aligns with 5-minute frontend refresh)
let newsCache = {
  timestamp: 0,
  payload: null
};

async function fetchJson(url, headers = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        ...headers
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function formatTimeHK(unixSeconds) {
  const ms = (unixSeconds > 1e12 ? unixSeconds : unixSeconds * 1000);
  const dt = new Date(ms);
  return dt.toLocaleString('zh-HK', {
    timeZone: 'Asia/Hong_Kong',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function tagChineseHeadline(text = '') {
  if (/美聯儲|聯準會|鮑威爾|利率|降息|加息|減息|通脹|通膨|PCE|CPI|非農|美債|國債|殖利率|FOMC/i.test(text)) {
    return { category: '央行宏觀', badgeClass: 'bg-amber-50 text-amber-800 border-amber-200' };
  }
  if (/關稅|貿易|制裁|地緣|中東|原油|油價|OPEC|荷姆茲/i.test(text)) {
    return { category: '地緣關稅', badgeClass: 'bg-red-50 text-[#dc2626] border-red-200' };
  }
  if (/標普|納指|納斯達克|道指|羅素|科技股|AI|輝達|英偉達|蘋果|微軟|特斯拉|財報|業績/i.test(text)) {
    return { category: '美股個股', badgeClass: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  return { category: '市場快訊', badgeClass: 'bg-slate-100 text-slate-700 border-slate-200' };
}

// Source 1: 富途牛牛 (Futu Niuniu) 7x24 Flash News
async function fetchFutuNews() {
  const endpoints = [
    'https://news.futunn.com/news-site-api/main/get-flash-list?pageSize=20',
    'https://www.futunn.com/news-site-api/main/get-flash-list?pageSize=20'
  ];
  let lastErr = null;

  for (const url of endpoints) {
    try {
      const data = await fetchJson(url, {
        'Referer': 'https://news.futunn.com/',
        'Origin': 'https://news.futunn.com',
        'Accept-Language': 'zh-HK,zh-TW;q=0.9,zh-CN;q=0.8'
      }, 4500);

      const list = data?.data?.data?.news || data?.data?.news || data?.data?.list || [];
      if (!Array.isArray(list) || list.length === 0) {
        throw new Error('Futu returned empty list');
      }

      const items = list.slice(0, 15).map((item, idx) => {
        const rawTitle = (item.title || item.content || '').replace(/<[^>]+>/g, '').trim();
        const rawSummary = (item.content || item.abstract || '').replace(/<[^>]+>/g, '').trim();
        const title = rawTitle.length > 0 ? rawTitle : rawSummary.slice(0, 80);
        const summary = rawSummary && rawSummary !== title ? rawSummary : '';
        const ts = item.time || item.publish_time || item.created_at || Math.floor(Date.now() / 1000);
        const tag = tagChineseHeadline(`${title} ${summary}`);

        return {
          id: `futu-${item.id || idx}`,
          time: formatTimeHK(Number(ts)),
          title,
          summary: summary.slice(0, 180) + (summary.length > 180 ? '...' : ''),
          category: tag.category,
          badgeClass: tag.badgeClass,
          source: '富途牛牛',
          url: item.detailUrl || item.url || (item.id ? `https://news.futunn.com/flash/${item.id}` : 'https://news.futunn.com/')
        };
      });

      return {
        provider: '富途牛牛 (Futu Niuniu) 7×24 快訊',
        isFutu: true,
        items
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Futu Niuniu unavailable');
}

// Source 2: 鉅亨網 (cnyes.com) 美股新聞 (Native Traditional Chinese)
async function fetchCnyesUsStockNews() {
  const url = 'https://api.cnyes.com/media/api/v1/newslist/category/us_stock?limit=15';
  const data = await fetchJson(url, {
    'Referer': 'https://news.cnyes.com/'
  }, 4500);

  const list = data?.items?.data || [];
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('cnyes returned empty list');
  }

  const items = list.map((item) => {
    const title = (item.title || '').trim();
    const summary = (item.summary || '').replace(/<[^>]+>/g, '').trim();
    const tag = tagChineseHeadline(`${title} ${summary}`);
    return {
      id: `cnyes-${item.newsId}`,
      time: formatTimeHK(Number(item.publishAt)),
      title,
      summary: summary.slice(0, 180) + (summary.length > 180 ? '...' : ''),
      category: tag.category,
      badgeClass: tag.badgeClass,
      source: '鉅亨網美股',
      url: item.newsId ? `https://news.cnyes.com/news/id/${item.newsId}` : 'https://news.cnyes.com/news/cat/us_stock'
    };
  });

  return {
    provider: '鉅亨網美股即時新聞 (繁體中文)',
    isFutu: false,
    items
  };
}

// Source 3: 華爾街見聞 美股快訊
async function fetchWscnUsNews() {
  const url = 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=us-stock-channel&client=pc&limit=15';
  const data = await fetchJson(url, {
    'Referer': 'https://wallstreetcn.com/'
  }, 4500);

  const list = data?.data?.items || [];
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('WSCN returned empty list');
  }

  const items = list.map((item) => {
    const cleanText = (item.content_text || item.content || '').replace(/<[^>]+>/g, '').trim();
    const title = (item.title || cleanText.slice(0, 75)).trim();
    const summary = item.title && cleanText !== item.title ? cleanText : '';
    const tag = tagChineseHeadline(`${title} ${summary}`);
    return {
      id: `wscn-${item.id}`,
      time: formatTimeHK(Number(item.display_time)),
      title,
      summary: summary.slice(0, 180) + (summary.length > 180 ? '...' : ''),
      category: tag.category,
      badgeClass: tag.badgeClass,
      source: '華爾街見聞',
      url: item.uri || 'https://wallstreetcn.com/live/us-stock'
    };
  });

  return {
    provider: '華爾街見聞美股快訊',
    isFutu: false,
    items
  };
}

export default async (req) => {
  const urlObj = new URL(req.url);
  const forceRefresh = urlObj.searchParams.get('force') === '1';

  if (!forceRefresh && newsCache.payload && Date.now() - newsCache.timestamp < CACHE_TTL_MS) {
    return new Response(JSON.stringify({ ...newsCache.payload, cached: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=270, s-maxage=270'
      }
    });
  }

  const errors = [];
  let result = null;
  let futuNote = null;

  try {
    result = await fetchFutuNews();
  } catch (e) {
    errors.push(`富途牛牛: ${e.message}`);
    futuNote = `富途牛牛接口暫時受雲端伺服器限制 (${e.message})，已自動切換至中文原生美股新聞源`;
  }

  if (!result) {
    try {
      result = await fetchCnyesUsStockNews();
    } catch (e) {
      errors.push(`鉅亨網: ${e.message}`);
    }
  }

  if (!result) {
    try {
      result = await fetchWscnUsNews();
    } catch (e) {
      errors.push(`華爾街見聞: ${e.message}`);
    }
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    available: Boolean(result && result.items.length > 0),
    provider: result?.provider || '暫無可用中文新聞源',
    isFutu: result?.isFutu || false,
    futuNote,
    items: result?.items || [],
    errors
  };

  if (payload.available) {
    newsCache = {
      timestamp: Date.now(),
      payload
    };
  }

  return new Response(JSON.stringify({ ...payload, cached: false }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=270, s-maxage=270'
    }
  });
};
