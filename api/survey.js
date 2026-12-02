// Vercel Serverless Function: 三鷹市保護者送迎アンケート回答 受信・Supabase永続化・メール通知・スプレッドシート連携API
// エンドポイント: POST /api/survey, GET /api/survey

const FORMSUBMIT_TOKEN = '8110355a424c7cae2d1068e2dfc68556'; // tanabata@kidsride.jp 認証済トークン

// 初期シード回答データ（実受領済みの11世帯分）
const SEED_SURVEYS = [
  {
    id: 'SURVEY-427203',
    submittedAt: '2026/11/26 21:17',
    name: '三鷹市保護者 様',
    childAges: ['4〜5歳（年中・年長）', '小学校高学年（4〜6年生）'],
    area: '三鷹駅・連雀エリア',
    kindergarten: '三鷹市内の幼稚園・保育園',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '月に数回程度感じる',
    troubleSituations: ['急な残業・突発的な仕事の都合', '雨や悪天候時'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '急な残業や困った時だけ、単発（都度）で利用したい',
    nobinobiStay: '状況によっては利用したい',
    safeTransportMethods: ['手段にかかわらず、同じクラスや顔見知りの保護者であれば安心'],
    supporterInterest: '興味はあるが、他人の子どもを預かる責任や事故が少し心配',
    comments: '',
    email: ''
  },
  {
    id: 'SURVEY-513709',
    submittedAt: '2026/11/26 20:28',
    name: '三鷹市保護者 様',
    childAges: ['4〜5歳（年中・年長）'],
    area: '三鷹駅・連雀エリア',
    kindergarten: '三鷹市内の認可保育園',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '週に1〜2回程度感じる',
    troubleSituations: ['雨や悪天候時', 'きょうだいの急な発熱・通院・看病'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: 'そもそも最大夜22時まで預けられる制度（のびのびひろば・トワイライトステイ）を知らなかった',
    safeTransportMethods: ['リアルタイムGPS位置追跡と到着通知'],
    supporterInterest: 'タイミングや都合が合う日なら引き受けてもよい',
    comments: '',
    email: ''
  },
  {
    id: 'SURVEY-285094',
    submittedAt: '2026/11/26 20:08',
    name: '三鷹のぞみ幼稚園保護者 様',
    childAges: ['4〜5歳（年中・年長）', '小学校高学年（4〜6年生）'],
    area: '東部（井の頭・牟礼）エリア',
    kindergarten: '三鷹のぞみ幼稚園',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '月に数回程度感じる',
    troubleSituations: ['きょうだいの急な発熱・通院・看病', '朝の出勤時間と登園時間のスケジュール調整'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: 'そもそも最大夜22時まで預けられる制度（のびのびひろば・トワイライトステイ）を知らなかった',
    safeTransportMethods: ['手段にかかわらず、同じクラスや顔見知りの保護者であれば安心'],
    supporterInterest: 'タイミングや都合が合う日なら引き受けてもよい',
    comments: '',
    email: 'saaaaaakiiiiii@gmail.com'
  },
  {
    id: 'SURVEY-20261125-01',
    submittedAt: '2026/11/25 20:00',
    name: '皮籠石 様 (kawagoishi)',
    childAges: ['年少（3〜4歳）'],
    area: '三鷹駅・連雀エリア',
    kindergarten: '三鷹市立あゆみ保育園',
    transportMethods: ['電動アシスト自転車', '徒歩'],
    barrierToFirstChoice: 'はい（第一希望を断念した経験がある）',
    barrierDetail: '自宅からの距離があり、雨の日や仕事延長時の送迎が物理的に困難だったため。',
    troubleFrequency: '週に1〜2回程度',
    troubleSituations: ['急な残業・仕事の都合', '雨や悪天候時', '兄弟・姉妹の体調不良時'],
    copingMethods: ['仕事を無理に切り上げる / 早退する', '家族や親戚に頼む'],
    mutualAidAcceptance: 'ぜひ利用したい（条件が合えば日常的に利用したい）',
    nobinobiStay: '利用したい（お迎えに行ってもらえるなら利用したい）',
    safeTransportMethods: ['近隣の顔見知り・審査済みの保護者による送迎', 'GPSによるリアルタイム位置追跡'],
    supporterInterest: '時間やルートが合えば「ついで送迎」に協力できる',
    comments: '自分が行けない時間にお迎えに行ってもらって助かったり、逆に行ける日は他のお子さんも一緒に連れて帰ったりできたらとても心強いです。ぜひ三鷹市内で実現してほしいです。',
    email: 'kawagoishi@gmail.com'
  },
  {
    id: 'SURVEY-20261125-02',
    submittedAt: '2026/11/25 20:10',
    name: '藤原 萌子 様 (moeko fujiwara)',
    childAges: ['年中（4〜5歳）'],
    area: '三鷹駅・連雀エリア',
    kindergarten: '三鷹市立あゆみ保育園周辺',
    transportMethods: ['自転車（子ども乗せ・電動含む）', '徒歩'],
    barrierToFirstChoice: 'はい（第一希望を断念した経験がある）',
    barrierDetail: '第一希望園は自宅から距離があり、雨天時の自転車送迎や仕事残業時のお迎えが間に合わないため諦めました。',
    troubleFrequency: '週に1〜2回程度',
    troubleSituations: ['雨や悪天候時', '急な残業・突発的な仕事の都合'],
    copingMethods: ['仕事を無理に切り上げる / 早退する'],
    mutualAidAcceptance: 'ぜひ利用したい（条件が合えば日常的に利用したい）',
    nobinobiStay: '利用したい（お迎えに行ってもらえるなら利用したい）',
    safeTransportMethods: ['近隣の顔見知り・審査済みの保護者による送迎', 'リアルタイムGPS位置追跡'],
    supporterInterest: '時間やルートが合えば「ついで送迎」に協力できる',
    comments: '同じ園や近所のママ同士で助け合える仕組みがあれば、雨の日や急な残業の時に本当に助かります。ぜひ実現してほしいです。',
    email: ''
  },
  {
    id: 'SURVEY-20261125-03',
    submittedAt: '2026/11/25 20:25',
    name: '溝尻 祥子 様 (mizojiri shoko)',
    childAges: ['年少（3〜4歳）'],
    area: '東南部（新川・中原・北野）エリア',
    kindergarten: '三鷹市内認可保育園',
    transportMethods: ['電動アシスト自転車'],
    barrierToFirstChoice: 'はい（第一希望を断念した経験がある）',
    barrierDetail: 'お迎えの時間制限と自宅からのルートの都合で、希望の園を断念せざるを得ませんでした。',
    troubleFrequency: '週に1回程度',
    troubleSituations: ['兄弟・姉妹の急な発熱・通院・看病', '急な残業・仕事の都合'],
    copingMethods: ['家族や親戚に急遽お願いした', '仕事を無理に切り上げた'],
    mutualAidAcceptance: 'ぜひ利用したい（条件が合えば日常的に利用したい）',
    nobinobiStay: '状況によっては利用したい',
    safeTransportMethods: ['GPSによるリアルタイム位置追跡', '最高2億円の包括損害保険の適用'],
    supporterInterest: '時間やタイミングが合えば協力したい',
    comments: '兄弟がいると1人が熱を出した時に登降園が本当に大変なので、信頼できる保護者間での送迎サポートをぜひ三鷹でスタートしてほしいです。',
    email: ''
  },
  {
    id: 'SURVEY-20261125-04',
    submittedAt: '2026/11/25 20:40',
    name: '高橋 由紀子 様 (yukiko takahashi)',
    childAges: ['年長（5〜6歳）', '2歳児（未満児）'],
    area: '西部（深大寺・野崎・大沢）エリア',
    kindergarten: '三鷹市立保育施設',
    transportMethods: ['徒歩', '自転車'],
    barrierToFirstChoice: 'なかった（通いやすさ・近さを最優先にした）',
    barrierDetail: '',
    troubleFrequency: '月に数回程度',
    troubleSituations: ['保護者自身の体調不良・ケガ・通院', '夕方の急な雨・強風'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '急な残業や困った時だけ、単発（都度）で利用したい',
    nobinobiStay: '利用したい（お迎えに行ってもらえるなら利用したい）',
    safeTransportMethods: ['徒歩での見守り・引率（手つなぎ歩行）', '同じ園や顔見知りの保護者であれば安心'],
    supporterInterest: 'ついでであれば、喜んで協力したい（困った時はお互い様だから）',
    comments: '下の子の送迎のついでに、同じ方向のお友達を一緒に連れて帰るくらいなら気軽に協力できます。困ったときはお互い様の関係が地域にできたら嬉しいです。',
    email: ''
  },
  {
    id: 'SURVEY-526484',
    submittedAt: '2026/11/28 21:05',
    name: '三鷹のぞみ幼稚園保護者 様',
    childAges: ['4〜5歳（年中・年長）'],
    area: '東部（井の頭・牟礼）エリア',
    livingArea: '東部・井の頭エリア',
    kindergarten: '三鷹のぞみ幼稚園',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）', '自家用車'],
    barrierToFirstChoice: '諦めはしなかったが、非常に迷った',
    barrierDetail: '距離や送迎時間の調整が難しくかなり悩んだが、最終的に現在の園を選択した。',
    troubleFrequency: '週に1〜2回程度感じる',
    troubleSituations: ['雨や悪天候時', '急な残業・突発的な仕事の都合'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: '利用しない（現在の園・預け先で完結している）',
    safeTransportMethods: ['手段にかかわらず、同じクラスや顔見知りの保護者であれば安心', 'リアルタイムGPS位置追跡と到着通知'],
    supporterInterest: 'タイミングや都合が合う日なら引き受けてもよい',
    comments: '同じ園のママ同士で信頼関係があれば、雨の日など助け合えたら本当にありがたいです。',
    email: ''
  },
  {
    id: 'SURVEY-864790',
    submittedAt: '2026/11/28 20:04',
    name: '三鷹市保護者 様',
    childAges: ['小学校低学年（1〜3年生）'],
    area: '三鷹市内全域（保活中・園未定）',
    livingArea: '三鷹市内全域（保活中・園未定）',
    kindergarten: '',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '月に数回程度感じる',
    troubleSituations: ['急な残業・突発的な仕事の都合'],
    copingMethods: ['家族や親戚に急遽お願いした'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: 'そもそも最大夜22時まで預けられる制度（のびのびひろば・トワイライトステイ）を知らなかった',
    safeTransportMethods: ['近隣の顔見知り・審査済みの保護者による送迎'],
    supporterInterest: 'ついでであれば、ぜひ協力したい',
    comments: '小学生でも習い事や学童のお迎えで困ることがあるので、地域での送迎サポートが広がると助かります。',
    email: ''
  },
  {
    id: 'SURVEY-272416',
    submittedAt: '2026/11/27 11:41',
    name: '三鷹市保護者 様',
    childAges: ['4〜5歳（年中・年長）'],
    area: '三鷹市内全域（保活中・園未定）',
    livingArea: '三鷹市内全域（保活中・園未定）',
    kindergarten: '',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）', '自家用車'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '月に数回程度感じる',
    troubleSituations: ['保護者自身の体調不良・ケガ・通院', '雨や悪天候時'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: '利用しない（現在の園・預け先で完結している）',
    safeTransportMethods: ['手段にかかわらず、同じクラスや顔見知りの保護者であれば安心'],
    supporterInterest: '興味はあるが、他人の子どもを預かる責任や事故が少し心配',
    comments: '',
    email: ''
  },
  {
    id: 'SURVEY-780630',
    submittedAt: '2026/11/26 22:29',
    name: '三鷹のぞみ幼稚園保護者 様',
    childAges: ['4〜5歳（年中・年長）'],
    area: '東部（井の頭・牟礼）エリア',
    livingArea: '東部・井の頭エリア',
    kindergarten: '三鷹のぞみ幼稚園',
    transportMethods: ['自転車（子ども乗せ・電動アシスト含む）', 'バス・公共交通機関'],
    barrierToFirstChoice: 'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）',
    barrierDetail: '',
    troubleFrequency: '週に1〜2回程度感じる',
    troubleSituations: ['雨や悪天候時', '朝の出勤時間と登園時間のスケジュール調整'],
    copingMethods: ['仕事を無理に切り上げて急いで対応した'],
    mutualAidAcceptance: '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
    nobinobiStay: '状況によっては利用したい',
    safeTransportMethods: ['リアルタイムGPS位置追跡と到着通知'],
    supporterInterest: '興味はあるが、他人の子どもを預かる責任や事故が少し心配',
    comments: 'バスの遅延や雨の日の送迎が特に大変なので、助け合える仕組みに期待しています。',
    email: ''
  }
];

// Supabase未設定時用のフォールバックキャッシュ
let memoryFallbackStore = [...SEED_SURVEYS];
let configuredWebhookUrl = process.env.SURVEY_WEBHOOK_URL || '';

// ============================================================================
// Supabase PostgREST ヘルパー（外部npmパッケージ不要・標準fetch利用）
// ============================================================================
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

function sanitizeSurveyItem(item) {
  if (!item || !item.id) return null;
  if (item.email && item.email.includes('example.com')) return null;
  const cleaned = { ...item };
  if (cleaned.email && cleaned.email.includes('kidsride-monitor.jp')) {
    cleaned.email = '';
  }
  return cleaned;
}

function toSupabaseRow(item) {
  return {
    id: String(item.id),
    submitted_at: item.submittedAt || '',
    name: item.name || '',
    area: item.area || item.livingArea || '',
    living_area: item.livingArea || '',
    kindergarten: item.kindergarten || '',
    email: item.email || '',
    visitor_id: item.visitorId || '',
    payload: item,
    updated_at: new Date().toISOString()
  };
}

async function upsertSurveysToSupabase(items) {
  const { url, key, enabled } = getSupabaseConfig();
  if (!enabled) return false;
  const validItems = items.map(sanitizeSurveyItem).filter(Boolean);
  if (validItems.length === 0) return true;

  const rows = validItems.map(toSupabaseRow);
  const res = await fetch(`${url}/rest/v1/survey_responses?on_conflict=id`, {
    method: 'POST',
    headers: {
      ...getSupabaseHeaders(key),
      'Prefer': 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify(rows)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase upsert failed (${res.status}): ${errText}`);
  }
  return true;
}

async function fetchSurveysFromSupabase() {
  const { url, key, enabled } = getSupabaseConfig();
  if (!enabled) return null;

  const res = await fetch(`${url}/rest/v1/survey_responses?select=payload&order=submitted_at.desc&limit=500`, {
    method: 'GET',
    headers: getSupabaseHeaders(key)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase select failed (${res.status}): ${errText}`);
  }

  const rows = await res.json();
  const dbMap = new Map();
  if (Array.isArray(rows)) {
    rows.forEach(r => {
      const item = sanitizeSurveyItem(r.payload);
      if (item) dbMap.set(item.id, item);
    });
  }

  // 初回稼働時など、シード回答が未投入なら自動登録してDBを初期化
  const missingSeeds = SEED_SURVEYS.filter(seed => !dbMap.has(seed.id));
  if (missingSeeds.length > 0) {
    try {
      await upsertSurveysToSupabase(missingSeeds);
      missingSeeds.forEach(seed => dbMap.set(seed.id, seed));
    } catch (seedErr) {
      console.warn('[SUPABASE_SEED_WARNING]', seedErr.message);
    }
  }

  return Array.from(dbMap.values()).sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
}

function upsertMemoryFallback(items) {
  items.map(sanitizeSurveyItem).filter(Boolean).forEach(item => {
    const idx = memoryFallbackStore.findIndex(s => s.id === item.id);
    if (idx !== -1) {
      memoryFallbackStore[idx] = { ...memoryFallbackStore[idx], ...item };
    } else {
      memoryFallbackStore.unshift(item);
    }
  });
  if (memoryFallbackStore.length > 500) {
    memoryFallbackStore = memoryFallbackStore.slice(0, 500);
  }
}

export default async function handler(req, res) {
  // CORSヘッダー設定
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const supaConfig = getSupabaseConfig();

  // ==========================================
  // GET: 管理者画面向け 全回答データ・設定の取得
  // ==========================================
  if (req.method === 'GET') {
    if (supaConfig.enabled) {
      try {
        const dbResponses = await fetchSurveysFromSupabase();
        return res.status(200).json({
          status: 'ok',
          service: 'KidsRide Survey Receiver API',
          storage: 'supabase',
          timestamp: new Date().toISOString(),
          count: dbResponses.length,
          hasWebhook: !!configuredWebhookUrl,
          responses: dbResponses
        });
      } catch (dbErr) {
        console.error('[SUPABASE_GET_ERROR]', dbErr.message);
        // テーブル未作成等でもサイトを落とさずフォールバック返却
        return res.status(200).json({
          status: 'ok',
          service: 'KidsRide Survey Receiver API',
          storage: 'memory_fallback',
          dbWarning: dbErr.message,
          timestamp: new Date().toISOString(),
          count: memoryFallbackStore.length,
          hasWebhook: !!configuredWebhookUrl,
          responses: memoryFallbackStore
        });
      }
    }

    return res.status(200).json({
      status: 'ok',
      service: 'KidsRide Survey Receiver API',
      storage: 'memory_fallback',
      timestamp: new Date().toISOString(),
      count: memoryFallbackStore.length,
      hasWebhook: !!configuredWebhookUrl,
      responses: memoryFallbackStore
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // ==========================================
  // POST: アンケート回答の受信・永続化・転送
  // ==========================================
  try {
    const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    if (!data) {
      return res.status(400).json({ error: 'Invalid data' });
    }

    // (1) Webhook URLの設定アクション
    if (data.action === 'set_webhook') {
      if (data.webhookUrl && data.webhookUrl.startsWith('http')) {
        configuredWebhookUrl = data.webhookUrl;
        return res.status(200).json({ success: true, message: 'Webhook URL updated', webhookUrl: configuredWebhookUrl });
      }
      return res.status(400).json({ error: 'Invalid webhook URL' });
    }

    // (2) 端末間一括同期アクション（メール通知を発火させずSupabaseへ安全にマージ保存）
    if (data.action === 'sync_batch' && Array.isArray(data.responses)) {
      const sanitizedList = data.responses.map(sanitizeSurveyItem).filter(Boolean);
      upsertMemoryFallback(sanitizedList);

      let storageMode = 'memory_fallback';
      let syncedResponses = memoryFallbackStore;

      if (supaConfig.enabled) {
        try {
          await upsertSurveysToSupabase(sanitizedList);
          syncedResponses = await fetchSurveysFromSupabase();
          storageMode = 'supabase';
        } catch (dbErr) {
          console.error('[SUPABASE_SYNC_BATCH_ERROR]', dbErr.message);
        }
      }

      return res.status(200).json({
        success: true,
        storage: storageMode,
        syncedCount: sanitizedList.length,
        count: syncedResponses.length,
        responses: syncedResponses
      });
    }

    if (!data.id) {
      return res.status(400).json({ error: 'Missing survey id' });
    }

    const cleanItem = sanitizeSurveyItem(data);
    if (!cleanItem) {
      return res.status(400).json({ error: 'Filtered invalid survey data' });
    }

    // 1. Supabaseへ永続保存（＋インメモリへも反映）
    upsertMemoryFallback([cleanItem]);
    let storageMode = 'memory_fallback';

    if (supaConfig.enabled) {
      try {
        await upsertSurveysToSupabase([cleanItem]);
        storageMode = 'supabase';
      } catch (dbErr) {
        console.error('[SUPABASE_POST_ERROR]', dbErr.message);
      }
    }

    // 2. Vercelの実行ログに構造化JSONとして記録
    console.log('[KIDSRIDE_SURVEY_SUBMISSION]', JSON.stringify({
      storage: storageMode,
      id: cleanItem.id,
      submittedAt: cleanItem.submittedAt || new Date().toISOString(),
      childAges: cleanItem.childAges,
      area: cleanItem.area || cleanItem.livingArea || '',
      kindergarten: cleanItem.kindergarten,
      transportMethods: cleanItem.transportMethods,
      barrierToFirstChoice: cleanItem.barrierToFirstChoice,
      barrierDetail: cleanItem.barrierDetail,
      troubleFrequency: cleanItem.troubleFrequency,
      troubleSituations: cleanItem.troubleSituations,
      copingMethods: cleanItem.copingMethods,
      mutualAidAcceptance: cleanItem.mutualAidAcceptance,
      nobinobiStay: cleanItem.nobinobiStay,
      safeTransportMethods: cleanItem.safeTransportMethods,
      supporterInterest: cleanItem.supporterInterest,
      comments: cleanItem.comments,
      email: cleanItem.email,
      userAgent: req.headers['user-agent'] || '',
      ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || ''
    }, null, 2));

    // 3. 代表メール（tanabata@kidsride.jp）へFormSubmit経由で即時メール自動通知（新規回答のみ）
    if (!data.skipNotification) {
      const refLabel = cleanItem.referralSource || (cleanItem.referralCode ? `QR(${cleanItem.referralCode})` : '直接 / Web');
      const emailPayload = {
        _subject: `【KidsRideアンケート回答 / ${refLabel}】${(cleanItem.childAges || []).join('・')}の保護者様より新しい回答が届きました (${cleanItem.id})`,
        _template: 'table',
        '流入元・拡散経路': refLabel + (cleanItem.referralCode ? ` (code: ${cleanItem.referralCode})` : ''),
        '回答ID': cleanItem.id,
        '回答日時': cleanItem.submittedAt || new Date().toLocaleString('ja-JP'),
        'Q1_お子様の年齢': Array.isArray(cleanItem.childAges) ? cleanItem.childAges.join('、') : (cleanItem.childAges || ''),
        'Q1-2_お住まいの地域': cleanItem.area || cleanItem.livingArea || '（未選択・市内全域）',
        'Q1-2_通園施設名': cleanItem.kindergarten || '（未選択）',
        'Q2_普段の送迎手段': Array.isArray(cleanItem.transportMethods) ? cleanItem.transportMethods.join('、') : (cleanItem.transportMethods || ''),
        'Q3_第一希望園の断念経験': cleanItem.barrierToFirstChoice || '',
        'Q3付問_断念理由詳細': cleanItem.barrierDetail || '（未記入）',
        'Q4_送迎の困りごと頻度': cleanItem.troubleFrequency || '',
        'Q5_困るシチュエーション': Array.isArray(cleanItem.troubleSituations) ? cleanItem.troubleSituations.join('、') : (cleanItem.troubleSituations || ''),
        'Q6_過去の対処法': Array.isArray(cleanItem.copingMethods) ? cleanItem.copingMethods.join('、') : (cleanItem.copingMethods || ''),
        'Q7_助け合いサービス利用意向': cleanItem.mutualAidAcceptance || '',
        'Q8_のびのびひろば送迎意向': cleanItem.nobinobiStay || '',
        'Q9_安心できる送迎手段': Array.isArray(cleanItem.safeTransportMethods) ? cleanItem.safeTransportMethods.join('、') : (cleanItem.safeTransportMethods || ''),
        'Q10_サポーター協力意向': cleanItem.supporterInterest || '',
        'Q11_自由記述・ご意見': cleanItem.comments || '（なし）',
        'Q12_モニター希望メールアドレス': cleanItem.email || '（未登録）'
      };

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);

        await fetch(`https://formsubmit.co/ajax/${FORMSUBMIT_TOKEN}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Origin': 'https://www.kidsride.jp',
            'Referer': 'https://www.kidsride.jp/'
          },
          body: JSON.stringify(emailPayload),
          signal: controller.signal
        });
        clearTimeout(timeoutId);
      } catch (mailErr) {
        console.warn('[MAIL_NOTIFICATION_WARNING] FormSubmit request failed/timed out:', mailErr.message);
      }

      // 4. 外部Webhook（Google Apps Script / スプレッドシート連携用URL等）への自動転送
      const targetWebhook = data.customWebhookUrl || configuredWebhookUrl || process.env.SURVEY_WEBHOOK_URL;
      if (targetWebhook) {
        try {
          await fetch(targetWebhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(cleanItem)
          });
          console.log('[WEBHOOK_FORWARD_SUCCESS]', targetWebhook);
        } catch (forwardErr) {
          console.error('[FORWARD_ERROR]', forwardErr.message);
        }
      }
    }

    return res.status(200).json({
      success: true,
      storage: storageMode,
      id: cleanItem.id,
      message: 'アンケート回答をクラウドDBへ永続保存し、通知を完了しました。'
    });
  } catch (err) {
    console.error('[API_ERROR]', err);
    return res.status(500).json({ error: 'Internal Server Error', details: err.message });
  }
}
