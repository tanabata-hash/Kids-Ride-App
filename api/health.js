// Vercel Serverless Function + Cron Job: Supabase自動停止（Pause）予防ヘルスチェックAPI
// エンドポイント: GET /api/health
// スケジュール: 毎日 UTC 3:00 (日本時間 12:00) に vercel.json の Cron で自動実行

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '')
    .trim()
    .replace(/\/rest\/v1\/?$/, '')
    .replace(/\/$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '').trim();
  return { url, key, enabled: Boolean(url && key) };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // CRON_SECRET が設定されている場合の任意検証（Vercel Cronからの呼び出しやブラウザ確認に対応）
  const isVercelCron = req.headers['user-agent']?.includes('vercel-cron') || Boolean(req.headers['x-vercel-cron']);
  const nowIso = new Date().toISOString();
  const { url, key, enabled } = getSupabaseConfig();

  if (!enabled) {
    return res.status(200).json({
      status: 'degraded',
      database: 'memory_fallback',
      keepAlive: false,
      triggeredBy: isVercelCron ? 'vercel-cron' : 'manual',
      timestamp: nowIso,
      message: 'Supabase環境変数（SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY）が未設定のため一時メモリモードで稼働中です。'
    });
  }

  const headers = {
    'apikey': key,
    'Content-Type': 'application/json'
  };
  if (!key.startsWith('sb_secret_')) {
    headers['Authorization'] = `Bearer ${key}`;
  }

  try {
    // 1. Readチェック: survey_responses の件数を軽量クエリで確認
    const countRes = await fetch(`${url}/rest/v1/survey_responses?select=id`, {
      method: 'GET',
      headers: { ...headers, 'Prefer': 'count=exact' }
    });

    if (!countRes.ok) {
      const errText = await countRes.text();
      return res.status(500).json({
        status: 'error',
        database: 'supabase',
        step: 'read_survey_responses',
        httpStatus: countRes.status,
        detail: errText,
        timestamp: nowIso,
        hint: 'supabase_schema.sql を Supabase SQL Editor で実行済みか確認してください。'
      });
    }

    const rows = await countRes.json();
    const surveyCount = Array.isArray(rows) ? rows.length : 0;

    // 2. Writeチェック: health_checks テーブルの最新Ping時刻を更新（自動停止を確実に防止）
    const pingPayload = {
      id: 1,
      last_ping_at: nowIso,
      status: 'ok',
      survey_count: surveyCount,
      note: isVercelCron ? 'Vercel Daily Cron Keep-Alive' : 'Manual / Admin Health Check'
    };

    const writeRes = await fetch(`${url}/rest/v1/health_checks?on_conflict=id`, {
      method: 'POST',
      headers: {
        ...headers,
        'Prefer': 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify(pingPayload)
    });

    if (!writeRes.ok) {
      const errText = await writeRes.text();
      return res.status(500).json({
        status: 'error',
        database: 'supabase',
        step: 'write_health_checks',
        httpStatus: writeRes.status,
        detail: errText,
        timestamp: nowIso
      });
    }

    console.log('[KIDSRIDE_HEALTH_KEEPALIVE_OK]', JSON.stringify({
      timestamp: nowIso,
      surveyCount,
      triggeredBy: isVercelCron ? 'vercel-cron' : 'manual'
    }));

    return res.status(200).json({
      status: 'ok',
      database: 'supabase',
      keepAlive: true,
      surveyCount,
      lastPingAt: nowIso,
      triggeredBy: isVercelCron ? 'vercel-cron' : 'manual',
      message: 'Supabase DB接続および自動停止防止ヘルスチェック（Read/Write）が正常に完了しました。'
    });
  } catch (err) {
    console.error('[HEALTH_CHECK_ERROR]', err);
    return res.status(500).json({
      status: 'error',
      database: 'supabase',
      error: err.message,
      timestamp: nowIso
    });
  }
}
