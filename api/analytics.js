// Vercel Serverless Function: KidsRide アクセス解析・Supabase永続化API
// エンドポイント: POST /api/analytics, GET /api/analytics

// Supabase未設定時用のフォールバックメモリキャッシュ（最大300件）
let recentLogs = [];

const cityMap = {
  'Tokyo': '東京都',
  'Mitaka': '東京都三鷹市',
  'Musashino': '東京都武蔵野市',
  'Chofu': '東京都調布市',
  'Fuchu': '東京都府中市',
  'Koganei': '東京都小金井市',
  'Suginami': '東京都杉並区',
  'Setagaya': '東京都世田谷区',
  'Kichijoji': '東京都武蔵野市(吉祥寺)'
};

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '')
    .trim()
    .replace(/\/rest\/v1\/?$/, '')
    .replace(/\/$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '').trim();
  return { url, key, enabled: Boolean(url && key) };
}

function getSupabaseHeaders(key) {
  const headers = {
    'apikey': key,
    'Content-Type': 'application/json'
  };
  // 新形式の sb_secret_ キーはJWTではないため Authorization: Bearer を付けない（PostgREST 401防止）
  if (!key.startsWith('sb_secret_')) {
    headers['Authorization'] = `Bearer ${key}`;
  }
  return headers;
}

function detectDevice(ua) {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone (iOS)';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Windows|Linux/i.test(ua)) return 'PC (Mac/Win)';
  return 'その他';
}

async function fetchAnalyticsFromSupabase() {
  const { url, key, enabled } = getSupabaseConfig();
  if (!enabled) return null;

  const res = await fetch(`${url}/rest/v1/analytics_events?select=id,timestamp,path,source,referrer,device,city,visitor_id,payload&order=created_at.desc&limit=300`, {
    method: 'GET',
    headers: getSupabaseHeaders(key)
  });

  if (!res.ok) {
    throw new Error(`Supabase analytics select failed (${res.status})`);
  }

  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  return rows.map(r => ({
    id: r.id,
    timestamp: r.timestamp,
    path: r.path || '/',
    source: r.source || 'direct',
    referrer: r.referrer || 'direct',
    device: r.device || 'その他',
    city: r.city || '東京都三鷹市',
    visitorId: r.visitor_id || '',
    userAgent: r.payload?.userAgent || ''
  }));
}

async function insertAnalyticsToSupabase(logEntry) {
  const { url, key, enabled } = getSupabaseConfig();
  if (!enabled) return false;

  const row = {
    id: logEntry.id,
    timestamp: logEntry.timestamp,
    path: logEntry.path,
    source: logEntry.source,
    referrer: logEntry.referrer,
    device: logEntry.device,
    city: logEntry.city,
    visitor_id: logEntry.visitorId,
    payload: logEntry
  };

  const res = await fetch(`${url}/rest/v1/analytics_events?on_conflict=id`, {
    method: 'POST',
    headers: {
      ...getSupabaseHeaders(key),
      'Prefer': 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify(row)
  });

  if (!res.ok) {
    throw new Error(`Supabase analytics insert failed (${res.status})`);
  }
  return true;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length'
  );
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const supaConfig = getSupabaseConfig();

  // ==========================================
  // GET: 直近のアクセス解析データを取得
  // ==========================================
  if (req.method === 'GET') {
    let logs = recentLogs;
    let storageMode = 'memory_fallback';

    if (supaConfig.enabled) {
      try {
        logs = await fetchAnalyticsFromSupabase();
        storageMode = 'supabase';
      } catch (dbErr) {
        console.warn('[ANALYTICS_SUPABASE_GET_WARNING]', dbErr.message);
      }
    }

    const totalPV = logs.length;
    const uids = new Set(logs.map(l => l.visitorId || l.ip));
    const totalUU = uids.size;

    const pageCounts = {};
    const deviceCounts = { 'iPhone (iOS)': 0, 'Android': 0, 'PC (Mac/Win)': 0, 'その他': 0 };
    const referrerCounts = { 'LINEアプリ経由': 0, 'QRコード/直接アクセス': 0, 'Web検索/その他': 0 };
    const regionCounts = {};

    logs.forEach(l => {
      const p = l.path || '/';
      pageCounts[p] = (pageCounts[p] || 0) + 1;

      const dev = l.device || detectDevice(l.userAgent || '');
      deviceCounts[dev] = (deviceCounts[dev] || 0) + 1;

      const ref = l.referrer || '';
      const ua = l.userAgent || '';
      if ((l.source || '').includes('LINE') || l.source === 'line' || /Line/i.test(ua) || ref.includes('line.me') || ref.includes('naver')) {
        referrerCounts['LINEアプリ経由']++;
      } else if ((l.source || '').includes('QR') || l.source === 'qr' || !ref || ref === 'direct' || ref.includes('kidsride.jp')) {
        referrerCounts['QRコード/直接アクセス']++;
      } else {
        referrerCounts['Web検索/その他']++;
      }

      const city = l.city || '東京都';
      const displayCity = cityMap[city] || city;
      regionCounts[displayCity] = (regionCounts[displayCity] || 0) + 1;
    });

    return res.status(200).json({
      status: 'ok',
      storage: storageMode,
      totalPV,
      totalUU,
      pageCounts,
      deviceCounts,
      referrerCounts,
      regionCounts,
      recentLogs: logs.slice(0, 100)
    });
  }

  // ==========================================
  // POST: 新規アクセスログの記録
  // ==========================================
  if (req.method === 'POST') {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});

      const rawCity = req.headers['x-vercel-ip-city'];
      const decodedVercelCity = rawCity ? decodeURIComponent(rawCity) : '';
      const city = (body.city && body.city.includes('三鷹市'))
        ? body.city
        : (decodedVercelCity ? (cityMap[decodedVercelCity] || decodedVercelCity) : (body.city || '東京都三鷹市'));
      const region = req.headers['x-vercel-ip-country-region'] || '13';
      const country = req.headers['x-vercel-ip-country'] || 'JP';
      const ip = req.headers['x-forwarded-for']
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : (req.socket?.remoteAddress || '127.0.0.1');
      const ua = req.headers['user-agent'] || body.userAgent || '';

      const logEntry = {
        id: body.id || ('ACC-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000)),
        timestamp: new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
        path: body.path || '/',
        referrer: body.referrer || 'direct',
        source: body.source || (body.referrer && body.referrer.includes('line') ? 'line' : 'direct'),
        device: body.device || detectDevice(ua),
        city: city,
        region: region,
        country: country,
        userAgent: ua,
        visitorId: body.visitorId || ip,
        ip: ip.replace(/\.\d+$/, '.***')
      };

      recentLogs.unshift(logEntry);
      if (recentLogs.length > 300) {
        recentLogs = recentLogs.slice(0, 300);
      }

      let storageMode = 'memory_fallback';
      if (supaConfig.enabled) {
        try {
          await insertAnalyticsToSupabase(logEntry);
          storageMode = 'supabase';
        } catch (dbErr) {
          console.warn('[ANALYTICS_SUPABASE_POST_WARNING]', dbErr.message);
        }
      }

      console.log('[KIDSRIDE_PAGE_VIEW]', JSON.stringify({ storage: storageMode, ...logEntry }));

      return res.status(200).json({ status: 'ok', storage: storageMode, entry: logEntry });
    } catch (err) {
      console.error('[ANALYTICS_ERROR]', err);
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method Not Allowed' });
}
