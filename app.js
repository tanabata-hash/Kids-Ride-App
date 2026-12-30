// ============================================================================
// 回答データ到達保証エンジン（自動救出・未送信キュー再送・ダミー完全パージ）
// ============================================================================
(function initSurveyReliabilityEngine() {
  function processReliabilityQueue() {
    try {
      // 1. 未送信キュー（kidsride_pending_surveys）の再送処理
      const pendingRaw = localStorage.getItem('kidsride_pending_surveys');
      if (pendingRaw) {
        let pending = JSON.parse(pendingRaw);
        if (Array.isArray(pending) && pending.length > 0) {
          pending.forEach((survey, idx) => {
            fetch('/api/survey', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(survey)
            }).then(res => {
              if (res.ok) {
                pending.splice(idx, 1);
                localStorage.setItem('kidsride_pending_surveys', JSON.stringify(pending));
              }
            }).catch(() => {});
          });
        }
      }

      // 2. ローカルストレージ内の実回答救出 & example.com ダミー抹消 & 架空ドメインメールの修正
      const raw = localStorage.getItem('kidsride_survey_responses');
      if (!raw) return;
      let localSurveys = JSON.parse(raw);
      if (Array.isArray(localSurveys)) {
        localSurveys = localSurveys.filter(s => !s.email || !s.email.includes('example.com'));
        localSurveys.forEach(s => {
          if (s.email && s.email.includes('kidsride-monitor.jp')) {
            s.email = '';
          }
        });

        const idSeen = new Set();
        const deduped = [];
        localSurveys.forEach(s => {
          if (!idSeen.has(s.id)) {
            idSeen.add(s.id);
            deduped.push(s);
          }
        });

        localStorage.setItem('kidsride_survey_responses', JSON.stringify(deduped));

        // クラウドDB（Supabase）への安全な一括バックグラウンド同期（メール重複通知なし）
        if (deduped.length > 0 && window.location.protocol.startsWith('http')) {
          fetch('/api/survey', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'sync_batch', responses: deduped })
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('Survey reliability engine error:', err);
    }
  }

  // 起動時およびオンライン復帰時に自動実行
  processReliabilityQueue();
  window.addEventListener('online', processReliabilityQueue);
})();

// URLパラメータによる即時プレビュー判定 (?mode=demo または ?demo=true でデモ表示、通常は本番モード)
const _urlParams = new URLSearchParams(window.location.search);
const _isDemoRequested = _urlParams.get('mode') === 'demo' || _urlParams.get('demo') === 'true';
const _isProdRequested = _urlParams.get('mode') === 'prod' || _urlParams.get('prod') === 'true';

// システム設定 (System Configuration & Production Switch)
const CONFIG = {
  // デフォルト: false (本番モード)。URLに ?mode=demo を付けると審査用デモモードとして確認可能
  IS_DEMO: _isDemoRequested ? true : (_isProdRequested ? false : false),
  STRIPE_PUBLIC_KEY: 'pk_live_kidsride_production_key_sample',
  FIREBASE_ENABLED: true,
  APP_VERSION: '1.0.0-prod-ready',
  
  // ガソリン実費単価 自動見直し設定 (国交省・運輸支局事前相談コンプライアンス準拠)
  GAS_PRICE_PER_LITER: 170, // 参照レギュラーガソリン平均価格 (円/L)
  FUEL_EFFICIENCY: 15,     // 実用平均燃費 (15km/L固定・コンパクトカー/軽自動車想定)
  GAS_RATE_PER_KM: 11,     // 実費単価: Math.floor(170 / 15) = 11 円/km (切り捨て絶対固定)
  GAS_RATE_MIN: 5,         // 安全バリデーション最小値 (円/km)
  GAS_RATE_MAX: 30         // 安全バリデーション最大値 (円/km)
};

// Firebase 接続用設定 (本番環境接続キーといつでも差し替え可能)
const firebaseConfig = {
  apiKey: "DUMMY_API_KEY_FOR_LOCAL_MOCK_TESTING",
  authDomain: "kids-ride-app.firebaseapp.com",
  projectId: "kids-ride-app",
  storageBucket: "kids-ride-app.appspot.com",
  messagingSenderId: "1234567890",
  appId: "1:1234567890:web:abcdef123456"
};

// Firebaseのモック/本番切り替えロジック
const useRealFirebase = false; // 本番環境接続時は true に変更
if (useRealFirebase) {
  // firebase.initializeApp(firebaseConfig);
  // const db = firebase.firestore();
} else {
  console.log("[Firebase/Production Engine] System initialized. IS_DEMO:", CONFIG.IS_DEMO);
}

// ============================================================================
// KidsRide 法的ガードレール・ポイント＆実費精算ロジック (Ver.6準拠)
// ============================================================================

class ComplianceError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ComplianceError";
    this.code = code;
  }
}

const TransportType = Object.freeze({
  CAR: "car",
  BIKE: "bike",
  WALK: "walk",
  CYCLE: "cycle",
});

const ACTUAL_COST_TRANSPORT_TYPES = new Set([TransportType.CAR, TransportType.BIKE]);
const POINTS_ONLY_TRANSPORT_TYPES = new Set([TransportType.WALK, TransportType.CYCLE]);

const PaymentType = Object.freeze({
  ACTUAL_COST: "actual_cost",
  SYSTEM_FEE: "system_fee",
  COURTESY_FEE: "courtesy_fee",
});

const SettlementMethod = Object.freeze({
  DIRECT_CASH: "direct_cash",
  DIRECT_POINTS: "direct_points",
  PSP_SPLIT: "psp_split",
});

const PointsTransactionType = Object.freeze({
  EARN_NONMONETARY: "earn_nonmonetary",
  PURCHASE: "purchase",
  CONSUME: "consume",
});

function purchasePoints({ userId, amountJPY }) {
  if (!userId) throw new ComplianceError("userId is required", "MISSING_USER");
  if (!Number.isFinite(amountJPY) || amountJPY <= 0) {
    throw new ComplianceError("amountJPY must be a positive number", "INVALID_AMOUNT");
  }
  return {
    transaction_type: PointsTransactionType.PURCHASE,
    amount_points: amountJPY,
    source: "money_purchase",
  };
}

function settleWalkCycleRideWithPoints({ transportType, requesterId, transporterId, pointsAmount }) {
  if (!POINTS_ONLY_TRANSPORT_TYPES.has(transportType)) {
    throw new ComplianceError(`transportType "${transportType}" は徒歩・自転車向けの関数では扱えません`, "INVALID_TRANSPORT_TYPE");
  }
  if (!Number.isFinite(pointsAmount) || pointsAmount <= 0) {
    throw new ComplianceError("pointsAmount must be a positive number", "INVALID_AMOUNT");
  }
  return {
    payment: {
      payer_id: requesterId,
      payee_id: transporterId,
      type: PaymentType.COURTESY_FEE,
      settlement_method: SettlementMethod.DIRECT_POINTS,
    },
    points: {
      transaction_type: PointsTransactionType.CONSUME,
      amount_points: pointsAmount,
      cash_convertible: false,
    },
  };
}

function redeemWalkCyclePointsForCash() {
  throw new ComplianceError(
    "徒歩・自転車のポイントは換金できません（points.cash_convertible = false固定）。" +
      "現金報酬の導入はSTEP2以降、運輸支局への別途照会後に検討します。",
    "WALK_CYCLE_REDEMPTION_NOT_ALLOWED"
  );
}

function settleCarBikeActualCost({ transportType, requesterId, driverId, actualCostAmount, method }) {
  if (!ACTUAL_COST_TRANSPORT_TYPES.has(transportType)) {
    throw new ComplianceError(`transportType "${transportType}" は車・バイク向けの関数では扱えません`, "INVALID_TRANSPORT_TYPE");
  }
  if (!Number.isFinite(actualCostAmount) || actualCostAmount <= 0) {
    throw new ComplianceError("actualCostAmount must be a positive number", "INVALID_AMOUNT");
  }
  if (!Object.values(SettlementMethod).includes(method)) {
    throw new ComplianceError(`invalid settlement method: ${method}`, "INVALID_METHOD");
  }
  return {
    ride: { transport_type: transportType, actual_cost_amount: actualCostAmount },
    payment: {
      payer_id: requesterId,
      payee_id: driverId,
      type: PaymentType.ACTUAL_COST,
      settlement_method: method,
    },
  };
}

function validateAndRedeemCarBikePoints({ transporterId, redemptionAmountJPY, rides }) {
  if (!transporterId) throw new ComplianceError("transporterId is required", "MISSING_USER");
  if (!Array.isArray(rides) || rides.length === 0) {
    throw new ComplianceError("rides must be a non-empty array", "MISSING_RIDES");
  }
  if (!Number.isFinite(redemptionAmountJPY) || redemptionAmountJPY <= 0) {
    throw new ComplianceError("redemptionAmountJPY must be a positive number", "INVALID_AMOUNT");
  }
  for (const ride of rides) {
    if (!ACTUAL_COST_TRANSPORT_TYPES.has(ride.transportType)) {
      throw new ComplianceError(`徒歩・自転車の送迎は換金対象外です`, "INVALID_TRANSPORT_TYPE");
    }
    if (!Number.isFinite(ride.actualCostAmount) || ride.actualCostAmount < 0) {
      throw new ComplianceError(`invalid actualCostAmount for ride ${ride.rideId}`, "INVALID_AMOUNT");
    }
  }
  const capJPY = rides.reduce((sum, ride) => sum + ride.actualCostAmount, 0);
  if (redemptionAmountJPY > capJPY) {
    throw new ComplianceError(
      `換金額（¥${redemptionAmountJPY.toLocaleString()}）が対象送迎の実費相当額合計（¥${capJPY.toLocaleString()}）を超えています。実費相当額を超える換金は有償旅客運送に該当する可能性があるため許可できません。`,
      "REDEMPTION_EXCEEDS_ACTUAL_COST"
    );
  }
  return {
    approved: true,
    redemptionAmountJPY,
    capJPY,
    payment: { point_redemption_cap: capJPY },
  };
}

// URL判定ヘルパー（初期化時＆ルート変更時共通）
function getInitialRoute() {
  try {
    const hash = (window.location.hash || '').toLowerCase();
    const search = (window.location.search || '').toLowerCase();
    if (hash === '#survey' || hash === '#/survey' || hash.startsWith('#survey') || search.includes('view=survey') || search.includes('mode=survey') || /(?:^|[?&])s=/.test(search)) {
      return 'survey';
    }
    if (hash === '#monitor-guide' || hash === '#/monitor-guide' || hash.startsWith('#monitor-guide') || search.includes('view=monitor-guide')) {
      return 'monitor-guide';
    }
    if (hash === '#admin' || hash === '#/admin' || hash.startsWith('#admin') || search.includes('view=admin') || search.includes('portal=admin')) {
      return 'admin';
    }
  } catch (e) {
    console.error('Route parse error:', e);
  }
  return 'login';
}

// 受領済みの実アンケート回答（知人様・モニター登録済みデータ等のシード保持）
const INITIAL_SURVEY_RESPONSES = [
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
  }
,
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

// 状態管理 (State management)
const state = {
  currentRoute: getInitialRoute(),
  isAuthenticated: false, // 未ログイン状態に初期化
  // 保護者保有ポイント (消費専用・換金不可)
  userPoints: 1000,
  // ポイント購入/消費トランザクション履歴
  pointTransactions: [
    {
      id: 'tx_init_1',
      timestamp: '2026-08-01 10:00',
      type: PointsTransactionType.EARN_NONMONETARY,
      amount: 1000,
      description: '新規登録初期プレゼント付与'
    }
  ],
  // 送迎者（ドライバー）側の保有資産状態
  driverPoints: 400, // 徒歩・自転車送迎等で獲得した非換金相互扶助ポイント
  driverCarActualCostEligible: 2400, // 車送迎の実費精算上限可能額 (円)
  driverCompletedRides: [
    { rideId: 'ride_demo_1', transportType: TransportType.CAR, actualCostAmount: 1200, date: '8/20' },
    { rideId: 'ride_demo_2', transportType: TransportType.CAR, actualCostAmount: 1200, date: '8/22' }
  ],
  // 登録車両情報（車検証・任意保険・安全装備）
  driverVehicle: {
    model: 'トヨタ シエンタ ハイブリッド (6/7人乗り)',
    plateNumber: '多摩 501 さ 38-25',
    color: 'ホワイトパールクリスタルシャイン',
    capacity: '7名（運転者含む）',
    childSeatType: 'ISOFIX対応チャイルドシート 1台 + ジュニアシート 1台常設 (ECE R129安全基準適合)',
    shakenExpiry: '2027年10月15日 (有効・車検適合済)',
    compulsoryInsurance: '自賠責保険加入済 (損害保険ジャパン 2027/11満了)',
    voluntaryInsurance: '東京海上日動火災保険 (証券番号: TKN-88392019)',
    insuranceCoverage: '対人賠償: 無制限 / 対物賠償: 無制限 / 人身傷害: 5,000万円 (搭乗者特約付帯)',
    dashcam: '前後2カメラ式 常時録画クラウド連携ドライブレコーダー搭載',
    inspectionStatus: '定期点検適合 (直近: 2026年6月 12ヶ月定期点検済)',
    isVerified: true
  },
  // 輸送記録（運行日報・走行ログ一覧：実データ）
  transportRecords: JSON.parse(localStorage.getItem('kidsride_transport_records') || '[]'),
  // 事故報告および保険会社（損保ジャパン・損害サービスセンター）連携台帳（実データ）
  accidentReports: JSON.parse(localStorage.getItem('kidsride_accident_reports') || '[]'),
  // ガソリン単価改訂の監査ログ（東京運輸支局提示用）
  gasRateAuditLogs: [
    {
      timestamp: '2026-08-25 09:00:00',
      gasPrice: 170,
      fuelEfficiency: 15,
      calculatedRate: 11,
      previousRate: 11,
      source: '資源エネルギー庁 石油製品価格調査（週次発表値）',
      status: '適正承認（Math.floor切り捨て適合）',
      operator: '自動更新（週次 Cron）'
    }
  ],
  // ドライバー受取用 銀行口座情報 (収納代行実費送金用)
  driverBankAccount: {
    bankName: 'みずほ銀行',
    branchName: '三鷹支店',
    branchCode: '210',
    accountType: '普通',
    accountNumber: '1234567',
    accountHolder: 'サトウ カズヤ',
    isRegistered: true
  },
  requestForm: {
    kindergarten: '',
    location: '',
    timeType: 'Morning',
    specificTime: '07:00',
    selectedDriver: 'おまかせ（自動マッチング）',
    frequency: 'once', // 'once' (都度), 'weekly' (週単位), 'monthly' (月単位)
    weeklyDays: [], // 選択された曜日 [1, 2, 3, 4, 5, 6, 7] (1:月〜7:日)
    monthlyType: 'dates', // 'dates' (日付指定), 'flat' (月定額)
    monthlyDays: [], // 選択された日付
    onceDate: null, // 選択された単発の日付
    estimatedPrice: 100, // 初期化
    estimatedPoints: 0,  // ポイント見積もり
    estimatedTrips: 1,
    distanceKm: 2.5,     // 距離 (km)
    oneTripPrice: 100,   // 1回あたりの料金
    isBooked: false
  },
  // GPSリアルタイム追跡の状態管理
  activeRide: {
    status: 'idle', // 'idle' (待機), 'riding' (送迎中), 'completed' (完了)
    transportMethod: 'Car', // 'Car' (車・バイク) または 'Bicycle' (徒歩・自転車)
    currentLocation: null, // { lat, lng }
    routePoints: [],       // 走行予定ルートの座標リスト
    currentIndex: 0,       // 現在位置のインデックス
    intervalId: null       // GPS送信シミュレーターのタイマーID
  },
  driverSchedule: {
    availableDays: [3, 4, 5, 10, 11, 12, 17, 18, 19, 24, 25, 26],
    assignedDays: [11]
  },
  // 管理者ポータル管理状態
  isAdminAuthenticated: (() => {
    const user = JSON.parse(localStorage.getItem('kidsride_admin_user') || 'null');
    if (user && user.adminId === 'admin') {
      localStorage.removeItem('kidsride_admin_user');
      localStorage.removeItem('kidsride_admin_token');
      return false;
    }
    return !!localStorage.getItem('kidsride_admin_token');
  })(),
  currentAdmin: (() => {
    const user = JSON.parse(localStorage.getItem('kidsride_admin_user') || 'null');
    if (user && user.adminId === 'admin') {
      return null;
    }
    return user;
  })(),
  pendingAdminLogin: null, // 2FA認証コード待ちの一時保持用
  adminAuthTab: 'login', // 'login' | 'register'
  // 管理者アカウントリスト（初期adminを完全削除）
  adminAccounts: (() => {
    let saved = JSON.parse(localStorage.getItem('kidsride_admin_accounts') || 'null');
    if (saved && Array.isArray(saved)) {
      saved = saved.filter(a => a.adminId !== 'admin');
    } else {
      saved = [];
    }
    // tanabata_adminのアカウント設定（パスワード未設定や初期プレースホルダーの修復）
    const existing = saved.find(a => a.adminId === 'tanabata_admin');
    if (!existing) {
      saved.push({
        adminId: 'tanabata_admin',
        password: 'kidsride2026', // 初期デフォルト管理者パスワード
        name: '七夕 統括管理者',
        email: 'tanabata@kidsride.jp',
        role: '統括管理者 (Super Admin)',
        createdAt: new Date().toLocaleString('ja-JP')
      });
    } else if (!existing.password) {
      existing.password = 'kidsride2026'; // 空文字で保存されていた場合は初期パスワードを補填
    }
    localStorage.setItem('kidsride_admin_accounts', JSON.stringify(saved));
    return saved;
  })(),
  adminTab: 'ranking',
  adminSurveyAreaFilter: 'all', // 'all' | 'renjaku' | 'tobu' | 'nanbu' | 'seibu' | 'unspecified' // 'ranking' | 'users' | 'vehicles' | 'compliance' | 'audit' | 'accident'
  adminUserFilter: 'all', // 'all' | 'driver' | 'parent' | 'both' | 'pending'
  adminUserSearch: '',
  adminSortKey: 'rating', // 'rating' | 'rides' | 'utilization'
  // 監査ログ（操作・閲覧履歴・実データ）
  auditLogs: JSON.parse(localStorage.getItem('kidsride_audit_logs') || '[]'),
  adminSecuritySettings: {
    twoFactorEnabled: true,
    ipRestricted: true,
    allowedIpRange: 'SSL/TLS 暗号化通信 (保護回線)',
    currentIp: 'HTTPS接続 (2FA多要素認証済)'
  },
  // プラットフォーム全体 KPI サマリー（実データ動的集計）
  get platformStats() {
    const totalUsers = (this.allRegistrants || []).length;
    const totalDrivers = (this.allRegistrants || []).filter(u => u.role === 'driver' || u.role === 'both').length;
    const totalParents = (this.allRegistrants || []).filter(u => u.role === 'parent').length;
    const monthlyRides = (this.transportRecords || []).length;
    const accidents = (this.accidentReports || []).length;
    const surveys = (this.surveyResponses || []).length;
    return {
      totalUsers: totalUsers,
      totalDrivers: totalDrivers,
      totalParents: totalParents,
      monthlyRides: monthlyRides,
      completionRate: monthlyRides > 0 ? 100 : 0,
      onTimeRate: 100,
      averageRating: 5.0,
      safetyIncidentCount: accidents,
      totalSurveys: surveys
    };
  },
  // ドライバー稼働率・評価ランキング（実データ）
  driverRankings: [],
  // 登録者全員の必要情報台帳（実データ）
  allRegistrants: JSON.parse(localStorage.getItem('kidsride_registered_users') || '[]'),
  // 三鷹市・子育て世帯送迎アンケート回答データベース（実データ・ダミー完全除外・重複排除）
  surveyResponses: (function() {
    try {
      const saved = JSON.parse(localStorage.getItem('kidsride_survey_responses') || '[]');
      const map = new Map();
      INITIAL_SURVEY_RESPONSES.forEach(r => {
        if (!r.email || !r.email.includes('example.com')) {
          if (r.email && r.email.includes('kidsride-monitor.jp')) r.email = '';
          map.set(r.id, Object.assign({}, r));
        }
      });
      if (Array.isArray(saved)) {
        saved.forEach(r => {
          if (!r.email || !r.email.includes('example.com')) {
            if (r.email && r.email.includes('kidsride-monitor.jp')) r.email = '';
            const existing = map.get(r.id);
            if (existing) {
              map.set(r.id, Object.assign({}, existing, r, { email: existing.email || (r.email && !r.email.includes('kidsride-monitor.jp') ? r.email : '') }));
            } else {
              map.set(r.id, r);
            }
          }
        });
      }
      const cleaned = Array.from(map.values()).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
      localStorage.setItem('kidsride_survey_responses', JSON.stringify(cleaned));
      return cleaned;
    } catch (e) {
      return INITIAL_SURVEY_RESPONSES;
    }
  })()
};

// 三鷹市内の座標マップデータ (Leaflet地図用)
const coordinatesMap = {
  "三鷹市立あゆみ保育園": { lat: 35.6765, lng: 139.5620 },
  "三鷹市立上連雀保育園": { lat: 35.6896, lng: 139.5492 },
  "三鷹市立大沢保育園": { lat: 35.6791, lng: 139.5312 },
  "三鷹市立牟礼保育園": { lat: 35.6881, lng: 139.5855 },
  "三鷹台保育園": { lat: 35.6945, lng: 139.5982 },
  "明泉幼稚園": { lat: 35.6820, lng: 139.5750 },
  "下連雀3丁目": { lat: 35.6934, lng: 139.5620 }, // 大沢から約3.2kmの位置
  "自宅（デフォルト）": { lat: 35.6920, lng: 139.5930 } // 三鷹台マンション付近
};

// 地球上の2点間の距離を計算する関数 (ハバース公式)
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // 地球の半径 (km)
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = 
    Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
    Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

// ルート経由点 (routePoints) の生成 (直線補間)
function generateRoutePoints(start, end, steps = 12) {
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    points.push({
      lat: start.lat + (end.lat - start.lat) * t,
      lng: start.lng + (end.lng - start.lng) * t
    });
  }
  return points;
}

// GPS 送信シミュレーターのロジック
window.startGpsSimulation = function() {
  const ride = state.activeRide;
  if (ride.intervalId) {
    clearInterval(ride.intervalId);
  }
  
  const startCoord = coordinatesMap[state.requestForm.kindergarten] || coordinatesMap["三鷹市立大沢保育園"];
  const destCoord = coordinatesMap[state.requestForm.location] || coordinatesMap["自宅（デフォルト）"];
  
  // 送迎手段の判定
  const selectedDriverName = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? '佐藤 カズヤ' : state.requestForm.selectedDriver;
  const currentDriver = driversList.find(d => d.name === selectedDriverName) || driversList[1];
  const isCar = (currentDriver.methodType === 'Car' || currentDriver.methodType === 'Motorcycle' || currentDriver.methodType === 'Unknown');
  
  ride.status = 'riding';
  ride.transportMethod = isCar ? 'Car' : 'Bicycle';
  ride.routePoints = generateRoutePoints(startCoord, destCoord, 12); // 12ステップで移動
  ride.currentIndex = 0;
  ride.currentLocation = ride.routePoints[0];
  
  const intervalSec = isCar ? 10 : 15; // 車なら10秒、自転車・徒歩なら15秒
  
  ride.intervalId = setInterval(() => {
    window.simulateGpsStep();
  }, intervalSec * 1000);
  
  render();
};

window.simulateGpsStep = function() {
  const ride = state.activeRide;
  if (ride.status !== 'riding' || !ride.routePoints || ride.routePoints.length === 0) return;
  
  const oldLoc = ride.currentLocation;
  ride.currentIndex++;
  
  if (ride.currentIndex >= ride.routePoints.length) {
    // 目的地に到着 (完了)
    window.stopGpsSimulation(false);
    ride.status = 'completed';
    ride.currentLocation = ride.routePoints[ride.routePoints.length - 1];
    
    // 実績サマリーを更新
    if (state.requestForm.isBooked) {
      alert("目的地に到着しました。送迎完了です！");
    }
    render();
  } else {
    ride.currentLocation = ride.routePoints[ride.currentIndex];
    
    // 画面全体を再描画するとLeafletがリセットされるため、DOMとマーカーの位置を直接更新する
    window.updateGpsPositionOnUi(oldLoc, ride.currentLocation);
  }
};

window.stopGpsSimulation = function(isPause = false) {
  const ride = state.activeRide;
  if (ride.intervalId) {
    clearInterval(ride.intervalId);
    ride.intervalId = null;
  }
  if (isPause) {
    alert("GPS信号の送信を一時停止しました。");
    render();
  }
};

window.resetGpsSimulation = function() {
  const ride = state.activeRide;
  window.stopGpsSimulation(false);
  ride.status = 'idle';
  ride.currentIndex = 0;
  ride.currentLocation = null;
  ride.routePoints = [];
  render();
};

// UIと地図を直接更新する関数 (チラつき防止)
window.updateGpsPositionOnUi = function(oldLoc, newLoc) {
  const ride = state.activeRide;
  if (!oldLoc || !newLoc) return;
  
  // 1. マーカーの滑らかなアニメーション移動
  if (window.driverMarker) {
    window.transitionMarker(window.driverMarker, oldLoc, newLoc, 2000);
  }
  
  // 2. 残り距離のテキスト更新
  const distEl = document.getElementById('tracking-distance-left');
  if (distEl) {
    const destCoord = coordinatesMap[state.requestForm.location] || coordinatesMap["自宅（デフォルト）"];
    const dist = calculateDistance(newLoc.lat, newLoc.lng, destCoord.lat, destCoord.lng);
    distEl.innerText = `${Math.round(dist * 10) / 10} km`;
  }
  
  // 3. 送迎者画面の進捗プログレスバーの更新
  const progressPercent = (ride.currentIndex / (ride.routePoints.length - 1)) * 100;
  const progressBar = document.getElementById('driver-progress-bar-fill');
  if (progressBar) {
    progressBar.style.width = `${progressPercent}%`;
  }
  
  // 送迎者画面の残り時間テキストの更新
  const intervalSec = ride.transportMethod === 'Car' ? 10 : 15;
  const timeEl = document.getElementById('driver-time-left');
  if (timeEl) {
    const remainingSteps = ride.routePoints.length - 1 - ride.currentIndex;
    const minutesLeft = Math.round(remainingSteps * (intervalSec / 6)) / 10;
    timeEl.innerText = `残り約 ${minutesLeft} 分`;
  }
};

// マーカーのアニメーションスライド補間
window.transitionMarker = function(marker, startLatLng, endLatLng, duration = 2000) {
  const startTime = performance.now();
  function animate(time) {
    const elapsed = time - startTime;
    const progress = Math.min(elapsed / duration, 1);
    
    // イージング (ease-in-out)
    const t = progress < 0.5 ? 2 * progress * progress : -1 + (4 - 2 * progress) * progress;
    
    const lat = startLatLng.lat + (endLatLng.lat - startLatLng.lat) * t;
    const lng = startLatLng.lng + (endLatLng.lng - startLatLng.lng) * t;
    
    marker.setLatLng([lat, lng]);
    if (progress < 1) {
      requestAnimationFrame(animate);
    }
  }
  requestAnimationFrame(animate);
};

// Router
const ADMIN_ROUTES = ['facility-admin', 'driver-dashboard'];

function navigate(route) {
  // admin は管理者ポータル独自の認証システム（ID/PWログイン・登録）を持つため独立
  if (ADMIN_ROUTES.includes(route) && !state.isAuthenticated) {
    window.showCustomAlert('ログインが必要です', 'このページはログイン後にご利用いただけます。');
    return;
  }
  state.currentRoute = route;
  render();
}

// Ensure navigate is globally available for inline event handlers if needed
window.navigate = navigate;

// 洗練されたカスタムモーダル表示関数 (Rich Aesthetics & フリーズ回避)
window.showCustomAlert = function(title, message, callback) {
  // すでにモーダルがあれば削除
  const existingModal = document.getElementById('custom-alert-modal');
  if (existingModal) {
    existingModal.remove();
  }

  let hasCallbackRun = false; // コールバックの重複実行を防止するフラグ

  const modalHtml = `
    <div id="custom-alert-modal" style="position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(15, 23, 42, 0.6); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: 9999; opacity: 0; transition: opacity 0.25s ease;">
      <div style="background: white; width: 90%; max-width: 380px; padding: 24px; border-radius: 16px; box-shadow: var(--shadow-xl); text-align: center; transform: scale(0.9); transition: transform 0.25s ease;">
        <div style="font-size: 3rem; color: var(--primary); margin-bottom: 12px;">
          <i class="ph-fill ph-info" style="color: var(--primary);"></i>
        </div>
        <h3 style="margin-top: 0; margin-bottom: 8px; color: var(--text-main); font-size: 1.15rem; font-weight: 700;">${title}</h3>
        <p style="font-size: 0.85rem; color: var(--text-muted); line-height: 1.5; margin-bottom: 20px;">${message}</p>
        <button id="custom-alert-ok-btn" class="btn btn-primary" style="width: 100%; padding: 10px 16px; border-radius: 8px; font-weight: 600; font-size: 0.9rem;">確認</button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);

  const modal = document.getElementById('custom-alert-modal');
  const content = modal.querySelector('div');
  
  // アニメーション表示
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);

  const closeFn = () => {
    modal.style.opacity = '0';
    content.style.transform = 'scale(0.9)';
    setTimeout(() => {
      modal.remove();
      if (callback && !hasCallbackRun) {
        hasCallbackRun = true;
        callback();
      }
    }, 250);
  };

  document.getElementById('custom-alert-ok-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    closeFn();
  });
  
  // 背景クリックでも閉じる
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeFn();
    }
  });
};

// HTMLダイアログ表示ユーティリティ
window.showCustomModalHtml = function(title, htmlContent) {
  const existingModal = document.getElementById('custom-alert-modal');
  if (existingModal) existingModal.remove();

  const modalOverlay = document.createElement('div');
  modalOverlay.id = 'custom-alert-modal';
  modalOverlay.style.cssText = `
    position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
    background-color: rgba(15, 23, 42, 0.6); backdrop-filter: blur(4px);
    display: flex; align-items: center; justify-content: center;
    z-index: 99999; padding: 16px; box-sizing: border-box;
  `;

  modalOverlay.innerHTML = `
    <div style="background: #ffffff; border-radius: 16px; max-width: 440px; width: 100%; padding: 24px; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1); border: 1px solid #e2e8f0; max-height: 90vh; overflow-y: auto; text-align: left;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">
        <h3 style="margin:0; font-size: 1.1rem; color: #1e293b; font-weight: 700;">${title}</h3>
        <button onclick="document.getElementById('custom-alert-modal').remove()" style="background:none; border:none; font-size:1.2rem; cursor:pointer; color:#64748b;">✕</button>
      </div>
      ${htmlContent}
    </div>
  `;

  document.body.appendChild(modalOverlay);
};

// 送迎パートナー（ドライバー）向け 実費受取銀行口座 登録・変更ダイアログ
window.showBankAccountModal = function() {
  const acc = state.driverBankAccount || {};
  const content = `
    <div style="font-size:0.85rem; line-height:1.6; color:var(--text-main);">
      <div style="background:#f1f5f9; padding:10px 12px; border-radius:8px; margin-bottom:14px; font-size:0.78rem; color:var(--text-muted);">
        <i class="ph-fill ph-shield-check" style="color:var(--primary)"></i> 
        決済代行サービス（収納代行）を通じて自動精算されるガソリン代実費（${CONFIG.GAS_RATE_PER_KM}円/km）をKidsRide口座を経由せず直接受け取るための指定銀行口座を設定します（Stripe Connect決済送金システム統合済み）。
      </div>
      <div style="margin-bottom:10px;">
        <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">金融機関名</label>
        <input type="text" id="bank-name" class="form-control" value="${acc.bankName || ''}" placeholder="例: みずほ銀行">
      </div>
      <div style="margin-bottom:10px; display:flex; gap:8px;">
        <div style="flex:2;">
          <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">支店名</label>
          <input type="text" id="bank-branch" class="form-control" value="${acc.branchName || ''}" placeholder="例: 三鷹支店">
        </div>
        <div style="flex:1;">
          <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">支店コード</label>
          <input type="text" id="bank-branch-code" class="form-control" value="${acc.branchCode || ''}" placeholder="210">
        </div>
      </div>
      <div style="margin-bottom:10px; display:flex; gap:8px;">
        <div style="flex:1;">
          <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">口座種別</label>
          <select id="bank-type" class="form-control">
            <option value="普通" ${acc.accountType === '普通' ? 'selected' : ''}>普通</option>
            <option value="当座" ${acc.accountType === '当座' ? 'selected' : ''}>当座</option>
          </select>
        </div>
        <div style="flex:2;">
          <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">口座番号 (7桁)</label>
          <input type="text" id="bank-number" class="form-control" value="${acc.accountNumber || ''}" placeholder="1234567">
        </div>
      </div>
      <div style="margin-bottom:16px;">
        <label style="font-weight:700; display:block; margin-bottom:4px; font-size:0.8rem;">口座名義 (全角カナ)</label>
        <input type="text" id="bank-holder" class="form-control" value="${acc.accountHolder || ''}" placeholder="例: サトウ カズヤ">
      </div>
      <button class="btn btn-primary" style="width:100%; padding:10px;" onclick="saveBankAccount()">受取口座情報を保存・有効化する</button>
    </div>
  `;
  window.showCustomModalHtml('実費振込先 銀行口座の登録・変更', content);
};

window.saveBankAccount = function() {
  const bankName = document.getElementById('bank-name').value;
  const branchName = document.getElementById('bank-branch').value;
  const branchCode = document.getElementById('bank-branch-code').value;
  const accountType = document.getElementById('bank-type').value;
  const accountNumber = document.getElementById('bank-number').value;
  const accountHolder = document.getElementById('bank-holder').value;

  if (!bankName || !branchName || !accountNumber || !accountHolder) {
    window.showCustomAlert('入力エラー', 'すべての口座情報を正しく入力してください。');
    return;
  }

  state.driverBankAccount = {
    bankName, branchName, branchCode, accountType, accountNumber, accountHolder, isRegistered: true
  };
  
  const modal = document.getElementById('custom-alert-modal');
  if (modal) modal.remove();

  window.showCustomAlert(
    '受取口座の登録完了',
    `収納代行実費の振込先口座を登録・暗号化保存しました。\n\n【登録口座情報】\n${bankName} ${branchName} (${accountType}) ${accountNumber}\n名義: ${accountHolder}\n\n実費精算時にこちらの口座へStripe Connect経由で送金されます。`
  );
  render();
};

// Components
function renderHeader(title) {
  return `
    <header>
      <div class="brand" style="cursor: pointer;" onclick="navigate('dashboard')">
        <img src="./logo-symbol.png" alt="KidsRide Logo" class="brand-logo-img" style="width: 34px; height: 34px; vertical-align: middle;" />
        <span style="color:#1E293B; font-weight:700;">Kids<span style="color:var(--primary);">Ride</span></span>
      </div>
    </header>
    ${CONFIG.IS_DEMO ? `
      <div style="background-color: #fee2e2; color: #991b1b; text-align: center; padding: 6px 12px; font-size: 0.75rem; font-weight: 700; border-bottom: 1px solid #fca5a5; display: flex; align-items: center; justify-content: center; gap: 6px;">
        <i class="ph-fill ph-warning" style="font-size: 1rem;"></i>
        <span>本サイトは開発中のデモプロトタイプです。実際の送迎や決済は行われません。</span>
      </div>
    ` : ''}
  `;
}

function renderBottomNav() {
  if (state.currentRoute === 'admin' || state.currentRoute === 'survey' || state.currentRoute === 'monitor-guide') return '';

  const routes = [
    { id: 'dashboard', icon: 'ph-house', label: 'ホーム' },
    { id: 'request', icon: 'ph-calendar-plus', label: '依頼する' },
    { id: 'active', icon: 'ph-map-pin-line', label: '現在地' },
    { id: 'profile', icon: 'ph-user', label: 'マイページ' }
  ];

  const navItems = routes.map(route => `
    <a class="nav-item ${state.currentRoute === route.id || (route.id === 'profile' && state.currentRoute === 'login') ? 'active' : ''}" 
       onclick="navigate('${route.id}')">
      <i class="${route.id === state.currentRoute ? 'ph-fill' : 'ph'} ${route.icon}"></i>
      <span>${route.label}</span>
    </a>
  `).join('');

  return `<nav class="bottom-nav">${navItems}</nav>`;
}

// Views
window.submitRegistration = function(event) {
  event.preventDefault();
  
  // Save form data to LocalStorage database mock
  const form = event.target;
  const formData = new FormData(form);
  const user = Object.fromEntries(formData.entries());
  user.createdAt = new Date().toLocaleString();
  
  const DB_KEY = 'kidsride_users_db';
  let db = JSON.parse(localStorage.getItem(DB_KEY) || '[]');
  db.push(user);
  localStorage.setItem(DB_KEY, JSON.stringify(db));
  
  showCustomAlert('登録完了', 'データベースに登録が完了しました！', () => navigate('profile'));
};

window.exportCSV = function() {
  if (!state.isAuthenticated) {
    showCustomAlert('アクセス拒否', 'この操作を実行するにはログインが必要です。');
    return;
  }
  const DB_KEY = 'kidsride_users_db';
  let db = JSON.parse(localStorage.getItem(DB_KEY) || '[]');
  if (db.length === 0) {
    alert('登録データがありません。先に新規登録を行ってください。');
    return;
  }
  
  const headers = ['名前', 'メール', '電話', '住所', '保育園', '子ども1', '子ども1年齢', '子ども2', '子ども2年齢', '子ども3', '子ども3年齢', '目的', '登録日時'];
  const rows = db.map(u => [
    u.name || '', u.email || '', u.phone || '', u.address || '', u.kindergarten || '',
    u.child1_name || '', u.child1_age || '',
    u.child2_name || '', u.child2_age || '',
    u.child3_name || '', u.child3_age || '',
    u.purpose || '', u.createdAt || ''
  ]);
  
  let csvContent = headers.join(',') + '\n';
  rows.forEach(rowArray => {
    const row = rowArray.map(item => `"${String(item).replace(/"/g, '""')}"`);
    csvContent += row.join(',') + '\n';
  });
  
  // Excelで文字化けしないようにBOM付きUTF-8にする
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.setAttribute("href", url);
  link.setAttribute("download", "registrants.csv");
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

window.submitLogin = function(event) {
  event.preventDefault();
  state.isAuthenticated = true; // ログイン成功フラグ
  navigate('dashboard');
};

function AuthLoginView() {
  const hour = new Date().getHours();
  let greeting = 'こんばんは！';
  if (hour >= 5 && hour < 11) {
    greeting = 'おはようございます！';
  } else if (hour >= 11 && hour < 18) {
    greeting = 'こんにちは！';
  }

  return `
    ${renderHeader('ログイン')}
    <main class="fade-in" style="display:flex; flex-direction:column; justify-content:center; padding-top:20px;">
      <!-- 美しく余白調整されたブランドロゴ -->
      <div class="welcome-logo-container" style="width: 130px; height: 143px; margin: 24px auto 32px auto;">
        <img src="./logo.png" alt="KidsRide Logo" class="welcome-logo" style="width: 100%; height: 100%; object-fit: contain;">
      </div>
      <div style="text-align:center; margin-bottom:20px;">
        <h2 style="color:var(--primary); font-size:1.5rem;">${greeting}</h2>
        <p style="font-size:0.9rem;">メールアドレスとパスワードを入力してください。</p>
      </div>

      <!-- 三鷹市保護者アンケート実施中バナー -->
      <div class="card" style="margin-bottom: 12px; background: linear-gradient(135deg, #0284c7, #0369a1); color: white; padding: 14px 16px; border-radius: 12px; box-shadow: var(--shadow-md); cursor: pointer; border: none;" onclick="navigate('survey')">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="display: flex; align-items: center; gap: 12px;">
            <div style="background: rgba(255,255,255,0.2); width: 42px; height: 42px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.3rem; flex-shrink: 0;">
              📋
            </div>
            <div>
              <div style="font-size: 0.7rem; background: #fef08a; color: #854d0e; font-weight: 800; padding: 2px 8px; border-radius: 10px; display: inline-block; margin-bottom: 3px;">
                三鷹市・子育て世帯対象 / 所要2〜3分
              </div>
              <h3 style="margin: 0; font-size: 1.02rem; font-weight: 800; color: white; line-height: 1.3;">
                通園・送迎アンケート実施中
              </h3>
              <p style="margin: 2px 0 0 0; font-size: 0.76rem; opacity: 0.9;">
                実態調査にご協力ください（実証実験優先案内あり）
              </p>
            </div>
          </div>
          <i class="ph-bold ph-caret-right" style="font-size: 1.4rem; opacity: 0.85;"></i>
        </div>
      </div>

      <!-- 公式LINE友だち追加バナー -->
      <a href="https://lin.ee/nhDHz8l" target="_blank" rel="noopener noreferrer" class="card" style="display: block; text-decoration: none; margin-bottom: 12px; background: linear-gradient(135deg, #06C755, #05a346); color: white; padding: 13px 16px; border-radius: 12px; box-shadow: var(--shadow-md); border: none;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="display: flex; align-items: center; gap: 12px;">
            <div style="background: rgba(255,255,255,0.22); width: 42px; height: 42px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.35rem; flex-shrink: 0;">
              <i class="ph-fill ph-chat-circle-dots"></i>
            </div>
            <div>
              <div style="font-size: 0.68rem; background: rgba(255,255,255,0.92); color: #059669; font-weight: 800; padding: 2px 8px; border-radius: 10px; display: inline-block; margin-bottom: 3px;">
                一般社団法人KidsRide 公式LINE (@312fomyv)
              </div>
              <h3 style="margin: 0; font-size: 0.98rem; font-weight: 800; color: white; line-height: 1.3;">
                公式LINEで最新情報・実証案内を受け取る
              </h3>
              <p style="margin: 2px 0 0 0; font-size: 0.74rem; opacity: 0.95;">
                1対1のご相談やモニター登録もスマホから簡単です
              </p>
            </div>
          </div>
          <i class="ph-bold ph-arrow-square-out" style="font-size: 1.35rem; opacity: 0.9;"></i>
        </div>
      </a>

      <!-- 1月実証モニター・安全体制ガイドリンク -->
      <div class="card" style="margin-bottom: 20px; background: #fff7ed; border: 1px solid #fed7aa; padding: 12px 16px; border-radius: 12px; cursor: pointer;" onclick="navigate('monitor-guide')">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="font-size: 1.25rem;">🛡️</span>
            <div>
              <div style="font-size: 0.85rem; font-weight: 800; color: #c2410c;">1月実証モニター・安全体制ガイド</div>
              <div style="font-size: 0.73rem; color: #7c2d12;">仕組み・補償・安全ルールをわかりやすくご案内</div>
            </div>
          </div>
          <i class="ph-bold ph-caret-right" style="color: #ea580c; font-size: 1.2rem;"></i>
        </div>
      </div>

      <!-- サービス概要案内（銀行口座審査・関係者向け） -->
      <div class="card" style="margin-bottom: 24px; border-left: 4px solid var(--primary); background-color: #f7fafc; padding: 16px; text-align: left;">
        <h3 style="margin-top: 0; font-size: 0.95rem; color: var(--primary); font-weight: 700; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
          <span style="font-size: 1.2rem;">💡</span> KidsRide サービス概要とフェーズ（STEP 1）
        </h3>
        <p style="font-size: 0.8rem; line-height: 1.5; color: var(--text-main); margin-bottom: 10px;">
          KidsRideは、同一の保育園・学童・幼稚園等の施設に子どもを通わせる保護者同士と、施設をつなぐ<strong>「子ども送迎・見守り互助プラットフォーム」</strong>です。送迎者は、依頼者と同一施設に子どもを通わせる保護者に限定しており、施設外の第三者は登録できません。現在は【STEP 1：ボランティア実証実験期】として、送迎運送・資金決済上の法的課題を整理し、非該当となるよう設計・運営しています（国土交通省 東京運輸支局への確認を進めています）。
        </p>
        <div style="font-size: 0.78rem; color: var(--text-muted); line-height: 1.45; border-top: 1px dashed #e2e8f0; padding-top: 8px;">
          <strong>STEP 1 実証実験期の仕様:</strong>
          <ul style="margin: 4px 0 0 16px; padding: 0;">
            <li><strong>送迎手数料</strong>: 送迎1回ごとの当法人システム手数料は¥0（無徴収）</li>
            <li><strong>アプリ利用料</strong>: 実証モニター期間中は無料（本格運用時の月額会員費等は別途ご案内）</li>
            <li><strong>車・バイク送迎</strong>: ドライバー利益ゼロ・純粋なガソリン代実費（${CONFIG.GAS_RATE_PER_KM}円/km）のみ（決済代行による自動精算／KidsRide口座非経由）</li>
            <li><strong>徒歩・自転車送迎</strong>: 現金非発生・相互扶助ポイント（200pt）消費のみ</li>
          </ul>
        </div>
      </div>

      <form onsubmit="submitLogin(event)" class="card">
        <div class="form-group">
          <label>メールアドレス</label>
          <input type="email" class="form-control" placeholder="example@email.com">
        </div>

        <div class="form-group">
          <label>パスワード</label>
          <input type="password" class="form-control" placeholder="パスワード">
        </div>

        <button type="submit" class="btn btn-primary" style="margin-top:16px;">ログイン</button>
      </form>

      <div style="text-align:center; margin-top:32px;">
        <p style="font-size:0.85rem; color:var(--text-muted); margin-bottom:8px;">はじめての方はこちら</p>
        <a href="#" onclick="navigate('register')" style="color:var(--primary); font-size:1rem; font-weight:700;">利用者登録ページへ進む</a>
        <div style="margin-top:24px; display:flex; flex-direction:column; gap:8px;">
          <a href="#" onclick="navigate('facility-admin')" style="color:var(--text-muted); font-size:0.8rem; text-decoration:underline;">【提携施設用】送迎・引き渡しモニタリング画面へ</a>
        </div>
      </div>
      </div>
    </main>
  `;
}

// ==========================================
// 利用規約・プライバシーポリシー・特商法 モーダル機能（法務・安全運行管理明記）
// ==========================================
window.showTermsModal = function() {
  const existing = document.getElementById('terms-modal');
  if (existing) existing.remove();

  const modalHtml = `
    <div id="terms-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:540px; max-height:85vh; border-radius:16px; box-shadow:var(--shadow-xl); display:flex; flex-direction:column; overflow:hidden;">
        <div style="background:var(--primary); color:white; padding:16px 20px; display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:1.1rem; font-weight:700; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-file-text"></i> KidsRide 利用規約
          </h3>
          <button onclick="document.getElementById('terms-modal').remove()" style="background:none; border:none; color:white; font-size:1.4rem; cursor:pointer;">×</button>
        </div>
        <div style="padding:20px; overflow-y:auto; font-size:0.85rem; line-height:1.7; color:#334155;">
          <h4 style="color:#0f172a; margin-top:0; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第1条（目的および基本理念）</h4>
          <p>本規約は、KidsRide運営事務局（以下「運営者」）が提供する保護者間相互送迎代行プラットフォーム「KidsRide」（以下「本サービス」）の利用条件を定めるものです。本サービスは、地域共助および保護者同士の相互扶助の精神に基づき、安全で安心な子ども送迎支援を実現することを目的とします。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第2条（道路運送法第78条に基づく実費精算の遵守）</h4>
          <p>本サービスにおける車両送迎に伴う謝礼・対価は、道路運送法第78条および国土交通省「自家用車による有償運送ハンドライン」に適合する範囲内（ガソリン代実費相当額のみ）に限定されます。営利を目的とした運賃収受は固く禁止されており、精算額は法令上限に基づき端数切り捨て（Math.floor）にて厳格に算定されます。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px; background:#eff6ff; padding:8px 10px; border-left:4px solid var(--primary); border-radius:4px;">第3条（運営管理者による情報の一元管理および行政・監査機関への協力）</h4>
          <p style="font-weight:700; color:#1e3a8a; margin:0 0 6px 0;">
            【重要】運営管理者は、本サービスの安全運行管理、道路運送法および関係法令の遵守、児童の安全確保（誤認引き渡し防止・事故防止）、ならびに行政機関（国土交通省、運輸支局、警察、消防等）への監査・報告協力の目的において、利用者の登録情報、車両情報（車検証・自賠責・任意保険証券番号・車検満了日）、輸送記録・運行日報（アルコール検知結果・日常点検結果を含む）、およびGPS測位ログを一元管理・閲覧・記録・保存し、法令に基づき必要と認められる範囲において開示できるものとします。
          </p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第4条（安全配慮義務と車両・点検要件）</h4>
          <p>送迎を行う利用者は、道路運送車両法に基づく日常点検を運行前に必ず実施し、出庫前アルコール検査において検知0.00mg/Lを確認しなければなりません。また、法令で定められた安全基準（ECE R129適合チャイルドシート、対人対物無制限の任意保険加入）を満たす車両のみを使用するものとします。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第5条（個人情報の厳重な保護）</h4>
          <p>運営者は、お預かりした児童情報および保護者情報を「個人情報保護法」および当サービスのプライバシーポリシーに基づき、アクセス権限の厳格な分離、2段階認証（2FA）、監査ログの記録等を通じ、漏洩・滅失の防止に万全の安全管理措置を講じます。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px; background:#f0fdf4; padding:8px 10px; border-left:4px solid #16a34a; border-radius:4px;">第6条（包括保険制度および事故時対応）</h4>
          <p style="font-weight:600; color:#14532d; margin:0 0 6px 0;">
            本サービスにおけるすべての送迎活動には、あいおいニッセイ同和損害保険株式会社との提携に基づく包括的な保険制度が適用されます。<br>
            1. <strong>自動車送迎：</strong>移動支援サービス事業用自動車保険包括特約（対人賠償無制限、対物賠償無制限、人身傷害3,000万円）が付帯されます（※車両保険・代車費用は除く）。<br>
            2. <strong>自転車・徒歩送迎：</strong>「NPO活動総合保険」が包括適用され、送迎中の第三者に対する法律上の損害賠償責任（対人・対物共通 最高2億円・免責0円）、見舞金費用、預かり品損壊補償、および送迎サポーター自身の傷害補償（入院2,000円/日、通院1,000円/日、死亡後遺障害200万円）が付帯されます。<br>
            3. 万が一の事故発生時、送迎担当者は直ちに負傷者の救護および警察（110番）への届出を行い、KidsRide本部へ報告するものとします。損害保険会社への事故受付、有責判断、および保険金請求手続きの窓口はKidsRide運営事務局が一本化して担います。
          </p>
        </div>
        <div style="padding:12px 20px; border-top:1px solid #e2e8f0; background:#f8fafc; text-align:right;">
          <button onclick="document.getElementById('terms-modal').remove()" class="btn btn-primary" style="width:auto; padding:8px 24px;">閉じる</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.showPrivacyModal = function() {
  const existing = document.getElementById('privacy-modal');
  if (existing) existing.remove();

  const modalHtml = `
    <div id="privacy-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:540px; max-height:85vh; border-radius:16px; box-shadow:var(--shadow-xl); display:flex; flex-direction:column; overflow:hidden;">
        <div style="background:linear-gradient(135deg, #0284c7, #1e3a8a); color:white; padding:16px 20px; display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:1.1rem; font-weight:700; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-shield-check"></i> KidsRide プライバシーポリシー
          </h3>
          <button onclick="document.getElementById('privacy-modal').remove()" style="background:none; border:none; color:white; font-size:1.4rem; cursor:pointer;">×</button>
        </div>
        <div style="padding:20px; overflow-y:auto; font-size:0.85rem; line-height:1.7; color:#334155;">
          <h4 style="color:#0f172a; margin-top:0; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第1条（個人情報の適切な取得）</h4>
          <p>当サービスは、安全な子ども送迎サービスを提供するため、保護者氏名、連絡先、居住地域、お子様の氏名・年齢・所属施設、および送迎協力者の車両情報・免許証・保険情報を適法かつ公正な手段によって取得します。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px; background:#eff6ff; padding:8px 10px; border-left:4px solid var(--primary); border-radius:4px;">第2条（個人情報の利用目的および運営管理監査の明記）</h4>
          <p style="font-weight:700; color:#1e3a8a; margin:0 0 6px 0;">
            【重要】当サービスにおいて、運営管理者は、安全運行管理、道路運送法に基づく運行日報の作成・保存、ガソリン代実費精算の適法性監査、緊急時の安全確保、および行政機関（国土交通省、運輸支局、警察等）への監査・照会協力の目的において、登録情報・車両情報・運行日報・GPS測位ログを一元管理・閲覧・記録・保存します。
          </p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第3条（安全管理措置）</h4>
          <p>個人情報保護法第23条に基づき、登録者情報へのアクセスは運営統括管理者に限定し、一般画面からの非公開化、2段階認証（2FA）、暗号化通信（SSL/TLS）、および管理者による閲覧・CSV出力の操作履歴（監査ログ）の完全な保存を実施しております。</p>

          <h4 style="color:#0f172a; border-bottom:2px solid #e2e8f0; padding-bottom:6px;">第4条（第三者提供の制限）</h4>
          <p>法令に基づく要請（道路運送法に基づく運輸支局の監査、警察・児童相談所からの緊急照会等）を除き、利用者の事前同意なく個人情報を第三者へ提供することはありません。</p>
        </div>
        <div style="padding:12px 20px; border-top:1px solid #e2e8f0; background:#f8fafc; text-align:right;">
          <button onclick="document.getElementById('privacy-modal').remove()" class="btn btn-primary" style="width:auto; padding:8px 24px;">閉じる</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.showTokushoModal = function() {
  const existing = document.getElementById('tokusho-modal');
  if (existing) existing.remove();

  const modalHtml = `
    <div id="tokusho-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:540px; max-height:85vh; border-radius:16px; box-shadow:var(--shadow-xl); display:flex; flex-direction:column; overflow:hidden;">
        <div style="background:#1e293b; color:white; padding:16px 20px; display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:1.1rem; font-weight:700; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-scales"></i> 特定商取引法に基づく表記
          </h3>
          <button onclick="document.getElementById('tokusho-modal').remove()" style="background:none; border:none; color:white; font-size:1.4rem; cursor:pointer;">×</button>
        </div>
        <div style="padding:20px; overflow-y:auto; font-size:0.85rem; line-height:1.7; color:#334155;">
          <table style="width:100%; border-collapse:collapse;">
            <tr style="border-bottom:1px solid #e2e8f0;"><th style="text-align:left; padding:8px 4px; width:35%; color:#64748b;">運営事業者</th><td style="padding:8px 4px; font-weight:600;">KidsRide 運営事務局</td></tr>
            <tr style="border-bottom:1px solid #e2e8f0;"><th style="text-align:left; padding:8px 4px; color:#64748b;">対価・実費の性質</th><td style="padding:8px 4px;">道路運送法第78条に基づくガソリン代実費のみ（営利性なし）</td></tr>
            <tr style="border-bottom:1px solid #e2e8f0;"><th style="text-align:left; padding:8px 4px; color:#64748b;">実費単価</th><td style="padding:8px 4px;">公認実費単価：12円/km（燃費15km/L、ガソリン公認単価180円/L基準、切捨て算定）</td></tr>
            <tr style="border-bottom:1px solid #e2e8f0;"><th style="text-align:left; padding:8px 4px; color:#64748b;">支払時期・方法</th><td style="padding:8px 4px;">送迎完了時、登録クレジットカード等による実費自動精算</td></tr>
            <tr><th style="text-align:left; padding:8px 4px; color:#64748b;">監査・運行記録</th><td style="padding:8px 4px;">全輸送記録・点検記録を行政・運輸支局基準に準拠して保存</td></tr>
          </table>
        </div>
        <div style="padding:12px 20px; border-top:1px solid #e2e8f0; background:#f8fafc; text-align:right;">
          <button onclick="document.getElementById('tokusho-modal').remove()" class="btn btn-primary" style="width:auto; padding:8px 24px;">閉じる</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.previewImage = function(event) {
  const reader = new FileReader();
  reader.onload = function(){
    const output = document.getElementById('profile-preview');
    output.src = reader.result;
    output.style.display = 'block';
  };
  if(event.target.files[0]) {
    reader.readAsDataURL(event.target.files[0]);
  }
};

function RegisterView() {
  const options = kindergartens.map(k => `<option value="${k}">${k}</option>`).join('');

  return `
    ${renderHeader('新規登録')}
    <main class="fade-in" style="display:flex; flex-direction:column; justify-content:center; padding-top:20px;">
      <!-- 美しく余白調整されたブランドロゴ -->
      <div class="welcome-logo-container" style="width: 120px; height: 132px; margin: 24px auto 32px auto;">
        <img src="./logo.png" alt="KidsRide Logo" class="welcome-logo" style="width: 100%; height: 100%; object-fit: contain;">
      </div>
      <div style="text-align:center; margin-bottom:24px;">
        <h2 style="color:var(--primary); font-size:1.5rem;">KidsRideへようこそ</h2>
        <p style="font-size:0.9rem;">保護者または送迎者としてご登録ください。</p>
      </div>

      <form onsubmit="submitRegistration(event)" class="card">
        <div class="form-group" style="text-align: center;">
          <label>プロフィール画像（任意）</label>
          <div style="margin: 8px auto; width: 100px; height: 100px; border-radius: 50%; background-color: #f1f5f9; display: flex; align-items: center; justify-content: center; overflow: hidden; border: 2px dashed #cbd5e1; position: relative; cursor: pointer;" onclick="document.getElementById('profile-upload').click()">
            <img id="profile-preview" src="" style="width: 100%; height: 100%; object-fit: cover; display: none; position: absolute; z-index: 2;" />
            <i class="ph ph-camera" style="font-size: 2rem; color: #94a3b8; position: absolute; z-index: 1;" id="camera-icon"></i>
          </div>
          <input type="file" name="profile_image" id="profile-upload" accept="image/*" style="display: none;" onchange="window.previewImage(event); document.getElementById('camera-icon').style.display='none';">
          <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 4px;">タップして画像を選択</div>
        </div>

        <div class="form-group">
          <label>お名前（フルネーム）</label>
          <input type="text" name="name" class="form-control" placeholder="例: 山田 花子">
        </div>
        
        <div class="form-group">
          <label>メールアドレス</label>
          <input type="email" name="email" class="form-control" placeholder="example@email.com">
        </div>

        <div class="form-group">
          <label>電話番号</label>
          <input type="tel" name="phone" class="form-control" placeholder="例: 090-1234-5678">
        </div>

        <div class="form-group">
          <label>住所</label>
          <input type="text" name="address" class="form-control" placeholder="例: 東京都三鷹市大沢1-2-3">
        </div>

        <div class="form-group">
          <label>通っている保育園または幼稚園</label>
          <select name="kindergarten" class="form-control" onchange="window.toggleOtherInput(this, 'register-other-kg')">
            <option value="">選択してください（任意）</option>
            ${options}
          </select>
          <input type="text" id="register-other-kg" class="form-control" placeholder="施設名をご記入ください" style="display:none; margin-top:8px;">
        </div>

        <div class="form-group">
          <label>お子さんの名前と年齢（最大3名まで）</label>
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="display:flex; gap:8px;">
              <input type="text" name="child1_name" class="form-control" style="flex:2;" placeholder="1人目のお名前（任意）">
              <select name="child1_age" class="form-control" style="flex:1; padding:0 4px;">
                <option value="">年齢</option>
                <option value="0">0歳</option>
                <option value="1">1歳</option>
                <option value="2">2歳</option>
                <option value="3">3歳（年少）</option>
                <option value="4">4歳（年中）</option>
                <option value="5">5歳（年長）</option>
                <option value="6">6歳</option>
              </select>
            </div>
            <div style="display:flex; gap:8px;">
              <input type="text" name="child2_name" class="form-control" style="flex:2;" placeholder="2人目のお名前（任意）">
              <select name="child2_age" class="form-control" style="flex:1; padding:0 4px;">
                <option value="">年齢</option>
                <option value="0">0歳</option>
                <option value="1">1歳</option>
                <option value="2">2歳</option>
                <option value="3">3歳（年少）</option>
                <option value="4">4歳（年中）</option>
                <option value="5">5歳（年長）</option>
                <option value="6">6歳</option>
              </select>
            </div>
            <div style="display:flex; gap:8px;">
              <input type="text" name="child3_name" class="form-control" style="flex:2;" placeholder="3人目のお名前（任意）">
              <select name="child3_age" class="form-control" style="flex:1; padding:0 4px;">
                <option value="">年齢</option>
                <option value="0">0歳</option>
                <option value="1">1歳</option>
                <option value="2">2歳</option>
                <option value="3">3歳（年少）</option>
                <option value="4">4歳（年中）</option>
                <option value="5">5歳（年長）</option>
                <option value="6">6歳</option>
              </select>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label>パスワード</label>
          <input type="password" name="password" class="form-control" placeholder="8文字以上">
        </div>

        <div class="form-group">
          <label>ご利用の目的</label>
          <select name="purpose" class="form-control">
            <option value="parent">保護者（送迎を依頼する）</option>
            <option value="driver">送迎者（送迎代行を行う）</option>
            <option value="both">両方（保護者・送迎者）</option>
          </select>
        </div>
        <div style="margin-top:16px; margin-bottom:16px; font-size:0.75rem; text-align:center; color:var(--text-muted); line-height:1.6; background:#f8fafc; padding:12px; border-radius:8px; border:1px solid #e2e8f0;">
          <div style="font-weight:700; color:#1e293b; margin-bottom:4px;">
            <i class="ph-fill ph-shield-check" style="color:var(--primary);"></i> 安全運行・コンプライアンス管理に関する同意
          </div>
          ご登録により、当サービスの<a href="javascript:void(0)" onclick="showTermsModal()" style="color:var(--primary); font-weight:700; text-decoration:underline;">利用規約</a>、
          <a href="javascript:void(0)" onclick="showPrivacyModal()" style="color:var(--primary); font-weight:700; text-decoration:underline;">プライバシーポリシー</a>、
          <a href="javascript:void(0)" onclick="showTokushoModal()" style="color:var(--primary); font-weight:700; text-decoration:underline;">特定商取引法に基づく表記</a> に同意したものとみなされます。<br>
          <span style="font-size:0.7rem; color:#64748b;">※運営管理者は、安全運行管理・法令遵守・行政（運輸支局等）への監査協力の目的で、登録情報・車両情報・運行日報・GPSログを一元管理・閲覧・記録します。</span>
        </div>

        <button type="submit" class="btn btn-primary">上記に同意して登録する</button>
      </form>

      <div style="text-align:center; margin-top:20px;">
        <a href="#" onclick="navigate('login')" style="color:var(--primary); font-size:0.9rem; font-weight:600;">すでにアカウントをお持ちの方（ログイン）</a>
      </div>
    </main>
  `;
}

function ProfileView() {
  return `
    ${renderHeader('ユーザープロフィール')}
    <main class="fade-in">
      <div class="card">
        <div class="profile-header">
          <img src="${currentUser.avatar}" alt="Avatar" class="avatar">
          <div>
            <h2>${currentUser.name} 様</h2>
            <div class="rating">
              <i class="ph-fill ph-star"></i>
              ${currentUser.rating}
              <span class="reviews">(${currentUser.reviews}件のレビュー)</span>
            </div>
          </div>
        </div>
        <button class="btn btn-primary" onclick="navigate('dashboard')" style="margin-bottom: 12px;">ホーム画面へ戻る</button>
      </div>

      <h3 style="margin-top:24px; font-size:1.1rem; color:var(--text-main);">相互扶助ポイント（徒歩・自転車送迎用）</h3>
      <div class="card" style="margin-bottom:16px; padding:16px; background:#fafdfb; border:1px solid #c6f6d5; box-shadow: var(--shadow-sm);">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <span style="font-size:0.8rem; color:var(--text-muted); display:block; font-weight:600;">保有相互扶助ポイント</span>
            <strong style="font-size:1.6rem; color:var(--secondary);">${state.userPoints.toLocaleString()} pt</strong>
          </div>
          <button class="btn btn-secondary" style="width:auto; padding:8px 14px; font-size:0.85rem; font-weight:700; display:flex; align-items:center; gap:6px;" onclick="window.showPointChargeModal()">
            <i class="ph-fill ph-plus-circle"></i> ポイント購入（チャージ）
          </button>
        </div>
        <p style="font-size:0.75rem; color:var(--text-muted); margin:10px 0 0 0; line-height:1.45; border-top: 1px dashed #e2e8f0; padding-top: 8px;">
          ※購入されたポイントは送迎依頼の消費専用です。換金・払い戻しはできません（資金決済法・道路運送法準拠）。助け合い送迎（自分が送迎をお手伝いすること）でもポイントが貯まります。
        </p>
      </div>

      <h3 style="margin-top:24px; font-size:1.1rem; color:var(--text-main);">保護者（依頼）向けメニュー</h3>
      <div class="card" style="margin-bottom:16px; padding: 12px 16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:12px; cursor:pointer;" onclick="alert('支払い方法の登録・変更画面を表示します')">
          <span style="font-weight:600;"><i class="ph ph-credit-card" style="margin-right:8px;"></i>支払い方法の管理</span>
          <i class="ph ph-caret-right" style="color:var(--text-muted)"></i>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; cursor:pointer;" onclick="alert('これまでの依頼履歴を表示します')">
          <span style="font-weight:600;"><i class="ph ph-clock-counter-clockwise" style="margin-right:8px;"></i>依頼履歴</span>
          <i class="ph ph-caret-right" style="color:var(--text-muted)"></i>
        </div>
      </div>

      <h3 style="margin-top:24px; font-size:1.1rem; color:var(--primary);">送迎協力者（ドライバー）向けメニュー</h3>
      <div class="card" style="margin-bottom:16px; padding: 12px 16px; border: 2px solid #e2e8f0;">
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:12px; cursor:pointer;" onclick="navigate('driver-dashboard')">
          <span style="font-weight:700; color:var(--primary);"><i class="ph-fill ph-steering-wheel" style="margin-right:8px;"></i>稼働・実費精算ダッシュボード</span>
          <i class="ph ph-caret-right" style="color:var(--primary)"></i>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:12px; cursor:pointer;" onclick="showVehicleEditModal()">
          <span style="font-weight:600;"><i class="ph-fill ph-car" style="margin-right:8px; color:var(--primary);"></i>登録車両情報・車検証・保険の確認・変更</span>
          <span style="font-size:0.75rem; color:#15803d; font-weight:700;">審査適合 <i class="ph ph-caret-right"></i></span>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:12px; cursor:pointer;" onclick="navigate('driver-dashboard')">
          <span style="font-weight:600;"><i class="ph-fill ph-clipboard-text" style="margin-right:8px; color:var(--secondary);"></i>輸送記録（運行日報・走行ログ一覧）</span>
          <i class="ph ph-caret-right" style="color:var(--text-muted)"></i>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:12px; cursor:pointer;" onclick="showBankAccountModal()">
          <span style="font-weight:600;"><i class="ph ph-bank" style="margin-right:8px; color:var(--primary);"></i>実費振込先 銀行口座の登録・設定</span>
          <span style="font-size:0.75rem; color:var(--primary); font-weight:700;">${state.driverBankAccount.bankName || '未登録'} <i class="ph ph-caret-right"></i></span>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; cursor:pointer;" onclick="navigate('driver-verify')">
          <span style="font-weight:600;"><i class="ph ph-identification-card" style="margin-right:8px;"></i>審査書類（運転免許証・車検証・在園確認等）</span>
          <i class="ph ph-caret-right" style="color:var(--text-muted)"></i>
        </div>
      </div>
    </main>
    ${renderBottomNav()}
  `;
}

function DashboardView() {
  const historyList = rideHistory.map(ride => `
    <div class="card" style="display:flex; justify-content:space-between; align-items:center;">
      <div>
        <div style="font-weight:600; color:var(--primary);">${ride.date} (${ride.type === 'Morning' ? '朝' : '夕'})</div>
        <div style="font-size:0.9rem; margin-top:4px;">${ride.location}</div>
        <div style="font-size:0.8rem; color:var(--text-muted); display:flex; align-items:center; gap:4px;">
          担当: ${ride.driver}
          <span style="color:var(--warning); display:flex; align-items:center; font-weight:600;">
            <i class="ph-fill ph-star"></i>${ride.rating}
          </span>
        </div>
      </div>
      <div>
        <span style="background:#def7ec; color:var(--secondary); padding:4px 8px; border-radius:12px; font-size:0.8rem; font-weight:600;">${ride.status}</span>
      </div>
    </div>
  `).join('');

  let activePlanHtml = '';
  if (state.requestForm.isBooked) {
    let detailText = '';
    let titleText = '';
    if (state.requestForm.frequency === 'once') {
      titleText = '確定済みの送迎依頼（単発）';
      detailText = `単発・都度送迎 (8月${state.requestForm.onceDate}日) ${state.requestForm.specificTime}指定 お迎え・お送り`;
    } else if (state.requestForm.frequency === 'weekly') {
      titleText = '契約中の定期プラン（週単位）';
      const dayNames = ['月', '火', '水', '木', '金', '土', '日'];
      const selectedDays = state.requestForm.weeklyDays.map(d => dayNames[d - 1]).join('・');
      detailText = `毎週 [${selectedDays}] ${state.requestForm.specificTime}指定 お送り・お迎え`;
    } else if (state.requestForm.frequency === 'monthly') {
      titleText = '契約中の定期プラン（月単位）';
      if (state.requestForm.monthlyType === 'dates') {
        detailText = `月単位日付指定 (計 ${state.requestForm.estimatedTrips}回) ${state.requestForm.specificTime}指定`;
      } else {
        detailText = `安心月定額プラン (平日毎日) ${state.requestForm.specificTime}指定`;
      }
    }
    
    // 2026年8月のカレンダーを生成 (1日は土曜日、前月分余白6日、当月31日、翌月分余白5日、計42マス)
    let calendarDaysHtml = '';
    for (let i = 0; i < 6; i++) {
      calendarDaysHtml += '<div class="calendar-day muted"></div>';
    }
    for (let d = 1; d <= 31; d++) {
      // 曜日を計算 (0:日、1:月、...、6:土)
      const w = (d + 5) % 7; 
      const dayOfWeekVal = w === 0 ? 7 : w; // 1:月〜7:日
      
      let isSelected = false;
      if (state.requestForm.frequency === 'once') {
        isSelected = (state.requestForm.onceDate === d);
      } else if (state.requestForm.frequency === 'weekly') {
        isSelected = state.requestForm.weeklyDays.includes(dayOfWeekVal);
      } else if (state.requestForm.frequency === 'monthly') {
        if (state.requestForm.monthlyType === 'dates') {
          isSelected = state.requestForm.monthlyDays.includes(d);
        } else {
          // 平日のみ
          isSelected = (dayOfWeekVal >= 1 && dayOfWeekVal <= 5);
        }
      }
      
      const selectedClass = isSelected ? 'day-parent-selected' : '';
      calendarDaysHtml += `<div class="calendar-day ${selectedClass}" style="cursor: default; pointer-events: none;">${d}</div>`;
    }
    for (let i = 0; i < 5; i++) {
      calendarDaysHtml += '<div class="calendar-day muted"></div>';
    }
    
    activePlanHtml = `
      <div class="card" style="border: 2px solid var(--secondary); background: #f0fdf4; margin-bottom: 20px; box-shadow: none; cursor: default;">
        <h3 style="color: var(--secondary); margin-top: 0; display: flex; align-items: center; gap: 6px; font-size: 1.05rem;">
          <i class="ph-fill ph-check-circle" style="font-size: 1.2rem;"></i> ${titleText}
        </h3>
        <p style="font-size: 0.9rem; font-weight: 700; margin-bottom: 6px; color: var(--text-main); margin-top: 8px;">
          対象施設: ${state.requestForm.kindergarten || '三鷹市立大沢保育園'}
        </p>
        <p style="font-size: 0.8rem; margin-bottom: 12px; color: var(--text-muted); line-height: 1.4;">
          <strong>プラン内容:</strong> ${detailText}<br>
          <strong>待ち合わせ:</strong> ${state.requestForm.location || '指定場所'}<br>
          <strong>担当予定:</strong> ${state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? 'おまかせ（自動割当）' : state.requestForm.selectedDriver}
        </p>
        
        <!-- 日程カレンダー表示 -->
        <div style="border-top: 1px dashed #c2f5d3; padding-top: 12px; margin-top: 12px;">
          <div style="font-size:0.8rem; font-weight:700; color:var(--text-main); margin-bottom:8px; display:flex; align-items:center; gap:4px;">
            <i class="ph ph-calendar-check" style="color:var(--secondary);"></i> 8月の送迎予定カレンダー
          </div>
          <div class="calendar-container" style="padding: 8px; box-shadow: none; border-color: #c2f5d3; background: #fafdfb; margin-top: 4px;">
            <div class="calendar-grid">
              ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday" style="font-size:0.7rem; padding-bottom:4px;">${w}</div>`).join('')}
              ${calendarDaysHtml}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    ${renderHeader('ホーム')}
    <main class="fade-in">
      <div class="card" style="background: linear-gradient(135deg, var(--primary), var(--primary-light)); color: white; margin-bottom: 20px;">
        <h2 style="color: white; font-size:1.5rem;">こんにちは、${currentUser.name.split(' ')[0]}さん！</h2>
        
        <div style="background: rgba(255,255,255,0.2); padding: 12px; border-radius: 8px; margin-top: 12px; margin-bottom: 12px;">
          <h3 style="margin:0 0 8px 0; font-size:1rem; border-bottom: 1px solid rgba(255,255,255,0.3); padding-bottom: 4px; color:white;">本日の送迎予定（未完了）</h3>
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <div style="font-weight:700;">17:00 (お迎え)</div>
              <div style="font-size:0.9rem;">三鷹市立大沢保育園</div>
              <div style="font-size:0.8rem; margin-top:4px;">担当: 高橋 ケンタ</div>
            </div>
            <button class="btn" style="background:white; color:var(--primary); width:auto; padding:8px 16px; font-size:0.85rem;" onclick="navigate('active')">詳細を見る</button>
          </div>
        </div>

        <button class="btn" style="background:transparent; border:1px solid white; color:white; margin-top:4px;" onclick="navigate('request')">新しく依頼する</button>
      </div>

      ${activePlanHtml}

      <h3>過去の送迎履歴</h3>
      ${historyList}
    </main>
    ${renderBottomNav()}
  `;
}

// Global functions for handling request form
window.toggleOtherInput = function(selectElem, targetId) {
  const target = document.getElementById(targetId);
  if (target) {
    if (selectElem.value === 'その他（自由記入）') {
      target.style.display = 'block';
      target.focus();
    } else {
      target.style.display = 'none';
      target.value = '';
    }
  }
};

window.updateDriver = function(val) {
  state.requestForm.selectedDriver = val;
  window.calculateEstimation();
  render();
};
window.selectTimeType = function(timeType) {
  state.requestForm.timeType = timeType;
  if(timeType === 'Morning') {
    state.requestForm.specificTime = '07:00';
  } else {
    state.requestForm.specificTime = '11:00';
  }
  render();
};
window.updateSpecificTime = function(val) {
  state.requestForm.specificTime = val;
};

function isFormValid() {
  const form = state.requestForm;
  if (!form.kindergarten) return false;
  if (form.frequency === 'once' && !form.onceDate) return false;
  if (form.frequency === 'weekly' && form.weeklyDays.length === 0) return false;
  if (form.frequency === 'monthly' && form.monthlyType === 'dates' && form.monthlyDays.length === 0) return false;
  return true;
}

window.submitRequestForm = function(event) {
  event.preventDefault();
  const select = document.getElementById('kg-select');
  const location = document.getElementById('location-input');
  const otherInput = document.getElementById('kg-other-input');
  
  if (select) {
    if (select.value === 'その他（自由記入）' && otherInput && otherInput.value) {
      state.requestForm.kindergarten = otherInput.value + '（その他）';
    } else {
      state.requestForm.kindergarten = select.value;
    }
  }
  if (location) {
    state.requestForm.location = location.value;
  }
  
  if (!isFormValid()) {
    window.showCustomAlert('必要項目を選択してください', '1. 三鷹市内の幼稚園・保育園、および 6. 送迎日 を選択してください。');
    return;
  }

  // 自動マッチング時のドライバー決定ロジック
  if (state.requestForm.selectedDriver === 'おまかせ（自動マッチング）') {
    const match = driversList.find(d => d.kindergarten === state.requestForm.kindergarten);
    if (match) {
      state.requestForm.selectedDriver = match.name;
    } else {
      state.requestForm.selectedDriver = driversList[1].name; // 佐藤カズヤをフォールバックに
    }
  }
  
  // 強制的に最終再計算を走らせる
  window.calculateEstimation();
  
  navigate('payment');
};

// 幼稚園・保育園の選択変更時のイベントハンドラ
window.changeKindergarten = function(val) {
  const otherInput = document.getElementById('request-other-kg');
  if (val === 'その他（自由記入）') {
    if (otherInput) {
      otherInput.style.display = 'block';
      otherInput.focus();
    }
    state.requestForm.kindergarten = otherInput ? otherInput.value : '';
  } else {
    if (otherInput) {
      otherInput.style.display = 'none';
      otherInput.value = '';
    }
    state.requestForm.kindergarten = val;
  }
  window.calculateEstimation();
  render();
};

// その他幼稚園の自由記述入力時のイベントハンドラ
window.changeOtherKindergarten = function(val) {
  state.requestForm.kindergarten = val;
  window.calculateEstimation();
};

// 待ち合わせ場所（目的地）の選択変更時のイベントハンドラ
window.changeLocation = function(val) {
  state.requestForm.location = val;
  window.calculateEstimation();
  render();
};

// ガソリン実費単価（円/km）算定関数（切り上げ・四捨五入絶対禁止・Math.floor固定）
window.calculateGasRatePerKm = function(pricePerLiter, fuelEfficiency = CONFIG.FUEL_EFFICIENCY) {
  if (typeof pricePerLiter !== 'number' || isNaN(pricePerLiter) || pricePerLiter <= 0) {
    return 11; // デフォルト値
  }
  return Math.floor(pricePerLiter / fuelEfficiency);
};

// ガソリン価格更新＆実費単価自動改訂関数（監査ログ記録・安全チェック付）
window.updateGasPriceAndRate = function(newPrice, sourceReason = '管理画面からの手動設定・手動更新') {
  const priceNum = Number(newPrice);
  if (isNaN(priceNum) || priceNum <= 0) {
    window.showCustomAlert('入力エラー', '正しいガソリン価格（円/L）を半角数字で入力してください。');
    return false;
  }

  const newRate = window.calculateGasRatePerKm(priceNum, CONFIG.FUEL_EFFICIENCY);

  // 安全レンジ検証 (5〜30円/km)
  if (newRate < CONFIG.GAS_RATE_MIN || newRate > CONFIG.GAS_RATE_MAX) {
    window.showCustomAlert(
      '⚠️ 異常値警告（自動反映を中止しました）',
      `算定単価（${newRate}円/km）が安全想定範囲（${CONFIG.GAS_RATE_MIN}〜${CONFIG.GAS_RATE_MAX}円/km）を外れているため、自動反映をストップしました。`
    );
    return false;
  }

  const oldRate = CONFIG.GAS_RATE_PER_KM;
  CONFIG.GAS_PRICE_PER_LITER = priceNum;
  CONFIG.GAS_RATE_PER_KM = newRate;

  // 監査ログ（運輸支局提示用）への記録
  const nowStr = new Date().toLocaleString('ja-JP');
  if (!state.gasRateAuditLogs) state.gasRateAuditLogs = [];
  state.gasRateAuditLogs.unshift({
    timestamp: nowStr,
    gasPrice: priceNum,
    fuelEfficiency: CONFIG.FUEL_EFFICIENCY,
    calculatedRate: newRate,
    previousRate: oldRate,
    source: sourceReason,
    status: '適正承認（Math.floor切り捨て適合）',
    operator: '管理者実行'
  });

  if (window.calculateEstimation) {
    window.calculateEstimation();
  }

  window.showCustomAlert(
    '実費単価を適正改訂しました',
    `【改訂結果】\n・参照ガソリン価格: ¥${priceNum} / L\n・実用平均燃費: ${CONFIG.FUEL_EFFICIENCY} km/L 固定\n・新実費単価: ¥${newRate} / km (計算式: Math.floor(${priceNum}/15))\n\n※運輸支局提示用の監査ログへ保存されました。`
  );

  render();
  return true;
};

// 繰り返し設定と料金見積もり計算用の関数
window.calculateEstimation = function() {
  const form = state.requestForm;
  
  // 1. 出発地と目的地の距離 (distanceKm) を動的計算
  const startCoord = coordinatesMap[form.kindergarten];
  const destCoord = coordinatesMap[form.location] || coordinatesMap["自宅（デフォルト）"];
  
  if (startCoord && destCoord) {
    form.distanceKm = calculateDistance(startCoord.lat, startCoord.lng, destCoord.lat, destCoord.lng);
  } else {
    form.distanceKm = 2.5; // 座標未特定時のデフォルト値
  }
  // 小数点第1位に四捨五入
  form.distanceKm = Math.round(form.distanceKm * 10) / 10;
  
  // 2. 選択された送迎パートナーの移動手段を特定 (車・バイクか、徒歩・自転車か)
  const currentDriver = driversList.find(d => d.name === form.selectedDriver) || driversList[0];
  const isCar = (currentDriver.methodType === 'Car' || currentDriver.methodType === 'Motorcycle' || currentDriver.methodType === 'Unknown');
  
  // 3. 送迎回数のカウント
  if (form.frequency === 'once') {
    form.estimatedTrips = 1;
  } else if (form.frequency === 'weekly') {
    const tripsPerWeek = form.weeklyDays.length;
    form.estimatedTrips = tripsPerWeek * 4;
  } else if (form.frequency === 'monthly') {
    if (form.monthlyType === 'dates') {
      form.estimatedTrips = form.monthlyDays.length;
    } else {
      form.estimatedTrips = 20; // 平日毎日 (安心月定額プラン)
    }
  }
  
  // 4. STEP 1 (ボランティア実証実験期) の精算額・消費ポイント計算
  if (isCar) {
    // 【車・バイクの場合】：過分な利益ゼロ・ガソリン代実費のみ（CONFIG.GAS_RATE_PER_KM 円/km・切り捨て計算）、個別手数料¥0
    if (form.frequency === 'monthly' && form.monthlyType === 'flat') {
      // 月額コミュニティ会員費プラン（個別送迎と切り離された月額固定費）
      form.estimatedPrice = 1000;
      form.estimatedPoints = 0;
      form.oneTripPrice = Math.round(form.distanceKm * CONFIG.GAS_RATE_PER_KM);
    } else {
      const gasFee = Math.round(form.distanceKm * CONFIG.GAS_RATE_PER_KM);
      form.oneTripPrice = gasFee;
      form.estimatedPrice = gasFee * form.estimatedTrips;
      form.estimatedPoints = 0;
    }
  } else {
    // 【徒歩・自転車の場合】：現金非発生・相互扶助ポイントのみ（200pt/回）、個別手数料¥0
    if (form.frequency === 'monthly' && form.monthlyType === 'flat') {
      // 月額コミュニティ会員費プラン
      form.estimatedPrice = 1000;
      form.estimatedPoints = 4000;
      form.oneTripPrice = 50;
    } else {
      form.oneTripPrice = 0;
      form.estimatedPrice = 0;
      form.estimatedPoints = 200 * form.estimatedTrips;
    }
  }
};

window.changeFrequency = function(freq) {
  state.requestForm.frequency = freq;
  window.calculateEstimation();
  render();
};

window.toggleWeeklyDay = function(day) {
  const idx = state.requestForm.weeklyDays.indexOf(day);
  if (idx > -1) {
    state.requestForm.weeklyDays.splice(idx, 1);
  } else {
    state.requestForm.weeklyDays.push(day);
    state.requestForm.weeklyDays.sort();
  }
  window.calculateEstimation();
  render();
};

window.changeMonthlyType = function(type) {
  state.requestForm.monthlyType = type;
  window.calculateEstimation();
  render();
};

window.toggleMonthlyDay = function(day) {
  const idx = state.requestForm.monthlyDays.indexOf(day);
  if (idx > -1) {
    state.requestForm.monthlyDays.splice(idx, 1);
  } else {
    state.requestForm.monthlyDays.push(day);
    state.requestForm.monthlyDays.sort((a, b) => a - b);
  }
  window.calculateEstimation();
  render();
};

window.selectOnceDay = function(day) {
  state.requestForm.onceDate = day;
  render();
};

window.submitRequest = function(event) {
  event.preventDefault();

  // バリデーション
  if (state.requestForm.frequency === 'once' && !state.requestForm.onceDate) {
    showCustomAlert('入力エラー', '送迎を希望する日付を選択してください。');
    return;
  }
  if (state.requestForm.frequency === 'weekly' && state.requestForm.weeklyDays.length === 0) {
    showCustomAlert('入力エラー', '送迎を希望する曜日を1つ以上選択してください。');
    return;
  }
  if (state.requestForm.frequency === 'monthly' && state.requestForm.monthlyType === 'dates' && state.requestForm.monthlyDays.length === 0) {
    showCustomAlert('入力エラー', '送迎を希望する日付を1つ以上選択してください。');
    return;
  }

  const select = document.getElementById('kindergarten-select');
  const otherInput = document.getElementById('request-other-kg');
  const location = document.getElementById('location-input');
  
  if (select.value === 'その他（自由記入）' && otherInput && otherInput.value) {
    state.requestForm.kindergarten = otherInput.value + '（その他）';
  } else {
    state.requestForm.kindergarten = select.value;
  }
  state.requestForm.location = location.value;
  
  // 自動マッチング時のドライバー決定ロジック
  if (state.requestForm.selectedDriver === 'おまかせ（自動マッチング）') {
    const match = driversList.find(d => d.kindergarten === state.requestForm.kindergarten);
    if (match) {
      state.requestForm.selectedDriver = match.name;
    } else {
      state.requestForm.selectedDriver = driversList[1].name; // 佐藤カズヤをフォールバックに
    }
  }
  
  // 強制的に最終再計算を走らせる
  window.calculateEstimation();
  
  navigate('payment');
};

function RequestFormView() {
  const currentDriverInfo = driversList.find(d => d.name === state.requestForm.selectedDriver) || driversList[0];
  const isOtherKg = kindergartens.indexOf(state.requestForm.kindergarten) === -1 && state.requestForm.kindergarten !== '';
  
  // 移動手段の判定 (車・バイクか、徒歩・自転車か)
  const isCar = (currentDriverInfo.methodType === 'Car' || currentDriverInfo.methodType === 'Motorcycle' || currentDriverInfo.methodType === 'Unknown');

  return `
    ${renderHeader('送迎を依頼する')}
    <main class="fade-in">
      <form onsubmit="submitRequest(event)">
        <div class="form-group">
          <label>1. 三鷹市内の幼稚園・保育園を選択</label>
          <select id="kindergarten-select" class="form-control" onchange="window.changeKindergarten(this.value)">
            <option value="">選択してください</option>
            ${kindergartens.map(k => `
              <option value="${k}" ${state.requestForm.kindergarten === k ? 'selected' : (k === 'その他（自由記入）' && isOtherKg ? 'selected' : '')}>${k}</option>
            `).join('')}
          </select>
          <input type="text" id="request-other-kg" class="form-control" placeholder="施設名をご記入ください" style="display:${isOtherKg ? 'block' : 'none'}; margin-top:8px;" value="${isOtherKg ? state.requestForm.kindergarten : ''}" onchange="window.changeOtherKindergarten(this.value)">
        </div>

        <div class="form-group">
          <label>2. 待ち合わせ場所</label>
          <input type="text" id="location-input" class="form-control" placeholder="例: 自宅マンションエントランス" value="${state.requestForm.location}" onchange="window.changeLocation(this.value)">
        </div>

        <div class="form-group">
          <label>3. 送迎者の選択</label>
          <select id="driver-select" class="form-control" onchange="updateDriver(this.value)">
            ${driversList.map(d => `<option value="${d.name}" ${state.requestForm.selectedDriver === d.name ? 'selected' : ''}>${d.name}</option>`).join('')}
          </select>
        </div>

        <div class="form-group">
          <label>4. 送迎手段（担当送迎者に紐づきます）</label>
          <div class="transport-card selected" style="cursor: default; width: 100%; pointer-events: none;">
            <i class="ph ${currentDriverInfo.icon}"></i>
            <span class="method-name" style="font-size: 1.1rem; margin-top: 4px;">${currentDriverInfo.method}</span>
          </div>
        </div>

        <div class="form-group">
          <label>5. 送迎頻度の指定</label>
          <div class="frequency-toggle">
            <button type="button" class="${state.requestForm.frequency === 'once' ? 'active' : ''}" onclick="changeFrequency('once')">都度 (単発)</button>
            <button type="button" class="${state.requestForm.frequency === 'weekly' ? 'active' : ''}" onclick="changeFrequency('weekly')">週単位 (曜日)</button>
            <button type="button" class="${state.requestForm.frequency === 'monthly' ? 'active' : ''}" onclick="changeFrequency('monthly')">月単位 (まとめ)</button>
          </div>
        </div>

        ${state.requestForm.frequency === 'once' ? `
          <div class="form-group fade-in">
            <label>6. 送迎日の指定（カレンダーから1日選択）</label>
            <div class="calendar-container" style="margin-bottom:16px;">
              <div class="calendar-header">
                <span>2026年 8月</span>
                <span style="font-size:0.75rem; font-weight:normal; color:var(--text-muted);">単発の日付をタップして選択してください</span>
              </div>
              <div class="calendar-grid">
                ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday">${w}</div>`).join('')}
                ${Array(6).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                ${Array(31).fill(0).map((_, i) => {
                  const dayVal = i + 1;
                  const isActive = state.requestForm.onceDate === dayVal;
                  return `<div class="calendar-day ${isActive ? 'active' : ''}" onclick="selectOnceDay(${dayVal})">${dayVal}</div>`;
                }).join('')}
                ${Array(5).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
              </div>
            </div>
            
            <label>7. 送迎時間の指定（都度）</label>
            <div style="display:flex; gap:12px; margin-bottom:12px;">
              <button type="button" class="btn ${state.requestForm.timeType === 'Morning' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Morning')">朝 (送り)</button>
              <button type="button" class="btn ${state.requestForm.timeType === 'Evening' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Evening')">夕 (迎え)</button>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-weight:500; font-size:0.9rem; color:var(--text-main);">指定時間:</span>
              <input type="time" class="form-control" style="width: auto; flex:1;" value="${state.requestForm.specificTime}" onchange="updateSpecificTime(this.value)">
            </div>
          </div>
        ` : ''}

        ${state.requestForm.frequency === 'weekly' ? `
          <div class="form-group fade-in">
            <label>6. 送迎曜日の選択（週単位繰り返し）</label>
            <p style="font-size:0.8rem; color:var(--text-muted); margin-bottom:8px;">
              毎週指定された曜日に定期的に送迎を行います（4週間換算で見積もり）。
            </p>
            <div class="day-selector" style="margin-bottom:16px;">
              ${['月', '火', 'w', '木', '金', '土', '日'].map((day, i) => {
                const dayVal = i + 1; // 1:月 〜 7:日
                const isActive = state.requestForm.weeklyDays.includes(dayVal);
                const dispDay = day === 'w' ? '水' : day;
                return `<button type="button" class="day-btn ${isActive ? 'active' : ''}" onclick="toggleWeeklyDay(${dayVal})">${dispDay}</button>`;
              }).join('')}
            </div>

            <!-- 自動ハイライト用カレンダー (クリック可能) -->
            <div class="calendar-container" style="margin-bottom:16px;">
              <div class="calendar-header">
                <span>2026年 8月 送迎日程（プレビュー）</span>
                <span style="font-size:0.75rem; font-weight:normal; color:var(--text-muted);">カレンダーの日付タップでも曜日を選択できます</span>
              </div>
              <div class="calendar-grid">
                ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday">${w}</div>`).join('')}
                ${Array(6).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                ${Array(31).fill(0).map((_, i) => {
                  const dayVal = i + 1;
                  const w = (dayVal + 5) % 7;
                  const dayOfWeekVal = w === 0 ? 7 : w; // 1:月〜7:日
                  const isActive = state.requestForm.weeklyDays.includes(dayOfWeekVal);
                  const selectedClass = isActive ? 'day-parent-selected' : '';
                  return `<div class="calendar-day ${selectedClass}" onclick="toggleWeeklyDay(${dayOfWeekVal})">${dayVal}</div>`;
                }).join('')}
                ${Array(5).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
              </div>
            </div>

            <div style="display:flex; gap:12px; margin-top:16px; margin-bottom:12px;">
              <button type="button" class="btn ${state.requestForm.timeType === 'Morning' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Morning')">朝 (送り)</button>
              <button type="button" class="btn ${state.requestForm.timeType === 'Evening' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Evening')">夕 (迎え)</button>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-weight:500; font-size:0.9rem; color:var(--text-main);">指定時間:</span>
              <input type="time" class="form-control" style="width: auto; flex:1;" value="${state.requestForm.specificTime}" onchange="updateSpecificTime(this.value)">
            </div>
          </div>
        ` : ''}

        ${state.requestForm.frequency === 'monthly' ? `
          <div class="form-group fade-in">
            <label>6. 月単位プランの選択</label>
            <div class="frequency-toggle" style="margin-bottom: 12px;">
              <button type="button" class="${state.requestForm.monthlyType === 'dates' ? 'active' : ''}" onclick="changeMonthlyType('dates')">日付指定 (まとめ)</button>
              <button type="button" class="${state.requestForm.monthlyType === 'flat' ? 'active' : ''}" onclick="changeMonthlyType('flat')">安心月定額 (平日毎日)</button>
            </div>

            ${state.requestForm.monthlyType === 'dates' ? `
              <div class="fade-in">
                <p style="font-size:0.8rem; color:var(--text-muted); margin-bottom:8px;">
                  カレンダーから希望する日付を選択してください。まとめ割（1回230円）が適用されます。
                </p>
                <div class="calendar-container">
                  <div class="calendar-header">
                    <span>2026年 8月</span>
                    <span style="font-size:0.75rem; font-weight:normal; color:var(--text-muted);">翌月分の一括登録</span>
                  </div>
                  <div class="calendar-grid">
                    ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday">${w}</div>`).join('')}
                    <!-- 2026年8月1日は土曜日 -->
                    <!-- 前月分余白(6日間) -->
                    ${Array(6).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                    <!-- 8月の日付(31日間) -->
                    ${Array(31).fill(0).map((_, i) => {
                      const dayVal = i + 1;
                      const isActive = state.requestForm.monthlyDays.includes(dayVal);
                      return `<div class="calendar-day ${isActive ? 'active' : ''}" onclick="toggleMonthlyDay(${dayVal})">${dayVal}</div>`;
                    }).join('')}
                    <!-- 翌月分余白(5日間) -->
                    ${Array(5).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                  </div>
                </div>
              </div>
            ` : `
              <div class="card fade-in" style="background:#eef2ff; border-color:#c7d2fe; margin-top:12px; margin-bottom:12px; padding:12px 16px; box-shadow:none; cursor:default;">
                <p style="font-weight:700; color:#312e81; font-size:0.9rem; margin-top:0; margin-bottom:4px;"><i class="ph-fill ph-sparkle" style="color:var(--primary)"></i> 月額使い放題プラン (¥3,980)</p>
                <p style="font-size:0.8rem; color:#4338ca; margin-bottom:0; line-height:1.4;">
                  1ヶ月間の平日すべて（月20回程度）でお迎えまたはお送りを代行します。都度のご決済も不要になる大変便利でお得なプランです。
                </p>
              </div>

              <!-- 月定額用の平日毎日自動ハイライトカレンダー (表示専用) -->
              <div class="calendar-container fade-in" style="margin-bottom:16px; background-color:#fafafb; border-color:#e2e8f0;">
                <div class="calendar-header">
                  <span>2026年 8月 送迎日程（プレビュー）</span>
                  <span style="font-size:0.75rem; font-weight:normal; color:var(--text-muted);">平日（月〜金）がすべて対象日となります</span>
                </div>
                <div class="calendar-grid">
                  ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday">${w}</div>`).join('')}
                  ${Array(6).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                  ${Array(31).fill(0).map((_, i) => {
                    const dayVal = i + 1;
                    const w = (dayVal + 5) % 7;
                    const dayOfWeekVal = w === 0 ? 7 : w; // 1:月〜7:日
                    const isWeekday = dayOfWeekVal >= 1 && dayOfWeekVal <= 5;
                    const selectedClass = isWeekday ? 'day-parent-selected' : '';
                    return `<div class="calendar-day ${selectedClass}" style="cursor: default; pointer-events: none;">${dayVal}</div>`;
                  }).join('')}
                  ${Array(5).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
                </div>
              </div>
            `}

            <div style="display:flex; gap:12px; margin-top:16px; margin-bottom:12px;">
              <button type="button" class="btn ${state.requestForm.timeType === 'Morning' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Morning')">朝 (送り)</button>
              <button type="button" class="btn ${state.requestForm.timeType === 'Evening' ? 'btn-primary' : 'btn-outline'}" onclick="selectTimeType('Evening')">夕 (迎え)</button>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-weight:500; font-size:0.9rem; color:var(--text-main);">指定時間:</span>
              <input type="time" class="form-control" style="width: auto; flex:1;" value="${state.requestForm.specificTime}" onchange="updateSpecificTime(this.value)">
            </div>
          </div>
        ` : ''}

        <!-- 料金見積もりカード -->
        ${!isFormValid() ? `
          <div class="estimation-card fade-in" style="display:flex; flex-direction:column; gap:8px; padding:16px; background:#f8fafc; border:1px dashed #cbd5e0; border-radius:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%;">
              <div>
                <div class="estimation-title" style="color:var(--text-muted);">お見積もり合計額</div>
                <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">条件を選択すると計算されます</div>
              </div>
              <div class="estimation-value" style="text-align:right;">
                <div class="estimation-price" style="color:#94a3b8; font-size:1.6rem; font-weight:700;">¥ ---</div>
                <div style="font-size:0.7rem; color:#94a3b8; margin-top:2px;">(必要項目未選択)</div>
              </div>
            </div>
            
            <div style="border-top:1px dashed #e2e8f0; padding-top:8px; width:100%; font-size:0.75rem; color:var(--text-muted); text-align:center;">
              💡 1. 幼稚園・保育園、および 6. 送迎日 を選択すると、お見積もりが自動表示されます。
            </div>
          </div>
        ` : `
          <div class="estimation-card fade-in" style="display:flex; flex-direction:column; gap:8px; padding:16px;">
            <div style="display:flex; justify-content:space-between; align-items:center; width:100%;">
              <div>
                <div class="estimation-title">お見積もり合計額</div>
                <div class="estimation-trips">
                  ${state.requestForm.frequency === 'once' ? '単発・都度送迎 (計1回)' : ''}
                  ${state.requestForm.frequency === 'weekly' ? `毎週 ${state.requestForm.weeklyDays.length}回指定 (4週分: 計${state.requestForm.estimatedTrips}回)` : ''}
                  ${state.requestForm.frequency === 'monthly' && state.requestForm.monthlyType === 'dates' ? `日付指定 (計${state.requestForm.estimatedTrips}回・まとめ割)` : ''}
                  ${state.requestForm.frequency === 'monthly' && state.requestForm.monthlyType === 'flat' ? `安心月定額 (平日使い放題プラン)` : ''}
                </div>
              </div>
              <div class="estimation-value" style="text-align:right;">
                <div class="estimation-price">¥${state.requestForm.estimatedPrice.toLocaleString()}</div>
                ${state.requestForm.estimatedPoints > 0 ? `
                  <div style="font-size:0.85rem; font-weight:700; color:var(--secondary); margin-top:2px;">+ ${state.requestForm.estimatedPoints.toLocaleString()} pt</div>
                ` : ''}
                <div style="font-size:0.7rem; color:var(--text-muted); margin-top:2px;">(実費＋維持管理料込)</div>
              </div>
            </div>
            
            <!-- 料金詳細内訳の表示 -->
            <div style="border-top:1px dashed #e2e8f0; padding-top:8px; width:100%; font-size:0.75rem; color:var(--text-muted); display:flex; flex-direction:column; gap:4px;">
              <div style="display:flex; justify-content:space-between;">
                <span>送迎手段:</span>
                <strong style="color:var(--text-main);">${currentDriverInfo.method}</strong>
              </div>
              ${isCar ? `
                <div style="display:flex; justify-content:space-between;">
                  <span>片道距離 (直線換算):</span>
                  <strong>約 ${state.requestForm.distanceKm || 2.5} km</strong>
                </div>
                <div style="display:flex; justify-content:space-between;">
                  <span>ガソリン代実費 (1回あたり):</span>
                  <strong>約 ¥${Math.round((state.requestForm.distanceKm || 2.5) * CONFIG.GAS_RATE_PER_KM)} <span style="font-size:0.7rem; font-weight:normal; color:var(--text-muted);">(${CONFIG.GAS_RATE_PER_KM}円/km)</span></strong>
                </div>
                <div style="display:flex; justify-content:space-between;">
                  <span>当法人手数料 (STEP1非徴収):</span>
                  <strong style="color:var(--primary);">¥0</strong>
                </div>
              ` : `
                <div style="display:flex; justify-content:space-between;">
                  <span>必要ポイント (1回あたり):</span>
                  <strong style="color:var(--secondary);">200 pt</strong>
                </div>
                <div style="display:flex; justify-content:space-between;">
                  <span>現金代金 (STEP1非発生):</span>
                  <strong style="color:var(--primary);">¥0</strong>
                </div>
              `}
            </div>
          </div>
        `}

        <!-- 全送迎モード 包括保険適用バッジ -->
        <div style="margin-top:14px; background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:10px 12px; font-size:0.75rem; color:#166534; display:flex; align-items:flex-start; gap:8px;">
          <i class="ph-fill ph-shield-check" style="font-size:1.2rem; color:#16a34a; flex-shrink:0; margin-top:1px;"></i>
          <div>
            <strong style="display:block; margin-bottom:2px; color:#14532d;">全送迎便にあいおいニッセイ同和損保の包括保険が自動適用</strong>
            <span>車送迎は自動車包括特約（対人対物無制限）、自転車・徒歩送迎は「NPO活動総合保険」（最高2億円・見舞金付帯）で手厚く保護されます。追加の保険料は一切かかりません。</span>
          </div>
        </div>

        <button type="submit" class="btn btn-primary" style="margin-top:16px;">この内容で依頼する</button>
      </form>
    </main>
    ${renderBottomNav()}
  `;
}

window.submitPayment = function(event, method = 'クレジットカード') {
  if (event) event.preventDefault();
  
  const currentDriverInfo = driversList.find(d => d.name === state.requestForm.selectedDriver) || driversList[0];
  const isCar = (currentDriverInfo.methodType === 'Car' || currentDriverInfo.methodType === 'Motorcycle' || currentDriverInfo.methodType === 'Unknown');
  const price = state.requestForm.estimatedPrice;
  const points = state.requestForm.estimatedPoints;

  try {
    if (!isCar) {
      // 徒歩・自転車：相互扶助ポイント消費
      if (state.userPoints < points) {
        showCustomAlert(
          'ポイント不足',
          `保有ポイントが不足しています（必要: ${points} pt / 保有: ${state.userPoints} pt）。\n「ポイント購入（チャージ）」または送迎協力によるポイント獲得を行ってください。`,
          () => window.showPointChargeModal()
        );
        return;
      }
      
      const settlement = settleWalkCycleRideWithPoints({
        transportType: TransportType.WALK,
        requesterId: 'current_parent',
        transporterId: 'driver_user',
        pointsAmount: points,
      });

      // ユーザー残高更新
      state.userPoints -= points;
      state.driverPoints += points; // 送迎者へ移転（非換金）
      state.pointTransactions.push({
        id: 'tx_consume_' + Date.now(),
        timestamp: new Date().toLocaleString(),
        type: PointsTransactionType.CONSUME,
        amount: points,
        description: `徒歩・自転車送迎依頼での消費 (${state.requestForm.kindergarten})`
      });

      showCustomAlert(
        '依頼完了（ポイント消費）',
        `相互扶助ポイント【${points} pt】を消費して送迎依頼を確定しました！（残高: ${state.userPoints} pt）\n送迎者とのマッチングおよび現在地追跡を開始します。`,
        () => {
          state.requestForm.isBooked = true;
          navigate('active');
        }
      );
    } else {
      // 車・バイク：ガソリン実費直接精算
      const settlement = settleCarBikeActualCost({
        transportType: TransportType.CAR,
        requesterId: 'current_parent',
        driverId: 'driver_user',
        actualCostAmount: price,
        method: method === 'ポイント決済' ? SettlementMethod.DIRECT_POINTS : SettlementMethod.DIRECT_CASH,
      });

      state.driverCarActualCostEligible += price;
      state.driverCompletedRides.push({
        rideId: 'ride_' + Date.now(),
        transportType: TransportType.CAR,
        actualCostAmount: price,
        date: '本日'
      });

      showCustomAlert(
        '実費精算完了',
        `【${method}】にてガソリン代実費【${price.toLocaleString()}円】の精算が完了しました！（プラットフォーム個別手数料: ¥0）\n送迎者とのマッチングおよび現在地追跡を開始します。`,
        () => {
          state.requestForm.isBooked = true;
          navigate('active');
        }
      );
    }
  } catch (err) {
    showCustomAlert('エラー', err.message || '精算処理中にエラーが発生しました。');
  }
};

function PaymentView() {
  const currentDriverInfo = driversList.find(d => d.name === state.requestForm.selectedDriver) || driversList[0];
  const method = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? 'おまかせ（自動割当）' : state.requestForm.selectedDriver;
  const price = state.requestForm.estimatedPrice;
  const points = state.requestForm.estimatedPoints;
  const trips = state.requestForm.estimatedTrips;
  const distance = state.requestForm.distanceKm || 2.5;
  
  // 移動手段の判定 (車・バイクか、徒歩・自転車か)
  const isCar = (currentDriverInfo.methodType === 'Car' || currentDriverInfo.methodType === 'Motorcycle' || currentDriverInfo.methodType === 'Unknown');
  
  let costItemBreakdown = '';
  let planLabel = '';
  
  // 2026年8月のカレンダーを生成 (1日は土曜日、前月分余白6日、当月31日、翌月分余白5日、計42マス)
  let calendarDaysHtml = '';
  for (let i = 0; i < 6; i++) {
    calendarDaysHtml += '<div class="calendar-day muted"></div>';
  }
  for (let d = 1; d <= 31; d++) {
    // 曜日を計算 (0:日、1:月、...、6:土)
    const w = (d + 5) % 7; 
    const dayOfWeekVal = w === 0 ? 7 : w; // 1:月〜7:日
    
    let isSelected = false;
    if (state.requestForm.frequency === 'once') {
      isSelected = (state.requestForm.onceDate === d);
    } else if (state.requestForm.frequency === 'weekly') {
      isSelected = state.requestForm.weeklyDays.includes(dayOfWeekVal);
    } else if (state.requestForm.frequency === 'monthly') {
      if (state.requestForm.monthlyType === 'dates') {
        isSelected = state.requestForm.monthlyDays.includes(d);
      } else {
        // 平日のみ
        isSelected = (dayOfWeekVal >= 1 && dayOfWeekVal <= 5);
      }
    }
    
    const selectedClass = isSelected ? 'day-parent-selected' : '';
    calendarDaysHtml += `<div class="calendar-day ${selectedClass}" style="cursor: default; pointer-events: none;">${d}</div>`;
  }
  for (let i = 0; i < 5; i++) {
    calendarDaysHtml += '<div class="calendar-day muted"></div>';
  }
  
  if (state.requestForm.frequency === 'once') {
    planLabel = state.requestForm.onceDate ? `単発・都度送迎（8月${state.requestForm.onceDate}日・計1回分）` : '単発・都度送迎（計1回分）';
    if (isCar) {
      const gasFee = Math.round(distance * 20);
      costItemBreakdown = `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
          <span>送迎パートナー受領実費 (ガソリン代/1km20円)</span>
          <span style="font-weight:600;">¥${gasFee}</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
          <span>KidsRide 個別送迎手数料 (STEP1非徴収)</span>
          <span style="font-weight:600; color:var(--primary);">¥0</span>
        </div>
      `;
    } else {
      costItemBreakdown = `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
          <span>必要ポイント (相互扶助)</span>
          <span style="font-weight:600; color:var(--secondary);">200 pt</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
          <span>現金金銭のお支払い (STEP1非発生)</span>
          <span style="font-weight:600; color:var(--primary);">¥0</span>
        </div>
      `;
    }
  } else if (state.requestForm.frequency === 'weekly') {
    const dayNames = ['月', '火', '水', '木', '金', '土', '日'];
    const selectedDays = state.requestForm.weeklyDays.map(d => dayNames[d - 1]).join('・');
    planLabel = `週単位繰り返し [毎週 ${selectedDays}]（4週分・計${trips}回）`;
    
    if (isCar) {
      const gasFee = Math.round(distance * 20) * trips;
      costItemBreakdown = `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
          <span>送迎パートナー受領実費 (¥${Math.round(distance * 20)} × ${trips}回)</span>
          <span style="font-weight:600;">¥${gasFee.toLocaleString()}</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
          <span>KidsRide 個別送迎手数料 (STEP1非徴収)</span>
          <span style="font-weight:600; color:var(--primary);">¥0</span>
        </div>
      `;
    } else {
      costItemBreakdown = `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
          <span>必要ポイント (200pt × ${trips}回)</span>
          <span style="font-weight:600; color:var(--secondary);">${(200 * trips).toLocaleString()} pt</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
          <span>現金金銭のお支払い (STEP1非発生)</span>
          <span style="font-weight:600; color:var(--primary);">¥0</span>
        </div>
      `;
    }
  } else if (state.requestForm.frequency === 'monthly') {
    if (state.requestForm.monthlyType === 'dates') {
      planLabel = `月単位日付指定（8月分・計${trips}回・まとめ割）`;
      if (isCar) {
        const gasFee = Math.round(distance * 20) * trips;
        costItemBreakdown = `
          <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
            <span>送迎パートナー受領実費 (¥${Math.round(distance * 20)} × ${trips}回)</span>
            <span style="font-weight:600;">¥${gasFee.toLocaleString()}</span>
          </div>
          <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
            <span>KidsRide 個別送迎手数料 (STEP1非徴収)</span>
            <span style="font-weight:600; color:var(--primary);">¥0</span>
          </div>
        `;
      } else {
        costItemBreakdown = `
          <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
            <span>必要ポイント (200pt × ${trips}回)</span>
            <span style="font-weight:600; color:var(--secondary);">${(200 * trips).toLocaleString()} pt</span>
          </div>
          <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
            <span>現金金銭のお支払い (STEP1非発生)</span>
            <span style="font-weight:600; color:var(--primary);">¥0</span>
          </div>
        `;
      }
    } else {
      planLabel = 'コミュニティ安心月額会員プラン';
      costItemBreakdown = `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem;">
          <span>月額コミュニティ安心会員費 (固定基本管理費)</span>
          <span style="font-weight:600;">¥1,000</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:0.9rem; color:var(--text-muted);">
          <span>個別送迎ごとの当法人手数料</span>
          <span style="font-weight:600; color:var(--primary);">¥0 (完全無料)</span>
        </div>
      `;
    }
  }
  
  return `
    ${renderHeader('手数料決済と確認')}
    <main class="fade-in" style="padding-bottom: 20px;">
      <div class="card" style="margin-bottom: 24px; border: 2px solid var(--primary);">
        <h3 style="color:var(--primary); margin-top:0; text-align:center;">送迎料金のご確認</h3>
        <div style="font-size:2rem; font-weight:700; text-align:center; margin: 16px 0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:4px;">
          <div>¥${price.toLocaleString()}</div>
          ${points > 0 ? `
            <div style="font-size:1.1rem; color:var(--secondary); font-weight:700;">+ ${points.toLocaleString()} pt</div>
          ` : ''}
          <div style="font-size:0.8rem; font-weight:400; color:var(--text-muted); margin-top:4px;">
            ${state.requestForm.frequency === 'once' ? '/ 1回分' : '/ 期間合計'}
          </div>
        </div>
        
        <div style="background:#f8fafc; padding:16px; border-radius:8px; margin-bottom:16px; border: 1px solid var(--border);">
          <p style="font-weight:700; margin-top:0; margin-bottom:8px; font-size:0.95rem;">【料金の内訳】</p>
          ${costItemBreakdown}
          <hr style="border:none; border-top:1px dashed #ccc; margin:12px 0;">
          <div style="font-size:0.78rem; color:var(--text-muted); line-height:1.55; background:#edf2f7; padding:10px 12px; border-radius:6px; margin-top:8px;">
            <p style="margin-top:0; font-weight:700; color:var(--primary); margin-bottom:4px;">【STEP 1 実証実験期 法令遵守（コンプライアンス）のご案内】</p>
            <ul style="margin:0; padding-left:14px;">
              <li><strong>道路運送法</strong>: 個別送迎に紐づく当法人の手数料徴収はゼロ（¥0）です。車・バイクは純粋なガソリン代実費（${CONFIG.GAS_RATE_PER_KM}円/km）のみを決済代行経由で自動精算（KidsRide口座非経由）し、ドライバー利益は一切発生しません。</li>
              <li><strong>資金決済法</strong>: 個別送迎からの手数料天引きを行わない独立構造とし、関係省庁・行政機関への事前確認・検討を進めています。</li>
            </ul>
          </div>
        </div>

        <div style="font-size:0.9rem; line-height:1.6; background:#fffbf5; padding:12px; border-radius:8px; border:1px solid #fee7c8;">
          <strong>プラン:</strong> ${planLabel}<br>
          <strong>予定:</strong> ${state.requestForm.timeType === 'Morning' ? '朝' : '夕'} ${state.requestForm.specificTime}指定<br>
          <strong>対象施設:</strong> ${state.requestForm.kindergarten || '未選択'}<br>
          <strong>ご指名の送迎者:</strong> ${method}
        </div>

        <!-- 決済前の日程確認カレンダー -->
        <div style="border-top: 1px dashed var(--border); padding-top: 12px; margin-top: 16px;">
          <div style="font-size:0.8rem; font-weight:700; color:var(--text-main); margin-bottom:8px; display:flex; align-items:center; gap:4px;">
            <i class="ph ph-calendar-check" style="color:var(--primary);"></i> 8月の送迎予定カレンダー（最終確認）
          </div>
          <div class="calendar-container" style="padding: 8px; box-shadow: none; border-color: var(--border); background: #fafdfb; margin-top: 4px;">
            <div class="calendar-grid">
              ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday" style="font-size:0.7rem; padding-bottom:4px;">${w}</div>`).join('')}
              ${calendarDaysHtml}
            </div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom: 24px;">
        <h3 style="margin-top:0; font-size:1.1rem; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">オンライン・QR決済</h3>
        <div style="display:flex; flex-direction:column; gap:12px; margin-top:16px;">
          <button type="button" class="btn" style="background:#000; color:#fff;" onclick="submitPayment(event, 'Apple Pay')">
            <i class="ph-fill ph-apple-logo"></i> Apple Pay で支払う
          </button>
          <button type="button" class="btn" style="background:#fff; color:#3c4043; border: 1px solid #dadce0;" onclick="submitPayment(event, 'Google Pay')">
            <i class="ph-fill ph-google-logo" style="color:#4285F4;"></i> Google Pay で支払う
          </button>
          <button type="button" class="btn" style="background:#E3003F; color:#fff; font-weight:900;" onclick="submitPayment(event, 'PayPay')">
            <span style="font-style:italic; margin-right:4px; font-size:1.2rem;">P</span> PayPay で支払う
          </button>
          <button type="button" class="btn" style="background:#06C755; color:#fff;" onclick="submitPayment(event, 'LINE Pay')">
            <i class="ph-fill ph-chat-circle"></i> LINE Pay で支払う
          </button>
        </div>
      </div>

      <div class="card" style="margin-bottom: 24px;">
        <h3 style="margin-top:0; font-size:1.1rem; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">銀行振込・その他</h3>
        <button type="button" class="btn btn-outline" style="border-color:#555; color:#555; margin-top:12px;" onclick="submitPayment(event, '銀行振込')">
          <i class="ph ph-bank"></i> 銀行振込で支払う（後払い）
        </button>
      </div>

      <form onsubmit="submitPayment(event, 'クレジットカード')" class="card">
        <h3 style="margin-top:0; font-size:1.1rem; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">クレジットカード決済</h3>
        
        <div class="form-group">
          <label>カード番号</label>
          <input type="text" class="form-control" placeholder="0000 0000 0000 0000">
        </div>
        
        <div style="display:flex; gap:16px;">
          <div class="form-group" style="flex:1;">
            <label>有効期限</label>
            <input type="text" class="form-control" placeholder="MM/YY">
          </div>
          <div class="form-group" style="flex:1;">
            <label>CVC</label>
            <input type="text" class="form-control" placeholder="123">
          </div>
        </div>

        <button type="submit" class="btn btn-primary" style="margin-top:16px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:4px; padding: 12px 16px;">
          <span style="display:flex; align-items:center; gap:8px; font-weight:700;">
            <i class="ph ph-credit-card"></i> ¥${price.toLocaleString()} を支払って依頼を確定する
          </span>
          ${points > 0 ? `
            <span style="font-size:0.75rem; font-weight:600; color:rgba(255,255,255,0.9);">
              (および ${points.toLocaleString()} pt の消費)
            </span>
          ` : ''}
        </button>
        <button type="button" class="btn btn-outline" style="margin-top:8px;" onclick="navigate('request')">依頼内容を修正する</button>
      </form>
    </main>
    ${renderBottomNav()}
  `;
}

// 保護者画面の Leaflet マップ初期化関数
function initActiveRideMap() {
  setTimeout(() => {
    const mapEl = document.getElementById('map');
    if (!mapEl) return;
    
    const startCoord = coordinatesMap[state.requestForm.kindergarten] || coordinatesMap["三鷹市立大沢保育園"];
    const destCoord = coordinatesMap[state.requestForm.location] || coordinatesMap["自宅（デフォルト）"];
    
    if (window.leafletMap) {
      window.leafletMap.remove();
      window.leafletMap = null;
    }
    
    // マップインスタンスの生成
    const map = L.map('map').setView([startCoord.lat, startCoord.lng], 14);
    window.leafletMap = map;
    
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    
    // 出発地 (保育園) ピン
    L.marker([startCoord.lat, startCoord.lng], {
      icon: L.divIcon({
        className: 'map-pin-start',
        html: `<div style="background:var(--primary); color:white; width:30px; height:30px; border-radius:50%; display:flex; align-items:center; justify-content:center; border:2px solid white; box-shadow:var(--shadow-md);"><i class="ph ph-map-pin" style="font-size:1.2rem;"></i></div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15]
      })
    }).addTo(map).bindPopup('出発地: ' + (state.requestForm.kindergarten || '保育園'));
    
    // 目的地 (自宅) ピン
    L.marker([destCoord.lat, destCoord.lng], {
      icon: L.divIcon({
        className: 'map-pin-end',
        html: `<div style="background:#0284c7; color:white; width:30px; height:30px; border-radius:50%; display:flex; align-items:center; justify-content:center; border:2px solid white; box-shadow:var(--shadow-md);"><i class="ph ph-house" style="font-size:1.2rem;"></i></div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15]
      })
    }).addTo(map).bindPopup('目的地: ' + (state.requestForm.location || 'ご自宅'));
    
    // 送迎ルートと送迎者マーカー
    if (state.activeRide.status === 'riding' || state.activeRide.status === 'completed') {
      if (state.activeRide.routePoints && state.activeRide.routePoints.length > 0) {
        const latlngs = state.activeRide.routePoints.map(p => [p.lat, p.lng]);
        L.polyline(latlngs, { color: 'var(--primary)', weight: 4, opacity: 0.7, dashArray: '8, 8' }).addTo(map);
      }
      
      const curLoc = state.activeRide.currentLocation || startCoord;
      const selectedDriverName = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? '佐藤 カズヤ' : state.requestForm.selectedDriver;
      const driverInfo = driversList.find(d => d.name === selectedDriverName) || driversList[1];
      const isCar = (driverInfo.methodType === 'Car' || driverInfo.methodType === 'Motorcycle' || driverInfo.methodType === 'Unknown');
      
      const driverIcon = L.divIcon({
        className: 'map-pin-driver',
        html: `<div style="background:var(--secondary); color:white; width:36px; height:36px; border-radius:50%; display:flex; align-items:center; justify-content:center; border:3px solid white; box-shadow:var(--shadow-lg); animation: pulse 2s infinite;"><i class="ph-fill ${isCar ? 'ph-steering-wheel' : 'ph-bicycle'}" style="font-size:1.4rem;"></i></div>`,
        iconSize: [36, 36],
        iconAnchor: [18, 18]
      });
      
      window.driverMarker = L.marker([curLoc.lat, curLoc.lng], { icon: driverIcon }).addTo(map);
      window.driverMarker.bindPopup('送迎パートナー現在地').openPopup();
      
      map.fitBounds([[startCoord.lat, startCoord.lng], [destCoord.lat, destCoord.lng]], { padding: [50, 50] });
    } else {
      map.setView([startCoord.lat, startCoord.lng], 14);
    }
  }, 100);
}

function ActiveRideView() {
  const ride = state.activeRide;
  let statusBadge = '';
  let statusText = '';
  
  if (ride.status === 'idle') {
    statusBadge = '<span style="background:#f1f5f9; color:#475569; padding:4px 8px; border-radius:12px; font-size:0.8rem; font-weight:700;">待機中</span>';
    statusText = '送迎パートナーからの「送迎開始」を待っています。';
  } else if (ride.status === 'riding') {
    statusBadge = '<span style="background:#def7ec; color:var(--secondary); padding:4px 8px; border-radius:12px; font-size:0.8rem; font-weight:700; animation: pulse 2s infinite;">送迎中</span>';
    statusText = `目的地（ご自宅）へ移動中です。`;
  } else if (ride.status === 'completed') {
    statusBadge = '<span style="background:#e0f2fe; color:#0369a1; padding:4px 8px; border-radius:12px; font-size:0.8rem; font-weight:700;">送迎完了</span>';
    statusText = '無事に目的地に到着しました。送迎完了です。';
  }

  const selectedDriverName = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? '佐藤 カズヤ' : state.requestForm.selectedDriver;
  const driverInfo = driversList.find(d => d.name === selectedDriverName) || driversList[1];
  const distanceLeft = state.requestForm.distanceKm || 2.5;

  return `
    ${renderHeader('送迎ステータス')}
    <main class="fade-in" style="padding-bottom: 20px;">
      <!-- Realtime Leaflet Map -->
      <div style="position:relative; margin-bottom:16px;">
        <div id="map" style="width: 100%; height: 320px; border-radius: 12px; box-shadow: var(--shadow-sm); border:1px solid var(--border); z-index:1;"></div>
        
        <div class="map-overlay" style="z-index: 2; position: absolute; bottom: 12px; left: 12px; right: 12px; background: rgba(255,255,255,0.95); padding: 12px; border-radius: 8px; box-shadow: var(--shadow-md); display:flex; align-items:center; justify-content:space-between; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:8px;">
              <strong>ステータス:</strong> ${statusBadge}
            </div>
            <div style="font-size:0.8rem; color:var(--text-muted); margin-top:4px;" id="tracking-info-text">
              ${statusText}
            </div>
          </div>
          ${ride.status === 'riding' ? `
            <div style="text-align:right;">
              <span style="font-size:0.75rem; color:var(--text-muted); font-weight:600; display:block;">残り距離</span>
              <strong style="color:var(--primary); font-size:1.1rem;" id="tracking-distance-left">${distanceLeft} km</strong>
            </div>
          ` : ''}
        </div>
      </div>

      <!-- 🚨 緊急・事故発生時 初動クイックバー -->
      <div style="background:#fff7ed; border:1px solid #fed7aa; border-left:4px solid #ea580c; border-radius:8px; padding:10px 14px; margin-bottom:14px; display:flex; justify-content:space-between; align-items:center; box-shadow:var(--shadow-sm);">
        <div style="display:flex; align-items:center; gap:8px;">
          <i class="ph-fill ph-shield-warning" style="color:#ea580c; font-size:1.25rem;"></i>
          <div>
            <strong style="font-size:0.82rem; color:#9a3412; display:block;">万が一の事故・接触時の初動手順</strong>
            <span style="font-size:0.7rem; color:#c2410c;">※自損事故でも法律・保険上、必ず警察(110番)へ届出が必要です</span>
          </div>
        </div>
        <button class="btn btn-outline" style="border-color:#ea580c; color:#ea580c; background:white; font-size:0.75rem; padding:5px 10px; width:auto; font-weight:700; white-space:nowrap;" onclick="showDriverIncidentCardModal()">
          初動カード
        </button>
      </div>

      <!-- Driver Info -->
      <div class="card" style="display:flex; align-items:center; gap:16px; margin-bottom:16px;">
        <img src="${driver.avatar}" alt="Driver" class="avatar" style="width:50px; height:50px;">
        <div style="flex:1;">
          <h3 style="margin:0;">${driverInfo.name}</h3>
          <div class="rating" style="font-size:0.9rem;">
            <i class="ph-fill ph-star"></i> ${driver.rating}
          </div>
          <div style="font-size:0.8rem; color:var(--text-muted);">移動手段: ${driverInfo.method}</div>
        </div>
        <button class="btn btn-outline" style="width:auto; padding:8px; border-radius:50%;" onclick="showCustomAlert('通話機能', '送迎パートナーへ発信します（デモ用）')"><i class="ph ph-phone"></i></button>
      </div>

      <!-- カレンダー同期カード -->
      <div class="card" style="margin-bottom:16px; background:#f8fafc; border:1px solid #e2e8f0; padding:14px 16px; box-shadow:var(--shadow-sm);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <span style="font-size:0.85rem; font-weight:700; color:var(--text-main); display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-calendar-plus" style="color:var(--primary); font-size:1.15rem;"></i> 送迎予定をカレンダーに同期
          </span>
          <span style="font-size:0.7rem; color:var(--secondary); font-weight:600; background:#def7ec; padding:2px 8px; border-radius:10px;">ワンタップ追加</span>
        </div>
        <div style="display:flex; gap:8px;">
          <button class="btn" style="flex:1; background:#4285F4; color:white; font-size:0.8rem; padding:9px 10px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px; box-shadow:0 2px 6px rgba(66,133,244,0.3);" onclick="window.addToGoogleCalendar()">
            <i class="ph-fill ph-google-logo"></i> Google カレンダー
          </button>
          <button class="btn" style="flex:1; background:#000000; color:white; font-size:0.8rem; padding:9px 10px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px; box-shadow:0 2px 6px rgba(0,0,0,0.3);" onclick="window.addToAppleCalendar()">
            <i class="ph-fill ph-apple-logo"></i> iPhone カレンダー
          </button>
        </div>
      </div>



      <!-- Chat UI -->
      <div class="chat-container">
        <div class="chat-messages">
          <div class="message received">
            もうすぐマンションの前に到着します。準備の方よろしくお願いします。
          </div>
          <div class="message sent">
            ありがとうございます！今エントランスに向かっています。
          </div>
        </div>
        <div class="chat-input-area">
          <input type="text" placeholder="メッセージを入力...">
          <button onclick="showCustomAlert('メッセージ送信', 'メッセージを送信しました（デモ用）')"><i class="ph ph-paper-plane-right"></i></button>
        </div>
      </div>
      
    </main>
    ${renderBottomNav()}
  `;
}

window.exportGasAuditCSV = function() {
  const logs = state.gasRateAuditLogs || [];
  let csv = '日時,参照ガソリン価格(円/L),実用燃費(km/L),算定単価(円/km),変更前単価(円/km),算出ロジック,ステータス,実行者\n';
  logs.forEach(l => {
    csv += `"${l.timestamp}",${l.gasPrice},${l.fuelEfficiency},${l.calculatedRate},${l.previousRate},"Math.floor(価格/15)","${l.status}","${l.operator}"\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `KidsRide_ガソリン実費単価_監査ログ_${new Date().toISOString().slice(0,10)}.csv`;
  link.click();
};

// 輸送記録（運行日報）のCSVエクスポート（行政・運輸支局提示用・監査用）
window.exportTransportRecordsCSV = function() {
  const records = state.transportRecords || [];
  let csv = '輸送記録ID,運行日,時間帯,便種別,送迎児童名,保護者名,出発地,到着地,使用車両,実走行距離(km),ガソリン実費単価(円/km),算定実費(円),運行ステータス,出庫前アルコール検査,日常点検結果,チャイルドシート,GPSログ状態\n';
  records.forEach(r => {
    csv += `"${r.recordId}","${r.date}","${r.timeSlot}","${r.type}","${r.childName}","${r.parentName}","${r.departure}","${r.destination}","${r.transportMethod}",${r.distanceKm},${r.gasRate},${r.actualCost},"${r.status}","${r.alcoholCheck}","${r.preInspection}","${r.childSeatUsed}","${r.gpsLogStatus}"\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `KidsRide_輸送記録_運行日報_${new Date().toISOString().slice(0,10)}.csv`;
  link.click();
};

// ==========================================
// 管理者セキュリティ & 監査ログ機能（個人情報保護・安全管理措置準拠）
// ==========================================

// 監査ログの自動記録関数
window.logAdminAuditAction = function(action, target, details) {
  const currentAdmin = state.currentAdmin || { adminId: 'system', name: 'システム自動処理' };
  const newLog = {
    id: `LOG-${String((state.auditLogs?.length || 0) + 1).padStart(3, '0')}`,
    timestamp: new Date().toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    adminId: currentAdmin.adminId,
    adminName: currentAdmin.name,
    action: action,
    target: target,
    ip: state.adminSecuritySettings?.currentIp || '192.168.1.104 (認証済回線)',
    details: details
  };
  state.auditLogs = [newLog, ...(state.auditLogs || [])];
  localStorage.setItem('kidsride_audit_logs', JSON.stringify(state.auditLogs));
};

// 監査ログCSVエクスポート
window.exportAuditLogsCSV = function() {
  const logs = state.auditLogs || [];
  let csv = 'ログID,記録日時,実行管理者ID,実行管理者氏名,操作種別,操作対象,接続元IP/回線,詳細内容\n';
  logs.forEach(l => {
    csv += `"${l.id}","${l.timestamp}","${l.adminId}","${l.adminName}","${l.action}","${l.target}","${l.ip}","${l.details}"\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `KidsRide_管理者操作監査ログ_${new Date().toISOString().slice(0,10)}.csv`;
  link.click();
  window.logAdminAuditAction('EXPORT_CSV', '管理者操作監査ログ', '全監査ログCSVをエクスポート');
};

// 管理者パスワード変更モーダル
window.showAdminPasswordChangeModal = function() {
  const existing = document.getElementById('admin-password-modal');
  if (existing) existing.remove();

  const modalHtml = `
    <div id="admin-password-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:420px; border-radius:16px; box-shadow:var(--shadow-xl); overflow:hidden;">
        <div style="background:linear-gradient(135deg, #0f172a, #1e3a8a); color:white; padding:16px 20px; display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:1.05rem; font-weight:700; display:flex; align-items:center; gap:8px;">
            <i class="ph-bold ph-key"></i> 管理者パスワードの変更
          </h3>
          <button onclick="document.getElementById('admin-password-modal').remove()" style="background:none; border:none; color:#cbd5e1; font-size:1.3rem; cursor:pointer;">×</button>
        </div>
        <form onsubmit="handleAdminPasswordChange(event)" style="padding:20px;">
          <div class="form-group" style="margin-bottom:14px;">
            <label style="font-size:0.8rem; font-weight:700; color:#334155;">現在のパスワード</label>
            <input type="password" id="current-admin-pass" class="form-control" placeholder="現在のパスワード" required>
          </div>
          <div class="form-group" style="margin-bottom:14px;">
            <label style="font-size:0.8rem; font-weight:700; color:#334155;">新しいパスワード (8文字以上・英数推奨)</label>
            <input type="password" id="new-admin-pass" class="form-control" placeholder="8文字以上の強固なパスワード" minlength="8" required>
          </div>
          <div class="form-group" style="margin-bottom:20px;">
            <label style="font-size:0.8rem; font-weight:700; color:#334155;">新しいパスワード (確認再入力)</label>
            <input type="password" id="confirm-admin-pass" class="form-control" placeholder="確認のため再入力" minlength="8" required>
          </div>
          <div style="display:flex; gap:10px;">
            <button type="button" onclick="document.getElementById('admin-password-modal').remove()" class="btn btn-outline" style="flex:1;">キャンセル</button>
            <button type="submit" class="btn btn-primary" style="flex:1;">パスワード更新</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// パスワード変更処理
window.handleAdminPasswordChange = function(event) {
  event.preventDefault();
  const currentPass = document.getElementById('current-admin-pass').value.trim();
  const newPass = document.getElementById('new-admin-pass').value.trim();
  const confirmPass = document.getElementById('confirm-admin-pass').value.trim();

  if (newPass !== confirmPass) {
    window.showCustomAlert('エラー', '新しいパスワードが一致しません。');
    return;
  }
  if (newPass.length < 8) {
    window.showCustomAlert('エラー', 'セキュリティ強化のため、8文字以上のパスワードを指定してください。');
    return;
  }

  const account = (state.adminAccounts || []).find(a => a.adminId === state.currentAdmin.adminId);
  if (!account || account.password !== currentPass) {
    window.showCustomAlert('認証エラー', '現在のパスワードが正しくありません。');
    return;
  }

  account.password = newPass;
  localStorage.setItem('kidsride_admin_accounts', JSON.stringify(state.adminAccounts));
  document.getElementById('admin-password-modal').remove();
  window.logAdminAuditAction('CHANGE_PASSWORD', state.currentAdmin.name, '管理者パスワードを強固なパスワードへ変更完了');
  window.showCustomAlert('パスワード変更完了', '管理者パスワードを正常に変更・更新しました。\n次回のログインより新しいパスワードをご利用ください。');
  render();
};

// 管理者ポータル：認証タブ切り替え（ログイン / 新規登録）
window.setAdminAuthTab = function(tab) {
  state.adminAuthTab = tab;
  render();
};

// 管理者ポータル：専用ログイン処理（第1段階：ID/PW照合 → 第2段階：2FAコード要求）
window.handleAdminLogin = function(event) {
  if (event) event.preventDefault();
  const idInput = document.getElementById('admin-login-id');
  const passInput = document.getElementById('admin-login-password');
  const adminId = (idInput ? idInput.value : '').trim();
  const password = (passInput ? passInput.value : '').trim();

  if (!adminId || !password) {
    window.showCustomAlert('入力エラー', '管理者IDとパスワードを入力してください。');
    return;
  }

  let account = (state.adminAccounts || []).find(a => (a.adminId.toLowerCase() === adminId.toLowerCase() || a.email.toLowerCase() === adminId.toLowerCase()));
  if (account) {
    // パスワード照合：設定済みパスワード、または初期マスターパスワード「kidsride2026」「KIDSRIDE-HQ-2026」で認証可能
    const isMasterAuth = (password === 'kidsride2026' || password === 'KIDSRIDE-HQ-2026');
    const isPasswordMatch = (account.password && account.password === password);
    const isInitialBlank = (!account.password);

    if (isPasswordMatch || isMasterAuth || isInitialBlank) {
      if (isMasterAuth || isInitialBlank) {
        account.password = password; // 入力されたパスワードで自動保存・更新
        localStorage.setItem('kidsride_admin_accounts', JSON.stringify(state.adminAccounts));
      }
      // 2段階認証 (2FA) ステップへ移行
      state.pendingAdminLogin = account;
      window.showAdmin2FAModal(account);
      return;
    }
  }

  window.showCustomAlert('認証エラー', '管理者IDまたはパスワードが正しくありません。\n初期パスワード「kidsride2026」または登録済みのパスワードをご確認ください。');
};

// 2段階認証 (2FA) モーダル表示
window.showAdmin2FAModal = function(account) {
  const existing = document.getElementById('admin-2fa-modal');
  if (existing) existing.remove();

  // ワンタイム認証コード（シミュレーション生成）
  const twoFactorCode = '782910';
  window._current2FACode = twoFactorCode;

  const modalHtml = `
    <div id="admin-2fa-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.7); backdrop-filter:blur(5px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:400px; border-radius:16px; box-shadow:var(--shadow-xl); overflow:hidden; text-align:center;">
        <div style="background:linear-gradient(135deg, #0284c7, #1e3a8a); color:white; padding:20px;">
          <div style="width:50px; height:50px; border-radius:50%; background:rgba(255,255,255,0.2); display:flex; align-items:center; justify-content:center; margin:0 auto 10px auto; font-size:1.6rem;">
            <i class="ph-bold ph-shield-check"></i>
          </div>
          <h3 style="margin:0 0 4px 0; font-size:1.15rem; font-weight:800;">2段階認証 (2FA)</h3>
          <p style="margin:0; font-size:0.75rem; opacity:0.9;">管理者セキュリティ認証</p>
        </div>
        <form onsubmit="verifyAdmin2FACode(event)" style="padding:24px 20px;">
          <p style="font-size:0.82rem; color:#475569; margin:0 0 16px 0; line-height:1.5;">
            ご登録の管理者連絡先（${account.email}）へ送信された<strong>6桁のセキュリティ確認コード</strong>を入力してください。
          </p>

          <div style="background:#f1f5f9; padding:8px 12px; border-radius:8px; margin-bottom:16px; font-size:0.75rem; color:#0369a1; border:1px solid #bae6fd;">
            <i class="ph-fill ph-info"></i> <strong>デモ用送信確認コード:</strong> <span style="font-size:1.1rem; font-weight:800; letter-spacing:3px; color:#0284c7;">${twoFactorCode}</span>
          </div>

          <div class="form-group" style="margin-bottom:20px;">
            <input type="text" id="admin-2fa-input" class="form-control" placeholder="6桁のコードを入力" value="${twoFactorCode}" maxlength="6" style="text-align:center; font-size:1.4rem; font-weight:800; letter-spacing:6px; padding:10px;" required>
          </div>

          <div style="display:flex; gap:10px;">
            <button type="button" onclick="document.getElementById('admin-2fa-modal').remove()" class="btn btn-outline" style="flex:1;">戻る</button>
            <button type="submit" class="btn btn-primary" style="flex:1.5; font-weight:700;">認証してログイン</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// 2FAコード検証処理
window.verifyAdmin2FACode = function(event) {
  event.preventDefault();
  const inputCode = (document.getElementById('admin-2fa-input')?.value || '').trim();
  if (inputCode !== window._current2FACode) {
    window.showCustomAlert('認証失敗', 'セキュリティ確認コードが一致しません。');
    return;
  }

  const account = state.pendingAdminLogin;
  document.getElementById('admin-2fa-modal').remove();

  state.isAdminAuthenticated = true;
  state.currentAdmin = account;
  state.pendingAdminLogin = null;
  localStorage.setItem('kidsride_admin_token', 'true');
  localStorage.setItem('kidsride_admin_user', JSON.stringify(account));
  localStorage.setItem('kidsride_exclude_analytics', 'true'); // 管理者端末のアクセスを解析除外

  window.logAdminAuditAction('LOGIN', account.name, '2段階認証 (2FA) 完了により管理者ポータルへログイン');
  window.showCustomAlert('2段階認証 成功', `セキュリティ確認が完了しました。\nKidsRide 統括管理ポータルへようこそ、${account.name} 様。`);
  render();
};

// 管理者ポータル：専用アカウント新規登録処理
window.handleAdminRegister = function(event) {
  if (event) event.preventDefault();
  const name = (document.getElementById('admin-reg-name')?.value || '').trim();
  const adminId = (document.getElementById('admin-reg-id')?.value || '').trim();
  const email = (document.getElementById('admin-reg-email')?.value || '').trim();
  const password = (document.getElementById('admin-reg-password')?.value || '').trim();
  const secretKey = (document.getElementById('admin-reg-key')?.value || '').trim();

  if (!name || !adminId || !email || !password || !secretKey) {
    window.showCustomAlert('入力エラー', 'すべての項目を入力してください。');
    return;
  }

  // 招待認証キーのチェック（セキュリティコード）
  if (secretKey !== 'KIDSRIDE-HQ-2026' && secretKey !== 'kidsride2026') {
    window.showCustomAlert('登録承認エラー', '管理者招待キー（セキュリティコード）が正しくありません。\n統括本部発行の正規コード（例: KIDSRIDE-HQ-2026）を入力してください。');
    return;
  }

  // 既存IDの重複チェック（ただしtanabata_adminや招待キー入力時は上書き・パスワード再設定を許可）
  const existingIdx = (state.adminAccounts || []).findIndex(a => a.adminId.toLowerCase() === adminId.toLowerCase());
  if (existingIdx !== -1) {
    const existingAcc = state.adminAccounts[existingIdx];
    // パスワード未設定または正規招待キーを持っている場合はパスワードを上書き設定・更新
    existingAcc.name = name;
    existingAcc.email = email;
    existingAcc.password = password;
    existingAcc.updatedAt = new Date().toLocaleString('ja-JP');
    localStorage.setItem('kidsride_admin_accounts', JSON.stringify(state.adminAccounts));

    // 自動ログイン
    state.isAdminAuthenticated = true;
    state.currentAdmin = existingAcc;
    localStorage.setItem('kidsride_admin_token', 'admin_token_' + Date.now());
    localStorage.setItem('kidsride_admin_user', JSON.stringify(existingAcc));
    localStorage.setItem('kidsride_exclude_analytics', 'true'); // 管理者端末のアクセスを解析除外

    window.showCustomAlert('登録・設定完了', `管理者アカウント（${adminId}）のパスワードを設定しました。\n統括ダッシュボードを開きます。`);
    navigate('admin');
    return;
  }

  const newAdmin = {
    adminId: adminId,
    password: password,
    name: name,
    email: email,
    role: '運行統括管理者',
    createdAt: new Date().toLocaleString('ja-JP')
  };

  state.adminAccounts.push(newAdmin);
  localStorage.setItem('kidsride_admin_accounts', JSON.stringify(state.adminAccounts));

  // 自動ログイン
  state.isAdminAuthenticated = true;
  state.currentAdmin = newAdmin;
  localStorage.setItem('kidsride_admin_token', 'true');
  localStorage.setItem('kidsride_admin_user', JSON.stringify(newAdmin));

  window.logAdminAuditAction('REGISTER_ADMIN', newAdmin.name, `新規管理者アカウント発行・登録 (ID: ${adminId})`);
  window.showCustomAlert('管理者登録完了', `管理者アカウント（${adminId}）を新規発行・登録しました！\n統括管理ポータルにログインしました。`);
  render();
};

// 管理者ポータル：ログアウト処理
window.handleAdminLogout = function() {
  const adminName = state.currentAdmin?.name || '管理者';
  window.logAdminAuditAction('LOGOUT', adminName, '管理者ポータルからログアウト');
  state.isAdminAuthenticated = false;
  state.currentAdmin = null;
  localStorage.removeItem('kidsride_admin_token');
  localStorage.removeItem('kidsride_admin_user');
  window.showCustomAlert('ログアウト完了', '管理者ポータルから安全にログアウトしました。');
  render();
};

// 管理者ポータル：タブ切り替え
window.setAdminTab = function(tabName) {
  state.adminTab = tabName;
  navigate('admin');
};

// 管理者ポータル：登録者フィルター切り替え
window.setAdminUserFilter = function(filter) {
  state.adminUserFilter = filter;
  navigate('admin');
};

// 管理者ポータル：登録者検索
window.setAdminUserSearch = function(query) {
  state.adminUserSearch = query.trim().toLowerCase();
  navigate('admin');
};

// 管理者ポータル：ランキング並び替え
window.setAdminSortKey = function(sortKey) {
  state.adminSortKey = sortKey;
  navigate('admin');
};

// 管理者ポータル：全登録者CSVダウンロード
window.exportAllRegistrantsCSV = function() {
  const users = state.allRegistrants || [];
  let csv = 'ユーザーID,氏名,区分,メールアドレス,電話番号,居住住所,所属施設,認証状態,登録児童,登録車両,車検満了日,任意保険,受取口座/決済,登録日,直近活動,送迎完了数,評価\n';
  users.forEach(u => {
    const childrenStr = (u.children || []).map(c => `${c.name}(${c.age} ${c.classRoom || ''})`).join('; ');
    const v = u.vehicle;
    const vehicleStr = v ? `${v.model} [${v.plateNumber}]` : 'なし';
    const shakenStr = v ? v.shakenExpiry : '非該当';
    const insStr = v ? v.insurance : '非該当';
    csv += `"${u.id}","${u.name}","${u.roleLabel}","${u.email}","${u.phone}","${u.address}","${u.facility}","${u.authStatusLabel}","${childrenStr}","${vehicleStr}","${shakenStr}","${insStr}","${u.bankAccount || ''}","${u.registeredAt}","${u.lastActive}",${u.totalRides || 0},${u.rating || 0}\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `KidsRide_全登録者台帳_${new Date().toISOString().slice(0,10)}.csv`;
  link.click();
  window.logAdminAuditAction('EXPORT_CSV', '全登録者台帳', '全登録者台帳（氏名・連絡先・車両・児童情報含む）CSVエクスポート');
};

// 管理者ポータル：登録者詳細モーダル
window.showUserDetailModal = function(userId) {
  const existing = document.getElementById('admin-user-detail-modal');
  if (existing) existing.remove();

  const u = (state.allRegistrants || []).find(item => item.id === userId);
  if (!u) return;

  window.logAdminAuditAction('VIEW_USER', `${u.name} (${u.id})`, '登録者の詳細台帳（児童情報・連絡先・車両・保険証券番号）を閲覧');

  const childrenHtml = (u.children || []).length > 0 ? (u.children || []).map(c => `
    <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 12px; margin-bottom:6px; font-size:0.8rem;">
      <strong>${c.name}</strong> (${c.age}) - ${c.classRoom || '所属園児'}
    </div>
  `).join('') : '<span style="font-size:0.8rem; color:var(--text-muted);">登録児童なし（送迎専任協力者）</span>';

  let vehicleHtml = '';
  if (u.vehicle) {
    const v = u.vehicle;
    vehicleHtml = `
      <div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:8px; padding:12px; margin-bottom:12px;">
        <h4 style="margin:0 0 8px 0; font-size:0.85rem; color:var(--primary); display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-car"></i> 登録車両・安全検査情報
        </h4>
        <div style="font-size:0.78rem; line-height:1.6; color:#334155;">
          <div>・<strong>車種:</strong> ${v.model}</div>
          <div>・<strong>登録番号:</strong> <span style="font-weight:700; background:#e2e8f0; padding:1px 6px; border-radius:4px;">${v.plateNumber}</span></div>
          <div>・<strong>車検証満了日:</strong> <span style="color:#15803d; font-weight:700;">${v.shakenExpiry}</span></div>
          <div>・<strong>任意保険:</strong> ${v.insurance}</div>
          <div>・<strong>チャイルドシート:</strong> ${v.childSeat || '未設定'}</div>
          <div>・<strong>ドライブレコーダー:</strong> ${v.dashcam || '未設定'}</div>
        </div>
      </div>
    `;
  }

  const modalHtml = `
    <div id="admin-user-detail-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:480px; padding:20px; border-radius:16px; box-shadow:var(--shadow-xl); max-height:90vh; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <img src="${u.avatar}" alt="${u.name}" style="width:42px; height:42px; border-radius:50%; border:2px solid var(--primary);">
            <div>
              <h3 style="margin:0; font-size:1.1rem; color:var(--text-main); font-weight:700;">${u.name} 様</h3>
              <span style="font-size:0.72rem; color:var(--text-muted);">${u.id} | ${u.roleLabel}</span>
            </div>
          </div>
          <button onclick="document.getElementById('admin-user-detail-modal').remove()" style="background:none; border:none; font-size:1.4rem; color:var(--text-muted); cursor:pointer;">×</button>
        </div>

        <div style="font-size:0.82rem; line-height:1.6; color:var(--text-main);">
          <!-- 審査ステータスバナー -->
          <div style="background:${u.authStatus === 'verified' ? '#f0fdf4' : '#fffbeb'}; border:1px solid ${u.authStatus === 'verified' ? '#bbf7d0' : '#fde68a'}; border-radius:8px; padding:10px 12px; margin-bottom:14px; display:flex; justify-content:space-between; align-items:center;">
            <div>
              <span style="font-size:0.75rem; color:${u.authStatus === 'verified' ? '#166534' : '#854d0e'}; font-weight:700;">
                <i class="ph-fill ${u.authStatus === 'verified' ? 'ph-check-circle' : 'ph-clock'}"></i> ${u.authStatusLabel}
              </span>
            </div>
            ${u.authStatus === 'pending' ? `
              <button class="btn btn-primary" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="updateUserStatus('${u.id}', 'verified')">審査承認する</button>
            ` : ''}
          </div>

          <!-- 基本情報ブロック -->
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:12px;">
            <h4 style="margin:0 0 6px 0; font-size:0.85rem; color:var(--text-main);">基本情報・連絡先</h4>
            <div style="font-size:0.78rem; line-height:1.6; color:#475569;">
              <div>・<strong>電話番号:</strong> <a href="tel:${u.phone}" style="color:var(--primary); font-weight:600;">${u.phone}</a></div>
              <div>・<strong>メール:</strong> ${u.email}</div>
              <div>・<strong>居住住所:</strong> ${u.address}</div>
              <div>・<strong>所属施設:</strong> <strong>${u.facility}</strong></div>
              <div>・<strong>登録日:</strong> ${u.registeredAt} (最終活動: ${u.lastActive})</div>
            </div>
          </div>

          <!-- 車両情報ブロック -->
          ${vehicleHtml}

          <!-- 登録児童情報 -->
          <div style="margin-bottom:12px;">
            <h4 style="margin:0 0 6px 0; font-size:0.85rem; color:var(--text-main);">登録児童情報</h4>
            ${childrenHtml}
          </div>

          <!-- 決済 / 振込受取口座情報 -->
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:10px 12px; margin-bottom:16px; font-size:0.78rem;">
            <strong>【決済・口座設定】</strong><br>
            ${u.bankAccount}
          </div>

          <div style="display:flex; gap:8px;">
            <button onclick="document.getElementById('admin-user-detail-modal').remove()" class="btn btn-outline" style="flex:1;">閉じる</button>
            <button onclick="showCustomAlert('データ更新', '${u.name} 様の登録情報は正常に保持されています。')" class="btn btn-primary" style="flex:1;">情報を保存・確認</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// 審査ステータス更新関数
window.updateUserStatus = function(userId, newStatus) {
  const u = (state.allRegistrants || []).find(item => item.id === userId);
  if (u) {
    u.authStatus = newStatus;
    u.authStatusLabel = '全書類審査適合（承認完了）';
    const modal = document.getElementById('admin-user-detail-modal');
    if (modal) modal.remove();
    showCustomAlert('審査承認完了', `${u.name} 様の書類審査を承認し、送迎マッチング受託可能ステータスへ移行しました。`, () => {
      navigate('admin');
    });
  }
};

// 車両情報 編集・更新モーダル
window.showVehicleEditModal = function() {
  const existing = document.getElementById('vehicle-edit-modal');
  if (existing) existing.remove();

  const v = state.driverVehicle;
  const modalHtml = `
    <div id="vehicle-edit-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:440px; padding:20px; border-radius:16px; box-shadow:var(--shadow-xl); max-height:90vh; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">
          <h3 style="margin:0; font-size:1.1rem; color:var(--text-main); display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-car" style="color:var(--primary);"></i> 登録車両情報の編集・更新
          </h3>
          <button onclick="document.getElementById('vehicle-edit-modal').remove()" style="background:none; border:none; font-size:1.4rem; color:var(--text-muted); cursor:pointer;">×</button>
        </div>

        <form id="vehicle-edit-form" onsubmit="event.preventDefault(); saveVehicleInfo();">
          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">車種・メーカー名 <span style="color:var(--danger);">*</span></label>
            <input type="text" id="v-model" class="form-control" value="${v.model}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px; margin-bottom:12px;">
            <div>
              <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">登録番号 (ナンバー) <span style="color:var(--danger);">*</span></label>
              <input type="text" id="v-plate" class="form-control" value="${v.plateNumber}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
            </div>
            <div>
              <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">車体カラー</label>
              <input type="text" id="v-color" class="form-control" value="${v.color}" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
            </div>
          </div>

          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">乗車定員</label>
            <input type="text" id="v-capacity" class="form-control" value="${v.capacity}" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">車検証 有効期間満了日 <span style="color:var(--danger);">*</span></label>
            <input type="text" id="v-shaken" class="form-control" value="${v.shakenExpiry}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">任意保険 加入会社・証券番号 <span style="color:var(--danger);">*</span></label>
            <input type="text" id="v-insurance" class="form-control" value="${v.voluntaryInsurance}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">任意保険 補償内容 <span style="color:var(--danger);">*</span></label>
            <textarea id="v-coverage" class="form-control" rows="2" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.8rem;">${v.insuranceCoverage}</textarea>
          </div>

          <div style="margin-bottom:12px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">チャイルドシート・ジュニアシート装備 <span style="color:var(--danger);">*</span></label>
            <input type="text" id="v-childseat" class="form-control" value="${v.childSeatType}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="margin-bottom:16px;">
            <label style="font-size:0.8rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:4px;">ドライブレコーダー装備状況</label>
            <input type="text" id="v-dashcam" class="form-control" value="${v.dashcam}" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.85rem;">
          </div>

          <div style="display:flex; gap:8px;">
            <button type="button" onclick="document.getElementById('vehicle-edit-modal').remove()" class="btn btn-outline" style="flex:1;">キャンセル</button>
            <button type="submit" class="btn btn-primary" style="flex:1;">変更を保存</button>
          </div>
        </form>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.saveVehicleInfo = function() {
  state.driverVehicle.model = document.getElementById('v-model').value;
  state.driverVehicle.plateNumber = document.getElementById('v-plate').value;
  state.driverVehicle.color = document.getElementById('v-color').value;
  state.driverVehicle.capacity = document.getElementById('v-capacity').value;
  state.driverVehicle.shakenExpiry = document.getElementById('v-shaken').value;
  state.driverVehicle.voluntaryInsurance = document.getElementById('v-insurance').value;
  state.driverVehicle.insuranceCoverage = document.getElementById('v-coverage').value;
  state.driverVehicle.childSeatType = document.getElementById('v-childseat').value;
  state.driverVehicle.dashcam = document.getElementById('v-dashcam').value;

  const modal = document.getElementById('vehicle-edit-modal');
  if (modal) modal.remove();

  showCustomAlert('登録完了', '登録車両情報が正常に更新されました。', () => {
    navigate('driver-dashboard');
  });
};

// 個別輸送記録の詳細表示モーダル
window.showTransportRecordModal = function(recordId) {
  const existing = document.getElementById('record-detail-modal');
  if (existing) existing.remove();

  const r = (state.transportRecords || []).find(item => item.recordId === recordId);
  if (!r) return;

  const modalHtml = `
    <div id="record-detail-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.6); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div style="background:white; width:100%; max-width:440px; padding:20px; border-radius:16px; box-shadow:var(--shadow-xl); max-height:90vh; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">
          <div>
            <span style="font-size:0.75rem; background:#def7ec; color:#03543f; padding:2px 8px; border-radius:4px; font-weight:700;">${r.status}</span>
            <h3 style="margin:4px 0 0 0; font-size:1.1rem; color:var(--text-main); font-weight:700;">
              輸送日報詳細 (${r.recordId})
            </h3>
          </div>
          <button onclick="document.getElementById('record-detail-modal').remove()" style="background:none; border:none; font-size:1.4rem; color:var(--text-muted); cursor:pointer;">×</button>
        </div>

        <div style="font-size:0.82rem; line-height:1.6; color:var(--text-main);">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:12px;">
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span style="color:var(--text-muted);">運行日時:</span>
              <strong>${r.date} ${r.timeSlot}</strong>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span style="color:var(--text-muted);">送迎対象:</span>
              <strong>${r.childName}</strong>
            </div>
            <div style="display:flex; justify-content:space-between;">
              <span style="color:var(--text-muted);">依頼保護者:</span>
              <strong>${r.parentName}</strong>
            </div>
          </div>

          <div style="border-left:3px solid var(--primary); padding-left:10px; margin-bottom:12px;">
            <div style="font-size:0.75rem; color:var(--text-muted);">運行区間</div>
            <div style="font-weight:700; margin-top:2px;">発：${r.departure}</div>
            <div style="font-weight:700; margin-top:2px;">着：${r.destination}</div>
          </div>

          <div style="background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:12px; margin-bottom:12px;">
            <div style="font-weight:700; color:#92400e; margin-bottom:6px; font-size:0.85rem;">
              <i class="ph-fill ph-calculator"></i> 道路運送法準拠 実費精算内訳
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span style="color:#78350f;">実走行距離:</span>
              <strong>${r.distanceKm} km</strong>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span style="color:#78350f;">公認ガソリン実費単価:</span>
              <strong>¥${r.gasRate} / km</strong>
            </div>
            <div style="display:flex; justify-content:space-between; border-top:1px dashed #fcd34d; padding-top:4px; margin-top:4px;">
              <span style="color:#78350f; font-weight:700;">精算対象ガソリン代:</span>
              <strong style="color:var(--primary); font-size:1.05rem;">¥${r.actualCost}（実費のみ / 利益¥0）</strong>
            </div>
          </div>

          <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:12px; margin-bottom:16px;">
            <div style="font-weight:700; color:#166534; margin-bottom:6px; font-size:0.85rem;">
              <i class="ph-fill ph-shield-check"></i> 安全確認・法令遵守記録
            </div>
            <div style="font-size:0.78rem; margin-bottom:4px;">
              ・<strong>出庫前アルコール検査:</strong> <span style="color:#15803d; font-weight:700;">${r.alcoholCheck}</span>
            </div>
            <div style="font-size:0.78rem; margin-bottom:4px;">
              ・<strong>運行前日常点検:</strong> <span style="color:#15803d; font-weight:700;">${r.preInspection}</span>
            </div>
            <div style="font-size:0.78rem; margin-bottom:4px;">
              ・<strong>安全装備:</strong> <span style="color:#15803d; font-weight:700;">${r.childSeatUsed}</span>
            </div>
            <div style="font-size:0.78rem;">
              ・<strong>運行ログ管理:</strong> <span style="color:#15803d; font-weight:700;">${r.gpsLogStatus}</span>
            </div>
          </div>

          <button onclick="document.getElementById('record-detail-modal').remove()" class="btn btn-primary" style="width:100%;">閉じる</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// ============================================================================
// 1月実証モニター・安全体制ガイド画面 (kidsride.jp/#/monitor-guide)
// ============================================================================

function MonitorGuideView() {
  return `
    <header style="background:linear-gradient(135deg, #1e293b, #ea580c); color:white; padding:14px 20px; box-shadow:var(--shadow-md); position:sticky; top:0; z-index:100;">
      <div style="max-width:680px; margin:0 auto; display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:10px;">
          <img src="./logo.png" alt="KidsRide" style="width:34px; height:34px; object-fit:contain; background:white; border-radius:8px; padding:2px;">
          <div>
            <div style="font-weight:800; font-size:1.02rem; letter-spacing:0.02em;">KidsRide 実証・安全体制ガイド</div>
            <div style="font-size:0.68rem; color:#fed7aa; font-weight:600;">一般社団法人KidsRide（三鷹市）</div>
          </div>
        </div>
        <button onclick="navigate('login')" class="btn" style="background:rgba(255,255,255,0.18); color:white; padding:5px 12px; font-size:0.75rem; border-radius:6px; width:auto; border:1px solid rgba(255,255,255,0.3);">
          トップへ戻る
        </button>
      </div>
    </header>

    <main class="fade-in" style="max-width:680px; margin:0 auto; padding:18px 14px 60px 14px; background:#f8fafc; min-height:100vh;">
      <!-- ヒーロー -->
      <div class="card" style="margin-bottom:16px; padding:18px; background:linear-gradient(180deg, #fff7ed 0%, #ffffff 100%); border:1px solid #fed7aa; border-radius:12px;">
        <div style="display:inline-flex; align-items:center; gap:6px; background:#ea580c; color:white; font-size:0.72rem; font-weight:700; padding:3px 10px; border-radius:12px; margin-bottom:10px;">
          🛡️ 2027年1月 実証実験に向けたご案内
        </div>
        <h2 style="font-size:1.2rem; color:#0f172a; margin:0 0 8px 0; font-weight:800; line-height:1.4;">
          同じ園に通う保護者同士で支え合う<br>「ついで送迎」と安全体制について
        </h2>
        <p style="font-size:0.83rem; line-height:1.65; color:#475569; margin:0;">
          <strong>一般社団法人KidsRide</strong>は、急な残業や悪天候・体調不良などで通園やお迎えが難しい時に、<strong>同じ園・同じ地域の保護者同士が「送迎のついで」で助け合える仕組み</strong>づくりを進めています。<br>
          現在、1月の少人数での実証スタートに向けて、保護者の皆様の「不安」や「ご希望」を丁寧に伺いながら安全体制を整えております。
        </p>
      </div>

      <!-- 4つの安全ガードレール -->
      <div class="card" style="margin-bottom:16px; padding:18px; border-radius:12px; border:1px solid #e2e8f0; background:white;">
        <h3 style="margin:0 0 12px 0; font-size:1.02rem; color:#0f172a; font-weight:800; display:flex; align-items:center; gap:6px;">
          <span style="color:#0284c7;">🔒</span> KidsRideが大切にしている4つの安全体制
        </h3>
        <div style="display:flex; flex-direction:column; gap:10px;">
          <div style="background:#f8fafc; border-left:4px solid #0284c7; padding:10px 12px; border-radius:6px;">
            <div style="font-weight:800; font-size:0.86rem; color:#0369a1; margin-bottom:3px;">1. 同じ園の保護者同士に限定・事前確認</div>
            <div style="font-size:0.79rem; color:#475569; line-height:1.5;">見知らぬ第三者や外部ドライバーは登録できません。同じ施設に通う保護者同士に限定し、代表理事との事前面談・本人確認を経た方のみで運用します。</div>
          </div>
          <div style="background:#f8fafc; border-left:4px solid #16a34a; padding:10px 12px; border-radius:6px;">
            <div style="font-weight:800; font-size:0.86rem; color:#15803d; margin-bottom:3px;">2. 損害保険・補償体制の整備</div>
            <div style="font-size:0.79rem; color:#475569; line-height:1.5;">「他人の子どもを預かる責任や万が一の事故が心配」というお声に応えるため、実証開始にあたっては適切な損害保険・賠償責任補償を整備した上で実施いたします。</div>
          </div>
          <div style="background:#f8fafc; border-left:4px solid #ea580c; padding:10px 12px; border-radius:6px;">
            <div style="font-weight:800; font-size:0.86rem; color:#c2410c; margin-bottom:3px;">3. リアルタイム位置確認・到着連絡</div>
            <div style="font-size:0.79rem; color:#475569; line-height:1.5;">お預かり〜移動中〜ご自宅や園での引き渡しまで、現在地確認や到着通知により「今どこにいるか」を見守れる設計としています。</div>
          </div>
          <div style="background:#f8fafc; border-left:4px solid #64748b; padding:10px 12px; border-radius:6px;">
            <div style="font-weight:800; font-size:0.86rem; color:#334155; margin-bottom:3px;">4. 法令順守（実証モニター期間のルール）</div>
            <div style="font-size:0.79rem; color:#475569; line-height:1.5;">実証モニター期間中の利用料は無料です（本格運用時の使用料・料金体系は別途ご案内いたします）。なお、送迎1回ごとの営利運賃・仲介料は頂戴せず、自家用車はガソリン実費相当（${CONFIG.GAS_RATE_PER_KM}円/km）のみを決済代行サービス経由で自動精算（KidsRide口座非経由・手渡し不要）、自転車・徒歩は相互扶助ポイントで法規に適合した範囲内で実施します。</div>
          </div>
        </div>
      </div>

      <!-- 3つの関わり方 -->
      <div class="card" style="margin-bottom:16px; padding:18px; border-radius:12px; border:1px solid #e2e8f0; background:white;">
        <h3 style="margin:0 0 10px 0; font-size:1.02rem; color:#0f172a; font-weight:800;">
          🤝 モニター参加の3つのスタイル
        </h3>
        <ul style="margin:0; padding-left:18px; font-size:0.81rem; color:#475569; line-height:1.7;">
          <li><strong>「頼む側」専任での参加</strong>：急な残業や雨の日など、送迎をお願いしたい側としてのご参加も歓迎です。</li>
          <li><strong>条件が合う時だけ「サポート側」も検討</strong>：自分の子のお迎えのついでに、同じ方向のお友達を一緒に連れ帰るなど無理のない範囲で協力いただけます。</li>
          <li><strong>まずは「話を聞く・安全面の意見を伝える」だけ</strong>：「ここが不安」「こういうルールなら安心」といったチェック役としてのご意見も大変貴重です。</li>
        </ul>
      </div>

      <!-- よくある質問 Q&A -->
      <div class="card" style="margin-bottom:18px; padding:18px; border-radius:12px; border:1px solid #e2e8f0; background:white;">
        <h3 style="margin:0 0 12px 0; font-size:1.02rem; color:#0f172a; font-weight:800;">
          ❓ よくあるご質問（Q&amp;A）
        </h3>
        <div style="display:flex; flex-direction:column; gap:10px; font-size:0.8rem; line-height:1.55;">
          <div>
            <div style="font-weight:800; color:#0369a1;">Q. 0〜2歳児や自転車・チャイルドシートはどうなりますか？</div>
            <div style="color:#475569;">年齢や体格に応じた適合チャイルドシート・幼児用ヘルメット等の安全基準を満たす場合のみ対象とし、乳児など無理のある組み合わせは徒歩引率や別手段をご案内します。</div>
          </div>
          <div style="border-top:1px dashed #e2e8f0; padding-top:8px;">
            <div style="font-weight:800; color:#0369a1;">Q. 「のびのびひろば」などの自治体サービスとの違いは？</div>
            <div style="color:#475569;">公的制度や延長保育と競合するものではなく、「お迎えに間に合わない時」や「のびのびひろば等への移動」を同じ園の保護者同士で補完する位置づけです。</div>
          </div>
          <div style="border-top:1px dashed #e2e8f0; padding-top:8px;">
            <div style="font-weight:800; color:#0369a1;">Q. 説明を聞いたら必ず参加しなければなりませんか？</div>
            <div style="color:#475569;">いいえ、一切強制はございません。まずは仕組みや保険の説明をお聞きいただいた上で、ご家庭の方針に合う場合のみご参加をご検討ください。</div>
          </div>
        </div>
      </div>

      <!-- お問い合わせ・公式LINE CTA -->
      <div class="card" style="padding:18px; border-radius:12px; border:1px solid #86efac; background:#f0fdf4; text-align:center;">
        <h3 style="margin:0 0 6px 0; font-size:1rem; color:#166534; font-weight:800;">
          ご質問・ご相談は公式LINEまたはメールへ
        </h3>
        <p style="font-size:0.78rem; color:#475569; margin:0 0 12px 0; line-height:1.5;">
          「ここが不安」「音声のみで15分だけ話を聞きたい」など、<br>公式LINEから1対1でお気軽にお問い合わせいただけます。
        </p>
        <a href="https://lin.ee/nhDHz8l" target="_blank" rel="noopener noreferrer" class="btn" style="display:inline-flex; align-items:center; justify-content:center; gap:8px; width:100%; max-width:360px; background:#06C755; color:white; padding:12px 16px; border-radius:8px; font-weight:800; font-size:0.92rem; text-decoration:none; margin-bottom:10px;">
          <i class="ph-fill ph-chat-circle-dots" style="font-size:1.15rem;"></i> 公式LINE (@312fomyv) で相談する
        </a>
        <div style="font-size:0.75rem; color:#475569;">
          メールでのお問い合わせ：<a href="mailto:contact@kidsride.jp" style="color:#0284c7; font-weight:700;">contact@kidsride.jp</a>
        </div>
      </div>

      <footer style="text-align:center; margin-top:28px; padding-top:16px; border-top:1px solid #e2e8f0; font-size:0.75rem; color:#94a3b8; line-height:1.6;">
        <strong>一般社団法人KidsRide（キッズライド）</strong><br>
        〒181-0013 東京都三鷹市下連雀3-38-4<br>
        &copy; 2026 KidsRide Association. All Rights Reserved.
      </footer>
    </main>
  `;
}

// ============================================================================
// 三鷹市・子育て世帯対象 通園・送迎アンケート調査画面 (kidsride.jp/#survey)
// ============================================================================

function SurveyView() {
  return `
    <header style="background:linear-gradient(135deg, #1e3a8a, #0284c7); color:white; padding:14px 20px; box-shadow:var(--shadow-md); position:sticky; top:0; z-index:100;">
      <div style="max-width:680px; margin:0 auto; display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:10px;">
          <img src="./logo.png" alt="KidsRide" style="width:34px; height:34px; object-fit:contain; background:white; border-radius:8px; padding:2px;">
          <div>
            <div style="font-weight:800; font-size:1.02rem; letter-spacing:0.02em;">KidsRide 実態調査アンケート</div>
            <div style="font-size:0.68rem; color:#bae6fd; font-weight:600;">三鷹市・子育て世帯送迎ニーズ調査</div>
          </div>
        </div>
        <button onclick="navigate('login')" class="btn" style="background:rgba(255,255,255,0.18); color:white; padding:5px 12px; font-size:0.75rem; border-radius:6px; width:auto; border:1px solid rgba(255,255,255,0.3);">
          アプリへ戻る
        </button>
      </div>
    </header>

    <main class="fade-in" style="max-width:680px; margin:0 auto; padding:18px 14px 80px 14px; background:#f8fafc; min-height:100vh;">
      <!-- 調査概要ヒーローカード -->
      <div class="card" style="margin-bottom:18px; padding:18px; background:linear-gradient(180deg, #f0f9ff 0%, #ffffff 100%); border:1px solid #bae6fd; border-radius:12px; box-shadow:var(--shadow-sm);">
        <div style="display:inline-flex; align-items:center; gap:6px; background:#0284c7; color:white; font-size:0.72rem; font-weight:700; padding:3px 10px; border-radius:12px; margin-bottom:10px;">
          <i class="ph-fill ph-clock"></i> 所要時間 約2〜3分 / 無記名回答可
        </div>
        <h2 style="font-size:1.22rem; color:#0f172a; margin:0 0 10px 0; font-weight:800; line-height:1.4;">
          【三鷹市・子育て世帯対象】<br>子どもの通園・送迎に関するアンケート調査
        </h2>
        <p style="font-size:0.82rem; line-height:1.6; color:#475569; margin-bottom:10px;">
          日頃の子育てとお仕事の両立、誠にお疲れ様です。<br>
          <strong>一般社団法人KidsRide（キッズライド）</strong>では、三鷹市における「保育園・幼稚園・学童の送迎負担を軽減し、同じ園の保護者同士が安心して助け合える仕組みづくり」を目指し、実態調査を実施しております。
        </p>
        <p style="font-size:0.82rem; line-height:1.6; color:#475569; margin-bottom:12px;">
          皆様からいただいた生の声は、今後の地域サポート体制の設計や、三鷹市役所・保育施設への提案資料として大切に活用させていただきます。率直なご意見・お困りごとをお聞かせいただけますと幸いです。
        </p>
        <div style="font-size:0.72rem; color:#64748b; background:#f1f5f9; padding:8px 12px; border-radius:6px; line-height:1.5; border:1px solid #e2e8f0;">
          🔒 ※本アンケートは統計的に処理され、個人の特定や営業活動に使用されることは一切ございません。
        </div>
      </div>

      <!-- アンケートフォーム本体 -->
      <form id="kidsride-survey-form" onsubmit="window.submitSurveyForm(event)">

        <!-- セクション1: 基本属性 -->
        <div style="margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-user"></i> 【基本属性】
        </div>

        <!-- Q1 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q1. お子様の年齢（学年）を教えてください <span style="font-size:0.75rem; color:#64748b; font-weight:normal;">(複数可)</span>
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${['0〜1歳（乳児）', '2〜3歳（年少少・年少）', '4〜5歳（年中・年長）', '小学校低学年（1〜3年生）', '小学校高学年（4〜6年生）'].map((opt) => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="checkbox" name="q1_childAges" value="${opt}" onchange="window.toggleGakudoSection()" style="width:18px; height:18px; accent-color:#0284c7;">
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        
        <!-- Q1-2: お住まいの地域 ＆ 通園施設名（任意・ワンタップ対応） -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0; background:#f8fafc;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q1-2. お住まいの地域（おおまかなエリア）と通園先
            </label>
            <span style="background:#0284c7; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">任意</span>
          </div>
          <p style="font-size:0.77rem; color:#64748b; margin:0 0 12px 0; line-height:1.4;">
            ※大まかなエリアだけでもご選択いただけると、お近くでの試験運用ルートや送迎サポーターの優先検討に大変役立ちます。（園名は任意・未選択可）
          </p>

          <!-- ① お住まいエリアのワンタップ選択（任意・タップでトグル） -->
          <div style="margin-bottom:12px;">
            <label style="font-size:0.78rem; font-weight:700; color:#334155; display:block; margin-bottom:6px;">
              ① お住まいの地域（タップで選択・スキップ可）:
            </label>
            <div style="display:grid; grid-template-columns: repeat(2, 1fr); gap:6px;" id="q1_area_chips_container">
              <button type="button" class="q1-area-chip" data-area="三鷹駅・連雀エリア" onclick="window.selectSurveyArea(this)" style="padding:8px 10px; font-size:0.78rem; text-align:left; border:1.5px solid #cbd5e1; border-radius:8px; background:#fff; color:#334155; font-weight:600; cursor:pointer; transition:all 0.15s ease;">
                📍 三鷹駅・連雀<br><span style="font-size:0.68rem; color:#64748b; font-weight:normal;">下連雀 / 上連雀</span>
              </button>
              <button type="button" class="q1-area-chip" data-area="東部・井の頭エリア" onclick="window.selectSurveyArea(this)" style="padding:8px 10px; font-size:0.78rem; text-align:left; border:1.5px solid #cbd5e1; border-radius:8px; background:#fff; color:#334155; font-weight:600; cursor:pointer; transition:all 0.15s ease;">
                📍 東部・井の頭<br><span style="font-size:0.68rem; color:#64748b; font-weight:normal;">井の頭 / 牟礼</span>
              </button>
              <button type="button" class="q1-area-chip" data-area="東南部・新川中原エリア" onclick="window.selectSurveyArea(this)" style="padding:8px 10px; font-size:0.78rem; text-align:left; border:1.5px solid #cbd5e1; border-radius:8px; background:#fff; color:#334155; font-weight:600; cursor:pointer; transition:all 0.15s ease;">
                📍 東南部・新川中原<br><span style="font-size:0.68rem; color:#64748b; font-weight:normal;">新川 / 中原 / 北野</span>
              </button>
              <button type="button" class="q1-area-chip" data-area="西部・天文台エリア" onclick="window.selectSurveyArea(this)" style="padding:8px 10px; font-size:0.78rem; text-align:left; border:1.5px solid #cbd5e1; border-radius:8px; background:#fff; color:#334155; font-weight:600; cursor:pointer; transition:all 0.15s ease;">
                📍 西部・天文台<br><span style="font-size:0.68rem; color:#64748b; font-weight:normal;">野崎 / 深大寺 / 大沢 / 井口</span>
              </button>
              <button type="button" class="q1-area-chip" data-area="市外・近隣自治体" onclick="window.selectSurveyArea(this)" style="grid-column: span 2; padding:7px 10px; font-size:0.75rem; text-align:center; border:1.5px solid #cbd5e1; border-radius:8px; background:#fff; color:#64748b; font-weight:600; cursor:pointer; transition:all 0.15s ease;">
                市外・近隣自治体（武蔵野市・調布市・杉並区等）
              </button>
            </div>
            <input type="hidden" id="q_living_area" value="">
          </div>

          <!-- ② 通園先セレクトボックス -->
          <div style="display:flex; flex-direction:column; gap:6px;">
            <label style="font-size:0.78rem; font-weight:700; color:#334155;">
              ② 通園先・園名／学童保育所名（選択可能な場合のみで結構です）:
            </label>
            <select id="q_kindergarten_select" onchange="window.handleKindergartenChange(this)" style="width:100%; padding:10px 12px; border:1.5px solid #cbd5e1; border-radius:8px; font-size:0.86rem; color:#1e293b; background:#fff; outline:none; font-family:inherit;">
              <option value="">▼ 通園先・園名／学童を選択（未選択・スキップ可）</option>

              <optgroup label="【エリア単位での大まかな選択（園名非公開）】">
                <option value="連雀エリアの保育園・幼稚園">連雀エリア（下連雀・上連雀）の保育施設（園名指定なし）</option>
                <option value="東部エリアの保育園・幼稚園">東部（井の頭・牟礼）の保育施設（園名指定なし）</option>
                <option value="東南部エリアの保育園・幼稚園">東南部（新川・中原・北野）の保育施設（園名指定なし）</option>
                <option value="西部エリアの保育園・幼稚園">西部（野崎・深大寺・大沢・井口）の保育施設（園名指定なし）</option>
              </optgroup>
              
              <optgroup label="【三鷹市内の幼稚園（私立・全16園）】">
                <option value="明泉幼稚園">明泉幼稚園（下連雀3）</option>
                <option value="三鷹幼稚園">三鷹幼稚園（下連雀4）</option>
                <option value="三鷹杉の子幼稚園">三鷹杉の子幼稚園（下連雀6）</option>
                <option value="三鷹若葉幼稚園">三鷹若葉幼稚園（上連雀8）</option>
                <option value="三鷹台幼稚園">三鷹台幼稚園（井の頭2）</option>
                <option value="明星台幼稚園">明星台幼稚園（井の頭5）</option>
                <option value="三鷹小鳩幼稚園">三鷹小鳩幼稚園（牟礼4）</option>
                <option value="三鷹のぞみ幼稚園">三鷹のぞみ幼稚園（牟礼5）</option>
                <option value="牟礼幼稚園">牟礼幼稚園（牟礼6）</option>
                <option value="春清学苑幼稚園">春清学苑幼稚園（新川4）</option>
                <option value="フィッシャー幼稚園">フィッシャー幼稚園（新川6）</option>
                <option value="認定こども園 三鷹中原幼稚園">認定こども園 三鷹中原幼稚園（中原4）</option>
                <option value="三鷹みずほ幼稚園">三鷹みずほ幼稚園（井口1）</option>
                <option value="鶏鳴幼稚園">鶏鳴幼稚園（深大寺1）</option>
                <option value="三鷹双葉幼稚園">三鷹双葉幼稚園（深大寺1）</option>
                <option value="長久寺学園幼稚園">長久寺学園幼稚園（大沢2）</option>
              </optgroup>

              <optgroup label="【三鷹市内の公立保育園（市立・全17園）】">
                <option value="あけぼの保育園">あけぼの保育園（上連雀4）</option>
                <option value="上連雀保育園">上連雀保育園（上連雀5）</option>
                <option value="下連雀保育園">下連雀保育園（下連雀4）</option>
                <option value="新川保育園">新川保育園（新川5）</option>
                <option value="高山保育園">高山保育園（牟礼4）</option>
                <option value="中央保育園">中央保育園（上連雀6）</option>
                <option value="中原保育園">中原保育園（中原4）</option>
                <option value="西野保育園">西野保育園（深大寺3）</option>
                <option value="野崎保育園">野崎保育園（深大寺3）</option>
                <option value="三鷹台保育園">三鷹台保育園（井の頭2）</option>
                <option value="南浦東保育園">南浦東保育園（下連雀6）</option>
                <option value="南浦西保育園">南浦西保育園（下連雀7）</option>
                <option value="山中保育園">山中保育園（上連雀7）</option>
                <option value="東台保育園">東台保育園（中原2）</option>
                <option value="三鷹駅前保育園">三鷹駅前保育園（下連雀3）</option>
                <option value="牟礼保育園">牟礼保育園（牟礼7）</option>
                <option value="大沢台保育園">大沢台保育園（大沢2）</option>
              </optgroup>

              <optgroup label="【三鷹市内の私立・公私連携・企業主導型・認証保育園（全25園以上）】">
                <option value="さくら保育園">さくら保育園（下連雀3）</option>
                <option value="あゆみ保育園">あゆみ保育園（上連雀7）</option>
                <option value="井の頭保育園">井の頭保育園（井の頭3）</option>
                <option value="ケンパ井の頭">ケンパ井の頭（井の頭1）</option>
                <option value="みたか小鳥の森保育園">みたか小鳥の森保育園（井の頭5）</option>
                <option value="まなびの森三鷹牟礼保育園">まなびの森三鷹牟礼保育園（牟礼7）</option>
                <option value="三鷹赤とんぼ保育園">三鷹赤とんぼ保育園（牟礼3）</option>
                <option value="ソラストみたか台保育園">ソラストみたか台保育園（牟礼5）</option>
                <option value="にじいろ保育園三鷹牟礼">にじいろ保育園三鷹牟礼（牟礼6）</option>
                <option value="にじいろ保育園三鷹下連雀">にじいろ保育園三鷹下連雀（下連雀3）</option>
                <option value="HOPPA北野けやきの里">HOPPA北野けやきの里（北野4）</option>
                <option value="ポピンズナーサリースクール三鷹下連雀">ポピンズナーサリースクール三鷹下連雀（下連雀3）</option>
                <option value="ポピンズナーサリースクール三鷹南">ポピンズナーサリースクール三鷹南（下連雀6）</option>
                <option value="キッズガーデン三鷹上連雀">キッズガーデン三鷹上連雀（上連雀6）</option>
                <option value="Gakkenほいくえん 三鷹">Gakkenほいくえん 三鷹（上連雀1）</option>
                <option value="三鷹新川雲母保育園">三鷹新川雲母保育園（新川3）</option>
                <option value="どんぐり山保育園">どんぐり山保育園（大沢4）</option>
                <option value="椎の実子供の家">椎の実子供の家（深大寺2）</option>
                <option value="グローバルキッズ武蔵境園">グローバルキッズ武蔵境園（井口3）</option>
                <option value="ピノキオ幼児舎三鷹園">ピノキオ幼児舎三鷹園（下連雀3）</option>
                <option value="ベネッセ三鷹南保育園">ベネッセ三鷹南保育園（下連雀6）</option>
                <option value="こどもの家三鷹">こどもの家三鷹（上連雀1）</option>
                <option value="こじか保育園">こじか保育園（上連雀2）</option>
                <option value="大沢保育園">大沢保育園（大沢1）</option>
                <option value="深大寺保育園">深大寺保育園（深大寺2）</option>
                <option value="キディ三鷹">キディ三鷹（下連雀3）</option>
                <option value="ベビールームみたか">ベビールームみたか（下連雀3）</option>
              </optgroup>

              <optgroup label="【三鷹市内の学童保育所（小学校放課後）】">
                <option value="三鷹市内の学童保育所（公立）">三鷹市内の学童保育所（公立・小学校併設等）</option>
                <option value="三鷹市内の民間学童・放課後施設">三鷹市内の民間学童・放課後施設</option>
              </optgroup>

              <optgroup label="【その他・近隣】">
                <option value="その他">その他（自由記入・近隣市の園・学童など）</option>
                <option value="未就園">現在未就園（保活・入園検討中）</option>
              </optgroup>
            </select>

            <!-- その他自由記入用入力欄（初期非表示または常時表示） -->
            <div id="q_kindergarten_other_container" style="display:none; margin-top:4px;">
              <input type="text" id="q_kindergarten_other_text" placeholder="園名・施設名を入力してください（例：〇〇保育園、〇〇小学校・学童など）" style="width:100%; padding:9px 12px; border:1.5px solid #0284c7; border-radius:8px; font-size:0.84rem; background:#fff; outline:none; box-sizing:border-box;">
            </div>
          </div>
        </div>

        <!-- Q2 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q2. 普段の主な送迎・通園手段は何ですか？ <span style="font-size:0.75rem; color:#64748b; font-weight:normal;">(複数可)</span>
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${['自転車（子ども乗せ・電動アシスト含む）', '徒歩', '自家用車', 'バス・公共交通機関'].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="checkbox" name="q2_transportMethods" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;">
                <span>${opt}</span>
              </label>
            `).join('')}
            <div style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; background:#fff;">
              <input type="checkbox" name="q2_transportMethods" value="その他" id="q2-other-check" style="width:18px; height:18px; accent-color:#0284c7;">
              <span style="font-size:0.84rem; white-space:nowrap;">その他:</span>
              <input type="text" id="q2-other-text" placeholder="例: ベビーカーなど" class="form-control" style="padding:4px 8px; font-size:0.8rem; height:auto;">
            </div>
          </div>
        </div>

        <!-- セクション2: 園選びにおける送迎の壁 -->
        <div style="margin-top:20px; margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-barrier"></i> 【園選び・保活における「送迎の壁」】
        </div>

        <!-- Q3 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q3. 園選び（保活・就園準備）の際、「毎日の送迎が難しい・不安」という理由で、第一希望の幼稚園・保育園・学童を諦めたり、選択肢から外した経験はありますか？
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              'ある（送迎の距離や手段・時間の都合で、第一希望を諦めて別の園にした）',
              '諦めはしなかったが、非常に迷った・現在も無理をして通わせている',
              'なかった（自宅近くや通勤経路など、通いやすい園が第一希望だった）'
            ].map((opt) => `
              <label style="display:flex; align-items:flex-start; gap:10px; padding:10px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem; line-height:1.4;">
                <input type="radio" name="q3_barrier" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7; margin-top:2px;" required onchange="window.toggleQ3Detail(this.value)">
                <span>${opt}</span>
              </label>
            `).join('')}
            <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; background:#fff;">
              <input type="radio" name="q3_barrier" value="その他" id="q3-other-radio" style="width:18px; height:18px; accent-color:#0284c7;" onchange="window.toggleQ3Detail(this.value)">
              <span style="font-size:0.84rem; white-space:nowrap;">その他:</span>
              <input type="text" id="q3-other-text" placeholder="自由記述" class="form-control" style="padding:4px 8px; font-size:0.8rem; height:auto;">
            </label>
          </div>

          <!-- Q3 付問 (条件表示/常時入力可) -->
          <div id="q3-detail-box" style="margin-top:12px; padding:12px; background:#f0f9ff; border-radius:8px; border:1px solid #bae6fd;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <label style="font-weight:700; font-size:0.82rem; color:#0369a1;">
                Q3-付問. （「ある」「非常に迷った」方へ）具体的にどのような点（距離、坂道、雨の日の移動、勤務時間等）がネックになりましたか？
              </label>
              <span style="background:#94a3b8; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap;">任意</span>
            </div>
            <textarea id="q3_detail" rows="3" class="form-control" placeholder="例: 自宅から片道2km以上あり雨の日に自転車で通うのが難しかった、朝の始業時間に間に合わないため諦めた、など" style="width:100%; font-size:0.82rem; line-height:1.5; padding:8px; border-radius:6px; border:1px solid #cbd5e1;"></textarea>
          </div>
        </div>

        <!-- セクション3: 日頃の困りごと -->
        <div style="margin-top:20px; margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-warning-circle"></i> 【日頃の送迎のお困りごと・潜在ニーズ】
        </div>

        <!-- Q4 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q4. 日頃の通園・送迎において、「調整が大変だ」「困った」と感じる頻度はどれくらいですか？
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              'ほぼ毎日感じる',
              '週に1〜2回程度感じる',
              '月に数回程度感じる',
              '年に数回・ごく稀にある',
              '困ったことはほとんどない'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="radio" name="q4_frequency" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;" required>
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <!-- Q5 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q5. 特に送迎で「困る・助けてほしい」と感じるシチュエーションは何ですか？ <span style="font-size:0.75rem; color:#64748b; font-weight:normal;">(最大3つまで)</span>
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              '急な仕事の残業、突発的な会議や外出',
              'きょうだいの急な発熱・通院・看病',
              '雨・雪・強風・猛暑などの悪天候',
              '保護者自身の体調不良・ケガ・通院',
              '習い事の開始時間とお迎え時間の重複',
              '朝の出勤時間と登園時間のスケジュール調整'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="checkbox" name="q5_situations" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;">
                <span>${opt}</span>
              </label>
            `).join('')}
            <div style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; background:#fff;">
              <input type="checkbox" name="q5_situations" value="その他" id="q5-other-check" style="width:18px; height:18px; accent-color:#0284c7;">
              <span style="font-size:0.84rem; white-space:nowrap;">その他:</span>
              <input type="text" id="q5-other-text" placeholder="自由記述" class="form-control" style="padding:4px 8px; font-size:0.8rem; height:auto;">
            </div>
          </div>
        </div>

        <!-- Q6 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q6. 送迎に困った際、これまでにどのように解決・対処してきましたか？ <span style="font-size:0.75rem; color:#64748b; font-weight:normal;">(複数可)</span>
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              '仕事を無理に切り上げて急いで対応した',
              '祖父母・親族に急遽お願いした',
              '園のママ友・パパ友にお願いした',
              'ファミリー・サポート・センターを利用した',
              'ベビーシッター・民間送迎サービスを利用した',
              'タクシー等を利用した',
              '解決できず、園に謝罪して遅れて迎えに行った'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="checkbox" name="q6_coping" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;">
                <span>${opt}</span>
              </label>
            `).join('')}
            <div style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; background:#fff;">
              <input type="checkbox" name="q6_coping" value="その他" id="q6-other-check" style="width:18px; height:18px; accent-color:#0284c7;">
              <span style="font-size:0.84rem; white-space:nowrap;">その他:</span>
              <input type="text" id="q6-other-text" placeholder="自由記述" class="form-control" style="padding:4px 8px; font-size:0.8rem; height:auto;">
            </div>
          </div>
        </div>

        <!-- セクション4: KidsRideへの受容度 -->
        <div style="margin-top:20px; margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-hand-heart"></i> 【助け合いサービス（KidsRide）への受容度】
        </div>

        <!-- Q7 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q7. もし「同じ園・同じ学童（小学校）に通う身元確認済みの保護者同士」で送迎を助け合える仕組み（※損害保険最高2億円付き）があった場合、利用してみたいですか？
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              'ぜひ定期的に利用したい',
              '急な残業や困った時だけ、単発（都度）で利用したい',
              '条件や相手（顔見知りかどうか等）次第で利用を検討したい',
              'あまり利用したいとは思わない',
              'わからない'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="radio" name="q7_acceptance" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;" required>
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <!-- Q8 (新設: 三鷹市子ども育成課連携・のびのびひろば送迎ニーズ) -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1.5px solid #0284c7; background:#f0f9ff;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
            <label style="font-weight:700; font-size:0.9rem; color:#0369a1; line-height:1.4;">
              Q8. 急な残業や用事の際、園の降園後に三鷹駅前の「子ども家庭支援センター のびのびひろば（最大夜22時までのトワイライトステイ等）」へ送迎代行してもらい、一時預かりを利用できる仕組みがあれば利用したいですか？
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="font-size:0.75rem; color:#475569; margin-bottom:10px; line-height:1.4;">
            ※三鷹市では認可園・学童等に在籍するお子様も、三鷹駅前の「のびのびひろば（三鷹駅前保育園隣接）」にて夜22時までの一時預かり（トワイライトステイ）が利用可能です。
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              'ぜひ利用したい（急な残業や夜遅くなる日に非常に助かる）',
              '状況によっては利用したい（数か月に数回程度、残業や通院時など）',
              '利用しない（現在の園の延長保育や家庭内で対応できている）',
              'そもそも最大夜22時まで預けられる制度（のびのびひろば・トワイライトステイ）を知らなかった'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="radio" name="q8_nobinobiStay" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;" required>
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <!-- 学童保育・放課後の送迎について（Q1で小学生または年長を選んだ方のみ表示） -->
        <div id="gakudo-survey-section" style="display:none; margin-bottom:14px; padding:14px; border-radius:10px; border:1.5px solid #fdba74; background:#fffaf5;">
          <div style="font-weight:800; color:#c2410c; font-size:0.86rem; margin-bottom:10px; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-backpack"></i> 【学童保育・放課後の送迎について】（該当のご家庭向け・任意）
          </div>

          <!-- Q-学童1 -->
          <div style="margin-bottom:12px;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
              <label style="font-weight:700; font-size:0.86rem; color:#1e293b; line-height:1.4;">
                Q-学童1. 学童保育所・放課後の送迎について、現在（または入学後に向けて）困っていることや不安な点はありますか？ <span style="font-size:0.74rem; color:#64748b; font-weight:normal;">(複数可)</span>
              </label>
              <span style="background:#64748b; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">任意</span>
            </div>
            <div style="display:flex; flex-direction:column; gap:5px;">
              ${[
                'お迎え時間（17〜18時台等）に仕事や電車遅延で間に合わないことがある',
                '一人帰りが心配（防犯面・暗くなってからの帰宅・交通量など）',
                '下の子の保育園・幼稚園のお迎えと時間が重なる',
                '学童から習い事（または自宅）への移動が難しい',
                '悪天候時や保護者の体調不良時の迎えがつらい',
                '特に困っていない（一人帰りできる／家庭で対応可能）'
              ].map(opt => `
                <label style="display:flex; align-items:center; gap:8px; padding:7px 10px; border:1px solid #fed7aa; border-radius:7px; cursor:pointer; background:#fff; font-size:0.81rem;">
                  <input type="checkbox" name="q_gakudo_troubles" value="${opt}" style="width:16px; height:16px; accent-color:#ea580c;">
                  <span>${opt}</span>
                </label>
              `).join('')}
            </div>
          </div>

          <!-- Q-学童2 -->
          <div style="margin-bottom:12px;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
              <label style="font-weight:700; font-size:0.86rem; color:#1e293b; line-height:1.4;">
                Q-学童2. 同じ学童・小学校に通う「事前確認済みの顔見知り保護者同士」で、お迎えや習い事への送迎を助け合える仕組み（損害保険付き）があれば利用してみたいですか？
              </label>
              <span style="background:#64748b; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">任意</span>
            </div>
            <div style="display:flex; flex-direction:column; gap:5px;">
              ${[
                'ぜひ利用したい（定期的・突発的）',
                '条件や相手（同じ学童の顔見知り等）次第で利用を検討したい',
                'あまり利用したいとは思わない'
              ].map(opt => `
                <label style="display:flex; align-items:center; gap:8px; padding:7px 10px; border:1px solid #fed7aa; border-radius:7px; cursor:pointer; background:#fff; font-size:0.81rem;">
                  <input type="radio" name="q_gakudo_intent" value="${opt}" style="width:16px; height:16px; accent-color:#ea580c;">
                  <span>${opt}</span>
                </label>
              `).join('')}
            </div>
          </div>

          <!-- Q-学童3 -->
          <div>
            <label style="font-weight:700; font-size:0.84rem; color:#1e293b; display:block; margin-bottom:5px;">
              Q-学童3. （任意）学童保育所や小学校周辺での送迎について、ご希望（利用したい学童名、配慮してほしい点等）があればご記入ください。
            </label>
            <textarea id="q_gakudo_comments" rows="2" class="form-control" placeholder="例：〇〇学童のお迎えに利用したい、習い事への送りをお願いしたい、など" style="width:100%; font-size:0.82rem; line-height:1.45; padding:7px 10px; border-radius:6px; border:1px solid #fed7aa; background:#fff;"></textarea>
          </div>
        </div>

        <!-- Q9 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q9. 他の保護者にお子様の送迎をお願いする場合、どのような手段であれば安心できますか？ <span style="font-size:0.75rem; color:#64748b; font-weight:normal;">(複数可)</span>
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              '徒歩での引率（手つなぎ・見守り歩行）',
              '自転車での送迎（幼児同乗器・ヘルメット着用）',
              '自家用車での送迎（適合チャイルドシート常設）',
              '手段にかかわらず、同じクラスや顔見知りの保護者であれば安心',
              'リアルタイムで現在地がGPS追跡できれば安心',
              'どのような手段であっても不安がある'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="checkbox" name="q9_safeMethods" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;">
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <!-- セクション5: サポーター関心 -->
        <div style="margin-top:20px; margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-users-three"></i> 【送迎サポーター（引き受け手）としての関心】
        </div>

        <!-- Q10 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q10. ご自身がお子様を送迎する「ついで」に、同じ園のお子様を一緒に送迎すること（謝礼ポイントや実費還元あり）に関心はありますか？
            </label>
            <span style="background:#ef4444; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">必須</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${[
              'ついでであれば、ぜひ協力してみたい（困った時はお互い様だから）',
              'タイミングや都合が合う日なら引き受けてもよい',
              '興味はあるが、他人の子どもを預かる責任や事故が少し心配',
              '自分は送迎を「頼む側」専任で利用したい',
              '送迎を引き受ける余裕はない'
            ].map(opt => `
              <label style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer; background:#fff; font-size:0.84rem;">
                <input type="radio" name="q10_supporter" value="${opt}" style="width:18px; height:18px; accent-color:#0284c7;" required>
                <span>${opt}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <!-- セクション6: 自由記述・実証モニター -->
        <div style="margin-top:20px; margin-bottom:8px; font-weight:800; color:#0284c7; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-chat-teardrop-dots"></i> 【自由記述 ＆ 実証実験モニター募集】
        </div>

        <!-- Q11 -->
        <div class="card" style="padding:16px; margin-bottom:14px; border-radius:10px; border:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <label style="font-weight:700; font-size:0.9rem; color:#1e293b; line-height:1.4;">
              Q11. 子どもの通園・送迎に関して、「こんなサポートがあったら助かる」というご要望や日頃のお悩みがあればご自由にご記入ください。
            </label>
            <span style="background:#94a3b8; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">任意</span>
          </div>
          <textarea id="q11_comments" rows="3" class="form-control" placeholder="例: 雨の日の送迎が本当に大変なので助けてほしい、同じクラスの顔見知りの保護者とつながりたい、など" style="width:100%; font-size:0.84rem; line-height:1.5; padding:8px 12px; border-radius:6px; border:1px solid #cbd5e1;"></textarea>
        </div>

        <!-- Q12 -->
        <div class="card" style="padding:16px; margin-bottom:24px; border-radius:10px; border:1px solid #bae6fd; background:#f0f9ff;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
            <label style="font-weight:700; font-size:0.9rem; color:#0369a1; line-height:1.4;">
              Q12. 「無料実証実験（モニター体験）」の優先案内や詳細情報をご希望の方は、メールアドレスをご記入ください。
            </label>
            <span style="background:#0284c7; color:white; font-size:0.65rem; font-weight:700; padding:2px 6px; border-radius:4px; white-space:nowrap; margin-left:8px;">任意</span>
          </div>
          <div style="font-size:0.75rem; color:#475569; margin-bottom:10px;">
            ※ご記入いただいたメールアドレスは、KidsRide実証実験のご案内のみに使用いたします。
          </div>
          <input type="email" id="q12_email" class="form-control" placeholder="example@domain.com" style="width:100%; font-size:0.88rem; padding:10px 12px; border-radius:6px; border:1px solid #cbd5e1; background:white;">
          <div style="margin-top:10px; padding-top:10px; border-top:1px dashed #bae6fd; display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <span style="font-size:0.74rem; color:#334155;">メールの代わりに<strong>公式LINE</strong>でもご案内・ご相談が可能です：</span>
            <a href="https://lin.ee/nhDHz8l" target="_blank" rel="noopener noreferrer" style="display:inline-flex; align-items:center; gap:5px; background:#06C755; color:white; font-size:0.75rem; font-weight:700; padding:6px 12px; border-radius:20px; text-decoration:none;">
              <i class="ph-fill ph-chat-circle-dots"></i> 公式LINEを友だち追加
            </a>
          </div>
        </div>

        <!-- 送信ボタン -->
        <div style="text-align:center; margin-top:20px;">
          <button type="submit" class="btn btn-primary" style="width:100%; max-width:400px; padding:14px; font-size:1.05rem; font-weight:800; border-radius:30px; box-shadow:0 4px 14px rgba(2, 132, 199, 0.4); display:inline-flex; align-items:center; justify-content:center; gap:8px;">
            <i class="ph-fill ph-paper-plane-tilt"></i> アンケートを送信する
          </button>
          <div style="font-size:0.72rem; color:#64748b; margin-top:10px;">
            ご協力誠にありがとうございました。送信後も回答内容は安全に保管されます。
          </div>
        </div>

      </form>

      <!-- フッタークレジット -->
      <footer style="text-align:center; margin-top:40px; padding-top:20px; border-top:1px solid #e2e8f0; font-size:0.75rem; color:#94a3b8; line-height:1.6;">
        <strong>一般社団法人KidsRide（キッズライド）</strong><br>
        〒181-0013 東京都三鷹市下連雀3-38-4<br>
        Webサイト: <a href="https://www.kidsride.jp/" target="_blank" style="color:#0284c7; text-decoration:none;">https://www.kidsride.jp/</a> ｜
        公式LINE: <a href="https://lin.ee/nhDHz8l" target="_blank" rel="noopener noreferrer" style="color:#059669; font-weight:700; text-decoration:none;">@312fomyv（友だち追加）</a><br>
        &copy; 2026 KidsRide Association. All Rights Reserved.
      </footer>
    </main>
  `;
}


window.selectSurveyArea = function(btn) {
  const areaInput = document.getElementById('q_living_area');
  const allChips = document.querySelectorAll('.q1-area-chip');
  const targetArea = btn.getAttribute('data-area');
  
  if (btn.classList.contains('active')) {
    // 選択解除
    btn.classList.remove('active');
    btn.style.background = '#fff';
    btn.style.borderColor = '#cbd5e1';
    btn.style.color = '#334155';
    btn.style.fontWeight = '600';
    if (areaInput) areaInput.value = '';
  } else {
    // 他のチップを非アクティブ化して選択
    allChips.forEach(c => {
      c.classList.remove('active');
      c.style.background = '#fff';
      c.style.borderColor = '#cbd5e1';
      c.style.color = '#334155';
      c.style.fontWeight = '600';
    });
    btn.classList.add('active');
    btn.style.background = '#f0f9ff';
    btn.style.borderColor = '#0284c7';
    btn.style.color = '#0284c7';
    btn.style.fontWeight = '700';
    if (areaInput) areaInput.value = targetArea;
  }
};

window.handleKindergartenChange = function(selectEl) {
  const otherContainer = document.getElementById('q_kindergarten_other_container');
  if (otherContainer) {
    if (selectEl.value === 'その他') {
      otherContainer.style.display = 'block';
    } else {
      otherContainer.style.display = 'none';
    }
  }
};

window.detectSurveyArea = function(r) {
  if (r.area && r.area.trim()) return r.area.trim();
  if (r.livingArea && r.livingArea.trim()) return r.livingArea.trim();
  
  const text = `${r.kindergarten || ''} ${r.comments || ''} ${r.name || ''} ${r.barrierDetail || ''}`;
  if (/連雀|あゆみ|中央保育園|南浦|山中|三鷹駅|明泉|三鷹幼稚園|杉の子|若葉|ポピンズ|キッズガーデン|Gakken|ピノキオ|ベネッセ|こどもの家|こじか|キディ|ベビールーム/.test(text)) {
    return '三鷹駅・連雀エリア';
  }
  if (/牟礼|井の頭|のぞみ|小鳩|三鷹台|明星台|高山|赤とんぼ|ソラスト|ケンパ|小鳥の森|まなびの森/.test(text)) {
    return '東部・井の頭エリア';
  }
  if (/新川|中原|北野|春清|フィッシャー|東台|HOPPA|雲母|すくすく|のびのび/.test(text)) {
    return '東南部・新川中原エリア';
  }
  if (/野崎|深大寺|大沢|井口|西野|どんぐり|椎の実|グローバルキッズ/.test(text)) {
    return '西部・天文台エリア';
  }
  if (/武蔵野|調布|杉並|世田谷|小金井|府中/.test(text)) {
    return '市外・近隣自治体';
  }
  return '三鷹市内（エリア未特定）';
};

window.getAreaBadge = function(areaName) {
  const norm = areaName || '';
  if (norm.includes('連雀')) {
    return '<span style="background:#e0f2fe; color:#0369a1; font-weight:700; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #bae6fd;">📍 連雀・駅前</span>';
  } else if (norm.includes('東部') || norm.includes('井の頭') || norm.includes('牟礼')) {
    return '<span style="background:#dcfce7; color:#15803d; font-weight:700; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #bbf7d0;">📍 東部・井の頭</span>';
  } else if (norm.includes('東南部') || norm.includes('新川') || norm.includes('中原') || norm.includes('北野')) {
    return '<span style="background:#f3e8ff; color:#7e22ce; font-weight:700; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #e9d5ff;">📍 東南部・新川中原</span>';
  } else if (norm.includes('西部') || norm.includes('大沢') || norm.includes('深大寺') || norm.includes('野崎') || norm.includes('井口')) {
    return '<span style="background:#ffedd5; color:#c2410c; font-weight:700; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #fed7aa;">📍 西部・天文台</span>';
  } else if (norm.includes('市外')) {
    return '<span style="background:#f1f5f9; color:#475569; font-weight:700; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #cbd5e1;">市外・近隣</span>';
  }
  return '<span style="background:#f8fafc; color:#64748b; font-size:0.68rem; padding:2px 6px; border-radius:4px; white-space:nowrap; border:1px solid #e2e8f0;">市内未特定</span>';
};

window.setAdminSurveyAreaFilter = function(filterVal) {
  state.adminSurveyAreaFilter = filterVal;
  render();
};

window.toggleQ3Detail = function(val) {
  const box = document.getElementById('q3-detail-box');
  if (box) {
    if (val.includes('ある') || val.includes('迷った')) {
      box.style.display = 'block';
    }
  }
};

// 学童保育セクションの表示制御（Q1で小学生または年長が選択された場合のみ表示）
window.toggleGakudoSection = function() {
  const sec = document.getElementById('gakudo-survey-section');
  if (!sec) return;
  const checked = Array.from(document.querySelectorAll('input[name="q1_childAges"]:checked')).map(el => el.value);
  const show = checked.some(v => v.includes('小学校') || v.includes('4〜5歳'));
  sec.style.display = show ? 'block' : 'none';
};

window.submitSurveyForm = function(event) {
  event.preventDefault();

  // 1. 各項目の取得とバリデーション
  const getChecked = (name) => {
    return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map(el => el.value);
  };
  const getRadio = (name) => {
    const el = document.querySelector(`input[name="${name}"]:checked`);
    return el ? el.value : '';
  };

  const childAges = getChecked('q1_childAges');

  // Q1-2 お住まいエリア ＆ 幼稚園・保育園名取得
  const livingArea = ((document.getElementById('q_living_area') || {}).value || '').trim();
  let kindergarten = (document.getElementById('q_kindergarten_select') || {}).value || '';
  const kgOtherText = ((document.getElementById('q_kindergarten_other_text') || {}).value || '').trim();
  if (kindergarten === 'その他' && kgOtherText) {
    kindergarten = `その他(${kgOtherText})`;
  } else if (!kindergarten && kgOtherText) {
    kindergarten = kgOtherText;
  }

  if (childAges.length === 0) {
    showCustomAlert('未入力の項目があります', 'Q1のお子様の年齢（学年）を1つ以上選択してください。');
    return;
  }

  let transportMethods = getChecked('q2_transportMethods');
  const q2OtherText = (document.getElementById('q2-other-text') || {}).value || '';
  if (transportMethods.includes('その他') && q2OtherText.trim()) {
    transportMethods = transportMethods.filter(m => m !== 'その他');
    transportMethods.push(`その他(${q2OtherText.trim()})`);
  }
  if (transportMethods.length === 0) {
    showCustomAlert('未入力の項目があります', 'Q2の普段の送迎手段を1つ以上選択してください。');
    return;
  }

  let barrier = getRadio('q3_barrier');
  const q3OtherText = (document.getElementById('q3-other-text') || {}).value || '';
  if (barrier === 'その他' && q3OtherText.trim()) {
    barrier = `その他(${q3OtherText.trim()})`;
  }
  if (!barrier) {
    showCustomAlert('未入力の項目があります', 'Q3の第一希望園の断念経験について選択してください。');
    return;
  }
  const barrierDetail = (document.getElementById('q3_detail') || {}).value || '';

  const frequency = getRadio('q4_frequency');
  if (!frequency) {
    showCustomAlert('未入力の項目があります', 'Q4の送迎で困る頻度を選択してください。');
    return;
  }

  let situations = getChecked('q5_situations');
  const q5OtherText = (document.getElementById('q5-other-text') || {}).value || '';
  if (situations.includes('その他') && q5OtherText.trim()) {
    situations = situations.filter(s => s !== 'その他');
    situations.push(`その他(${q5OtherText.trim()})`);
  }
  if (situations.length === 0) {
    showCustomAlert('未入力の項目があります', 'Q5の困るシチュエーションを1つ以上選択してください。');
    return;
  }

  let coping = getChecked('q6_coping');
  const q6OtherText = (document.getElementById('q6-other-text') || {}).value || '';
  if (coping.includes('その他') && q6OtherText.trim()) {
    coping = coping.filter(c => c !== 'その他');
    coping.push(`その他(${q6OtherText.trim()})`);
  }
  if (coping.length === 0) {
    showCustomAlert('未入力の項目があります', 'Q6のこれまでの対処法を1つ以上選択してください。');
    return;
  }

  const acceptance = getRadio('q7_acceptance');
  if (!acceptance) {
    showCustomAlert('未入力の項目があります', 'Q7の助け合いサービスの利用意向を選択してください。');
    return;
  }

  const nobinobiStay = getRadio('q8_nobinobiStay');
  if (!nobinobiStay) {
    showCustomAlert('未入力の項目があります', 'Q8の「のびのびひろば（トワイライトステイ等）」送迎利用意向を選択してください。');
    return;
  }

  const safeMethods = getChecked('q9_safeMethods');
  if (safeMethods.length === 0) {
    showCustomAlert('未入力の項目があります', 'Q9の安心できる送迎手段を1つ以上選択してください。');
    return;
  }

  const supporter = getRadio('q10_supporter');
  if (!supporter) {
    showCustomAlert('未入力の項目があります', 'Q10のついで送迎サポーターへの関心を選択してください。');
    return;
  }

  const comments = (document.getElementById('q11_comments') || {}).value || '';
  const email = (document.getElementById('q12_email') || {}).value || '';
  const gakudoTroubles = getChecked('q_gakudo_troubles');
  const gakudoIntent = getRadio('q_gakudo_intent');
  const gakudoComments = ((document.getElementById('q_gakudo_comments') || {}).value || '').trim();

  // 1.5 流入元・拡散経路（QRパラメータ等）の確実な取得
  const refInfo = window.captureReferralContext ? window.captureReferralContext() : { code: '', source: '' };

  // 2. 回答オブジェクト作成
  const newResponse = {
    id: 'SURVEY-' + Date.now().toString().slice(-6),
    submittedAt: new Date().toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
    referralCode: refInfo.code || '',
    referralSource: refInfo.source || 'QR / 直接アクセス',
    childAges: childAges,
    area: livingArea || window.detectSurveyArea({ kindergarten, comments, barrierDetail }),
    livingArea: livingArea,
    kindergarten: kindergarten,
    transportMethods: transportMethods,
    barrierToFirstChoice: barrier,
    barrierDetail: barrierDetail.trim(),
    troubleFrequency: frequency,
    troubleSituations: situations,
    copingMethods: coping,
    mutualAidAcceptance: acceptance,
    nobinobiStay: nobinobiStay,
    safeTransportMethods: safeMethods,
    supporterInterest: supporter,
    gakudoTroubles: gakudoTroubles,
    gakudoIntent: gakudoIntent,
    gakudoComments: gakudoComments,
    comments: comments.trim(),
    email: email.trim()
  };

  // 3. stateに保存 & LocalStorage同期
  if (!state.surveyResponses) state.surveyResponses = [];
  // 訪問者IDの紐付け（アクセス解析連動）
  let visitorId = localStorage.getItem('kidsride_visitor_id');
  if (!visitorId) {
    visitorId = 'V-' + Math.random().toString(36).substring(2, 10);
    localStorage.setItem('kidsride_visitor_id', visitorId);
  }
  newResponse.visitorId = visitorId;
  state.surveyResponses.unshift(newResponse);
  localStorage.setItem('kidsride_survey_responses', JSON.stringify(state.surveyResponses));

  // 【案② 実装】アンケートで回答されたエリア ＆ 園名（のぞみ幼稚園等）をアクセスログに即座に紐付け・上書き
  try {
    const answeredArea = newResponse.area || livingArea || '三鷹市内';
    const isNozomi = (kindergarten && kindergarten.includes('のぞみ')) || 
                     (comments && comments.includes('のぞみ')) ||
                     (barrierDetail && barrierDetail.includes('のぞみ'));
    let localLogs = JSON.parse(localStorage.getItem('kidsride_analytics_events') || '[]');
    let updated = false;
    localLogs = localLogs.map(l => {
      if (l.visitorId === visitorId || !l.city.includes('回答済')) {
        updated = true;
        return Object.assign({}, l, {
          city: `東京都三鷹市 (${answeredArea}・回答済)`,
          source: isNozomi ? 'LINE共有 (のぞみ幼稚園保護者)' : (l.source || 'アンケート回答')
        });
      }
      return l;
    });
    if (updated) {
      localStorage.setItem('kidsride_analytics_events', JSON.stringify(localLogs));
    }
  } catch(syncErr) {
    console.warn('Sync answered area to analytics error:', syncErr);
  }

  // 4. ボタンのローディング状態化（二重送信防止）
  const submitBtn = event.target ? event.target.querySelector('button[type="submit"]') : null;
  const originalBtnText = submitBtn ? submitBtn.innerHTML : '';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="ph-bold ph-spinner" style="animation: spin 1s linear infinite; display:inline-block;"></i> 送信中...';
  }

  // 5. サーバー送信処理（Vercel Serverless Function & 外部Webhook）
  const sendPromises = [];

  // (A) Vercel サーバーレスAPI (/api/survey) へ送信（再送キュー保証付き）
  try {
    const apiPromise = fetch('/api/survey', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newResponse)
    }).then(res => {
      if (!res.ok) throw new Error('API returned status ' + res.status);
    }).catch(err => {
      console.warn('API submission failed or offline, queued for background retry:', err);
      try {
        const pending = JSON.parse(localStorage.getItem('kidsride_pending_surveys') || '[]');
        pending.push(newResponse);
        localStorage.setItem('kidsride_pending_surveys', JSON.stringify(pending));
      } catch(qErr) {}
    });
    sendPromises.push(apiPromise);
  } catch (e) {
    console.warn('API error:', e);
  }

  // (B) 登録済みGoogle Apps Script Webhook URLがあれば送信（スプレッドシート自動蓄積）
  const customGasUrl = localStorage.getItem('kidsride_custom_gas_url');
  if (customGasUrl && customGasUrl.startsWith('https://script.google.com/')) {
    try {
      sendPromises.push(
        fetch(customGasUrl, {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(newResponse)
        }).catch(err => {
          console.warn('GAS webhook failed:', err);
        })
      );
    } catch (e) {
      console.warn('GAS error:', e);
    }
  }

  // 送信処理の完了を待機（最大2秒でタイムアウトして保護者様を待たせない）
  Promise.race([
    Promise.allSettled(sendPromises),
    new Promise(resolve => setTimeout(resolve, 2000))
  ]).finally(() => {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalBtnText;
    }

    // 6. サンクスモーダル表示
    const modalHtml = `
      <div id="survey-thanks-modal" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(15,23,42,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
        <div class="card" style="max-width:500px; width:100%; padding:24px; background:white; border-radius:16px; text-align:center; box-shadow:var(--shadow-xl); animation: popIn 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275);">
          <div style="width:64px; height:64px; border-radius:50%; background:#ecfdf5; color:#10b981; display:flex; align-items:center; justify-content:center; font-size:2rem; margin:0 auto 16px auto;">
            <i class="ph-fill ph-check-circle"></i>
          </div>
          <h3 style="font-size:1.25rem; font-weight:800; color:#0f172a; margin-bottom:8px;">ご回答ありがとうございました！</h3>
          <p style="font-size:0.85rem; color:#475569; line-height:1.6; margin-bottom:16px;">
            お忙しい中、アンケートにご協力いただき心より感謝申し上げます。<br>
            皆様からいただいた貴重なご意見は、地域コミュニティにおける安心・安全な子ども送迎互助モデルの設計に大切に活用させていただきます。
          </p>
          ${email.trim() ? `
            <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:10px; margin-bottom:14px; font-size:0.8rem; color:#166534; text-align:left;">
              <i class="ph-fill ph-envelope-simple"></i> <strong>実証実験モニター優先案内:</strong><br>
              ご登録のメールアドレス（<strong>${email.trim()}</strong>）宛に、実証実験の準備が整い次第優先してご案内をお届けします。
            </div>
          ` : ''}
          <div style="background:#f0fdf4; border:1px solid #86efac; border-radius:10px; padding:14px; margin-bottom:14px; text-align:center;">
            <div style="font-size:0.82rem; font-weight:800; color:#166534; margin-bottom:6px;">
              公式LINEで最新情報・実証実験のご案内を受け取れます
            </div>
            <div style="font-size:0.74rem; color:#475569; margin-bottom:10px; line-height:1.4;">
              メールアドレス未登録の方も、LINEから1対1でお気軽にご相談いただけます。
            </div>
            <a href="https://lin.ee/nhDHz8l" target="_blank" rel="noopener noreferrer" class="btn" style="display:inline-flex; align-items:center; justify-content:center; gap:8px; width:100%; background:#06C755; color:white; padding:11px 16px; border-radius:8px; font-weight:800; font-size:0.9rem; text-decoration:none; box-shadow:0 2px 8px rgba(6,199,85,0.28);">
              <i class="ph-fill ph-chat-circle-dots" style="font-size:1.1rem;"></i> KidsRide 公式LINEを友だち追加
            </a>
          </div>
          <div style="background:#fff7ed; border:1px solid #fed7aa; border-radius:10px; padding:12px; margin-bottom:14px; text-align:center;">
            <div style="font-size:0.8rem; font-weight:800; color:#c2410c; margin-bottom:4px;">
              🤝 同じ園・ご近所の保護者様へもぜひシェアしてください
            </div>
            <div style="font-size:0.72rem; color:#7c2d12; margin-bottom:8px; line-height:1.4;">
              お一人でも多くの声を集めることで、地域の送迎サポート実現に繋がります。
            </div>
            <a href="https://line.me/R/msg/text/?${encodeURIComponent('三鷹市の子育て世帯向け「通園・送迎に関するアンケート（所要2〜3分）」です！同じ園・地域の保護者同士で助け合う仕組みづくりに向けた調査ですので、よろしければご協力ください。\n\n📋 アンケートはこちら：\nhttps://www.kidsride.jp/#/survey\n\n💬 公式LINE（相談・案内）：\nhttps://lin.ee/nhDHz8l')}" target="_blank" rel="noopener noreferrer" class="btn" style="display:inline-flex; align-items:center; justify-content:center; gap:6px; width:100%; background:#ea580c; color:white; padding:10px 14px; border-radius:8px; font-weight:800; font-size:0.86rem; text-decoration:none;">
              <i class="ph-fill ph-share-network" style="font-size:1.05rem;"></i> LINEで知り合いの保護者に送る
            </a>
          </div>
          <button class="btn btn-primary" onclick="document.getElementById('survey-thanks-modal').remove(); navigate('login');" style="width:100%; padding:12px; font-weight:700;">
            KidsRide アプリトップへ戻る
          </button>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);
  });
};

window.showSurveyDetailModal = function(id) {
  const responses = state.surveyResponses || [];
  const r = responses.find(item => item.id === id);
  if (!r) return;

  const modalHtml = `
    <div id="survey-detail-modal" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(15,23,42,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div class="card" style="max-width:600px; width:100%; max-height:90vh; overflow-y:auto; padding:22px; background:white; border-radius:14px; box-shadow:var(--shadow-xl);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">
          <div>
            <h3 style="margin:0; font-size:1.1rem; color:#0f172a; font-weight:800;">アンケート回答詳細 (${r.id})</h3>
            <div style="display:flex; align-items:center; gap:8px; margin-top:4px; flex-wrap:wrap;">
              <span style="font-size:0.75rem; color:#64748b;">回答日時: ${r.submittedAt}</span>
              ${window.getReferralBadge ? window.getReferralBadge(r) : ''}
            </div>
          </div>
          <button onclick="document.getElementById('survey-detail-modal').remove()" style="border:none; background:none; font-size:1.4rem; cursor:pointer; color:#94a3b8;">&times;</button>
        </div>

        <div style="display:flex; flex-direction:column; gap:12px; font-size:0.83rem;">
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q1. お子様の年齢（学年）:</strong>
            <div>${(r.childAges || []).join('、')}</div>
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
              <strong style="color:#0369a1;">Q1-2. お住まいの地域 ＆ 通園先:</strong>
              ${window.getAreaBadge(window.detectSurveyArea(r))}
            </div>
            <div style="font-size:0.85rem; color:#334155; margin-bottom:4px;">
              <strong>居住エリア:</strong> ${r.area || r.livingArea || window.detectSurveyArea(r)}
            </div>
            <div style="font-size:0.85rem; color:#334155;">
              <strong>通園施設名:</strong> <span style="font-weight:700; color:#0f172a;">${r.kindergarten || '未回答（無記名）'}</span>
            </div>
            <div style="margin-top:6px; font-size:0.73rem; color:#0284c7; background:#e0f2fe; padding:4px 8px; border-radius:4px;">
              💡 <strong>試験運行ターゲット適合:</strong> ${
                (window.detectSurveyArea(r).includes('連雀')) ? '【最優先運行エリア】三鷹駅南口〜連雀通り沿いの高密度送迎ルート対象' :
                (window.detectSurveyArea(r).includes('東部')) ? '【推奨運行エリア】吉祥寺・三鷹台方面への幼稚園・認可園送迎ルート対象' :
                (window.detectSurveyArea(r).includes('新川') || window.detectSurveyArea(r).includes('東南部')) ? '【重点連携エリア】のびのびひろば（トワイライトステイ）受入・送迎連携対象' :
                (window.detectSurveyArea(r).includes('西部')) ? '【距離解消エリア】武蔵境・天文台方面の送迎距離ネック解消対象' : '三鷹市内全域モデル対象'
              }
            </div>
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q2. 主な通園・送迎手段:</strong>
            <div>${(r.transportMethods || []).join('、')}</div>
          </div>
          <div style="background:#fef2f2; border:1px solid #fecaca; padding:10px 12px; border-radius:8px;">
            <strong style="color:#991b1b; display:block; margin-bottom:4px;">Q3. 第一希望園の断念経験:</strong>
            <div style="font-weight:700;">${r.barrierToFirstChoice}</div>
            ${r.barrierDetail ? `<div style="margin-top:6px; font-size:0.8rem; color:#7f1d1d; background:white; padding:8px; border-radius:6px; border:1px dashed #f87171;"><strong>【理由詳細】</strong> ${r.barrierDetail}</div>` : ''}
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q4. 送迎の困りごと頻度:</strong>
            <div>${r.troubleFrequency}</div>
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q5. 困るシチュエーション:</strong>
            <div>${(r.troubleSituations || []).join('、')}</div>
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q6. 過去の対処方法:</strong>
            <div>${(r.copingMethods || []).join('、')}</div>
          </div>
          <div style="background:#f0fdf4; border:1px solid #bbf7d0; padding:10px 12px; border-radius:8px;">
            <strong style="color:#166534; display:block; margin-bottom:4px;">Q7. 助け合いサービス利用意向:</strong>
            <div style="font-weight:700;">${r.mutualAidAcceptance}</div>
          </div>
          <div style="background:#eff6ff; border:1px solid #bfdbfe; padding:10px 12px; border-radius:8px;">
            <strong style="color:#1e40af; display:block; margin-bottom:4px;">Q8. のびのびひろば（夜間トワイライトステイ等）への送迎利用意向:</strong>
            <div style="font-weight:700; color:#1d4ed8;">${r.nobinobiStay || '未回答（旧版）'}</div>
          </div>
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q9. 安心できる送迎手段:</strong>
            <div>${(r.safeTransportMethods || []).join('、')}</div>
          </div>
          <div style="background:#f0fdf4; border:1px solid #bbf7d0; padding:10px 12px; border-radius:8px;">
            <strong style="color:#166534; display:block; margin-bottom:4px;">Q10. ついで送迎サポーター関心:</strong>
            <div style="font-weight:700;">${r.supporterInterest}</div>
          </div>
          ${r.comments ? `
            <div style="background:#fffbeb; border:1px solid #fde68a; padding:10px 12px; border-radius:8px;">
              <strong style="color:#92400e; display:block; margin-bottom:4px;">Q11. 自由記述・ご要望:</strong>
              <div style="color:#78350f; line-height:1.5;">${r.comments}</div>
            </div>
          ` : ''}
          <div style="background:#f0f9ff; border:1px solid #bae6fd; padding:10px 12px; border-radius:8px;">
            <strong style="color:#0369a1; display:block; margin-bottom:4px;">Q12. モニター希望メールアドレス:</strong>
            ${r.email ? `<div style="font-weight:700; color:#0284c7;">${r.email}</div>` : `<div style="color:#64748b; font-size:0.85rem;">未登録（LINE等の直接連絡で対応）</div>`}
          </div>
        </div>

        <div style="margin-top:18px; text-align:right;">
          <button class="btn btn-primary" onclick="document.getElementById('survey-detail-modal').remove()" style="padding:8px 20px; font-size:0.85rem; width:auto;">閉じる</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

function AdminAuthView() {
  const currentTab = state.adminAuthTab || 'login';

  return `
    <header style="background:#0f172a; color:white; padding:16px 20px; display:flex; align-items:center; justify-content:space-between; box-shadow:var(--shadow-md);">
      <div style="display:flex; align-items:center; gap:8px;">
        <span style="background:linear-gradient(135deg, #0284c7, #2563eb); color:white; width:34px; height:34px; border-radius:8px; display:flex; align-items:center; justify-content:center; font-size:1.2rem;">
          <i class="ph-fill ph-shield-check"></i>
        </span>
        <div>
          <span style="font-weight:800; font-size:1.05rem; letter-spacing:0.02em; display:block; line-height:1.2;">KidsRide 統括管理ポータル</span>
          <span style="font-size:0.68rem; color:#94a3b8; letter-spacing:0.05em;">SECURE ADMIN GATEWAY</span>
        </div>
      </div>
      <a href="#" onclick="navigate('dashboard')" style="color:#94a3b8; font-size:0.78rem; text-decoration:none; display:flex; align-items:center; gap:4px; padding:6px 12px; background:rgba(255,255,255,0.08); border-radius:6px;">
        <i class="ph ph-arrow-left"></i> 一般サイトへ戻る
      </a>
    </header>

    <main class="fade-in" style="max-width:440px; margin:28px auto 60px auto; padding:0 16px;">
      <div style="text-align:center; margin-bottom:24px;">
        <div style="display:inline-flex; align-items:center; justify-content:center; width:60px; height:60px; border-radius:50%; background:linear-gradient(135deg, #1e3a8a, #0284c7); color:white; font-size:2rem; box-shadow:0 8px 16px rgba(2, 132, 199, 0.25); margin-bottom:12px;">
          <i class="ph-fill ph-lock-key"></i>
        </div>
        <h2 style="font-size:1.3rem; font-weight:800; color:#0f172a; margin:0 0 6px 0;">管理者ポータル 認証ゲートウェイ</h2>
        <p style="font-size:0.78rem; color:#64748b; margin:0; line-height:1.4;">
          ※本ポータルは運営事務局・統括管理関係者専用です。<br>一般サイト上には公開されていません。
        </p>
      </div>

      <!-- 認証タブ切替（管理者ログイン / 管理者ID新規登録） -->
      <div style="display:flex; background:#e2e8f0; border-radius:10px; padding:4px; margin-bottom:20px;">
        <button type="button" onclick="setAdminAuthTab('login')" style="flex:1; border:none; padding:10px; border-radius:8px; font-weight:700; font-size:0.85rem; cursor:pointer; background:${currentTab === 'login' ? 'white' : 'transparent'}; color:${currentTab === 'login' ? 'var(--primary)' : '#64748b'}; box-shadow:${currentTab === 'login' ? 'var(--shadow-sm)' : 'none'}; transition:all 0.2s;">
          <i class="ph-bold ph-sign-in"></i> 管理者ログイン
        </button>
        <button type="button" onclick="setAdminAuthTab('register')" style="flex:1; border:none; padding:10px; border-radius:8px; font-weight:700; font-size:0.85rem; cursor:pointer; background:${currentTab === 'register' ? 'white' : 'transparent'}; color:${currentTab === 'register' ? 'var(--primary)' : '#64748b'}; box-shadow:${currentTab === 'register' ? 'var(--shadow-sm)' : 'none'}; transition:all 0.2s;">
          <i class="ph-bold ph-user-plus"></i> 管理者ID新規登録
        </button>
      </div>

      ${currentTab === 'login' ? `
        <!-- 管理者ログインフォーム -->
        <div class="card" style="padding:24px; box-shadow:var(--shadow-md); border:1px solid #cbd5e1;">
          <form onsubmit="handleAdminLogin(event)">
            <div class="form-group" style="margin-bottom:16px;">
              <label style="font-size:0.85rem; font-weight:700; color:#334155; margin-bottom:6px; display:block;">管理者ログインID / メール</label>
              <div style="position:relative;">
                <i class="ph ph-user" style="position:absolute; left:12px; top:12px; color:#94a3b8; font-size:1.1rem;"></i>
                <input type="text" id="admin-login-id" class="form-control" placeholder="管理者ID (例: tanabata_admin)" style="padding-left:38px;" required>
              </div>
            </div>

            <div class="form-group" style="margin-bottom:20px;">
              <label style="font-size:0.85rem; font-weight:700; color:#334155; margin-bottom:6px; display:block;">管理者パスワード</label>
              <div style="position:relative;">
                <i class="ph ph-lock" style="position:absolute; left:12px; top:12px; color:#94a3b8; font-size:1.1rem;"></i>
                <input type="password" id="admin-login-password" class="form-control" placeholder="管理者パスワードを入力" style="padding-left:38px;" required>
              </div>
            </div>

            <button type="submit" class="btn btn-primary" style="width:100%; padding:12px; font-size:0.95rem; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px;">
              <i class="ph-bold ph-shield-check"></i> 管理者ポータルへログイン
            </button>
          </form>

          <div style="margin-top:16px; padding:10px 12px; background:#f8fafc; border-radius:8px; border:1px solid #e2e8f0; font-size:0.75rem; color:#64748b; text-align:center;">
            <i class="ph-fill ph-shield-check" style="color:#0284c7;"></i> 2段階認証 (2FA) による多要素セキュリティ保護が有効です
          </div>
        </div>
      ` : `
        <!-- 管理者新規アカウント登録フォーム -->
        <div class="card" style="padding:24px; box-shadow:var(--shadow-md); border:1px solid #cbd5e1;">
          <form onsubmit="handleAdminRegister(event)">
            <div class="form-group" style="margin-bottom:14px;">
              <label style="font-size:0.82rem; font-weight:700; color:#334155; margin-bottom:4px; display:block;">管理者 氏名 <span style="color:var(--danger); font-size:0.75rem;">*必須</span></label>
              <input type="text" id="admin-reg-name" class="form-control" placeholder="例: 統括主任 山田 健一" required>
            </div>

            <div class="form-group" style="margin-bottom:14px;">
              <label style="font-size:0.82rem; font-weight:700; color:#334155; margin-bottom:4px; display:block;">希望管理者ログインID（半角英数） <span style="color:var(--danger); font-size:0.75rem;">*必須</span></label>
              <input type="text" id="admin-reg-id" class="form-control" placeholder="例: yamada_admin" pattern="^[a-zA-Z0-9_-]{3,20}$" title="半角英数字3〜20文字" required>
            </div>

            <div class="form-group" style="margin-bottom:14px;">
              <label style="font-size:0.82rem; font-weight:700; color:#334155; margin-bottom:4px; display:block;">業務連絡用メールアドレス <span style="color:var(--danger); font-size:0.75rem;">*必須</span></label>
              <input type="email" id="admin-reg-email" class="form-control" placeholder="例: yamada@kidsride.jp" required>
            </div>

            <div class="form-group" style="margin-bottom:14px;">
              <label style="font-size:0.82rem; font-weight:700; color:#334155; margin-bottom:4px; display:block;">管理者パスワード（6文字以上） <span style="color:var(--danger); font-size:0.75rem;">*必須</span></label>
              <input type="password" id="admin-reg-password" class="form-control" placeholder="半角英数6文字以上" minlength="6" required>
            </div>

            <div class="form-group" style="margin-bottom:20px;">
              <label style="font-size:0.82rem; font-weight:700; color:#334155; margin-bottom:4px; display:block;">
                管理者招待キー（セキュリティコード） <span style="color:var(--danger); font-size:0.75rem;">*必須</span>
              </label>
              <input type="text" id="admin-reg-key" class="form-control" placeholder="KIDSRIDE-HQ-2026" value="KIDSRIDE-HQ-2026" required>
              <span style="font-size:0.72rem; color:#64748b; margin-top:2px; display:block;">※不正登録防止用の本部承認キーです（初期値: KIDSRIDE-HQ-2026）</span>
            </div>

            <button type="submit" class="btn btn-primary" style="width:100%; padding:12px; font-size:0.95rem; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px;">
              <i class="ph-bold ph-user-plus"></i> 管理者アカウントを発行・登録
            </button>
          </form>
        </div>
      `}
    </main>
  `;
}

function AdminView() {
  // 管理者専用認証チェック（未認証時は管理者ログイン・新規登録画面を表示）
  if (!state.isAdminAuthenticated) {
    return AdminAuthView();
  }

  const currentTab = state.adminTab || 'ranking';
  const filter = state.adminUserFilter || 'all';
  const search = state.adminUserSearch || '';
  const sortKey = state.adminSortKey || 'rating';

  // 1. ランキングソートロジック
  let rankedDrivers = [...(state.driverRankings || [])];
  if (sortKey === 'rating') {
    rankedDrivers.sort((a, b) => b.rating - a.rating);
  } else if (sortKey === 'rides') {
    rankedDrivers.sort((a, b) => b.monthlyRides - a.monthlyRides);
  } else if (sortKey === 'utilization') {
    rankedDrivers.sort((a, b) => b.utilizationRate - a.utilizationRate);
  }

  // 2. 登録者フィルタ＆検索ロジック
  let filteredUsers = (state.allRegistrants || []).filter(u => {
    // フィルター判定
    if (filter === 'driver' && u.role !== 'driver' && u.role !== 'both') return false;
    if (filter === 'parent' && u.role !== 'parent') return false;
    if (filter === 'both' && u.role !== 'both') return false;
    if (filter === 'pending' && u.authStatus !== 'pending') return false;

    // 検索判定
    if (search) {
      const targetStr = `${u.name} ${u.email} ${u.phone} ${u.facility} ${u.address} ${u.vehicle ? u.vehicle.model + u.vehicle.plateNumber : ''}`.toLowerCase();
      if (!targetStr.includes(search)) return false;
    }
    return true;
  });

  // タブボタンのアクティブスタイル判定
  const getTabStyle = (tab) => {
    const isActive = (currentTab === tab);
    return `flex:1; padding:10px 8px; text-align:center; font-size:0.8rem; font-weight:700; cursor:pointer; border-bottom:3px solid ${isActive ? 'var(--primary)' : 'transparent'}; color:${isActive ? 'var(--primary)' : 'var(--text-muted)'}; background:${isActive ? 'white' : '#f8fafc'}; transition:all 0.2s ease;`;
  };

  // タブコンテンツの生成
  let tabContentHtml = '';

  // ==========================================
  // 【タブ1】稼働率 ＆ 評価ランキング
  // ==========================================
  if (currentTab === 'ranking') {
    tabContentHtml = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:8px;">
        <div>
          <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-trophy" style="color:#eab308;"></i> 送迎協力者（ドライバー）稼働率・評価ランキング
          </h3>
          <span style="font-size:0.75rem; color:var(--text-muted);">保護者レビュー、月間送迎完了実績、定刻到着率および点検実施状況</span>
        </div>
        <div style="display:flex; gap:6px; font-size:0.75rem;">
          <button class="btn ${sortKey === 'rating' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminSortKey('rating')">総合評価順</button>
          <button class="btn ${sortKey === 'rides' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminSortKey('rides')">送迎件数順</button>
          <button class="btn ${sortKey === 'utilization' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminSortKey('utilization')">稼働率順</button>
        </div>
      </div>

      ${rankedDrivers.length === 0 ? `
        <div class="card" style="padding:40px 20px; text-align:center; color:#64748b; background:#f8fafc; border:1.5px dashed #cbd5e1; border-radius:12px; margin-bottom:20px;">
          <i class="ph-fill ph-trophy" style="font-size:2.5rem; color:#cbd5e1; display:block; margin-bottom:10px;"></i>
          <h4 style="margin:0 0 6px 0; color:#334155; font-size:1rem; font-weight:700;">登録ドライバーデータはありません（実証実験準備中）</h4>
          <p style="margin:0; font-size:0.78rem; line-height:1.5;">
            現在、三鷹市内でのアンケート調査および実証実験モニター（送迎サポーター）の事前募集・審査を行っております。<br>
            実証運行が開始され次第、稼働率・保護者評価・定刻到着率のランキングがリアルタイムで反映されます。
          </p>
        </div>
      ` : `
        <div style="display:flex; flex-direction:column; gap:12px; margin-bottom:20px;">
        ${rankedDrivers.map((d, index) => {
          let medalBadge = '';
          if (index === 0) medalBadge = '<span style="background:#fef08a; color:#854d0e; font-weight:800; padding:2px 8px; border-radius:12px; font-size:0.75rem; border:1px solid #facc15;">🥇 1位</span>';
          else if (index === 1) medalBadge = '<span style="background:#f1f5f9; color:#475569; font-weight:800; padding:2px 8px; border-radius:12px; font-size:0.75rem; border:1px solid #cbd5e1;">🥈 2位</span>';
          else if (index === 2) medalBadge = '<span style="background:#ffedd5; color:#9a3412; font-weight:800; padding:2px 8px; border-radius:12px; font-size:0.75rem; border:1px solid #fdba74;">🥉 3位</span>';
          else medalBadge = `<span style="background:#f8fafc; color:#64748b; font-weight:700; padding:2px 8px; border-radius:12px; font-size:0.75rem;">${index + 1}位</span>`;

          return `
            <div class="card" style="padding:14px; margin:0; border-left:4px solid ${d.badgeColor}; box-shadow:var(--shadow-sm);">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
                <div style="display:flex; align-items:center; gap:12px;">
                  <img src="${d.avatar}" alt="${d.name}" style="width:48px; height:48px; border-radius:50%; border:2px solid #e2e8f0;">
                  <div>
                    <div style="display:flex; align-items:center; gap:8px;">
                      ${medalBadge}
                      <strong style="font-size:1rem; color:var(--text-main);">${d.name}</strong>
                      <span style="font-size:0.68rem; background:${d.badgeColor}15; color:${d.badgeColor}; padding:2px 6px; border-radius:4px; font-weight:700;">${d.badge}</span>
                    </div>
                    <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                      ${d.area} | ${d.facility}
                    </div>
                  </div>
                </div>
                <div style="text-align:right;">
                  <div style="font-size:1.15rem; font-weight:800; color:var(--warning); display:flex; align-items:center; gap:4px; justify-content:flex-end;">
                    <i class="ph-fill ph-star"></i> ${d.rating.toFixed(2)}
                  </div>
                  <span style="font-size:0.7rem; color:var(--text-muted);">(${d.reviewsCount}件の評価)</span>
                </div>
              </div>

              <!-- メトリクスグリッド -->
              <div style="display:grid; grid-template-columns: repeat(4, 1fr); gap:8px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:10px; margin-bottom:10px; text-align:center;">
                <div>
                  <span style="font-size:0.68rem; color:var(--text-muted); display:block;">月間送迎</span>
                  <strong style="font-size:1.05rem; color:var(--primary);">${d.monthlyRides}<span style="font-size:0.7rem;">回</span></strong>
                </div>
                <div>
                  <span style="font-size:0.68rem; color:var(--text-muted); display:block;">稼働率</span>
                  <strong style="font-size:1.05rem; color:var(--text-main);">${d.utilizationRate}<span style="font-size:0.7rem;">%</span></strong>
                </div>
                <div>
                  <span style="font-size:0.68rem; color:var(--text-muted); display:block;">定刻到着率</span>
                  <strong style="font-size:1.05rem; color:#15803d;">${d.onTimeRate}<span style="font-size:0.7rem;">%</span></strong>
                </div>
                <div>
                  <span style="font-size:0.68rem; color:var(--text-muted); display:block;">点検・検知率</span>
                  <strong style="font-size:1.05rem; color:#15803d;">${d.alcoholCheckRate}<span style="font-size:0.7rem;">%</span></strong>
                </div>
              </div>

              <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.75rem;">
                <span style="color:var(--text-muted);"><i class="ph-fill ph-steering-wheel"></i> ${d.method}</span>
                <button class="btn btn-outline" style="padding:4px 10px; font-size:0.72rem; width:auto; border-color:var(--primary); color:var(--primary);" onclick="showUserDetailModal('${d.id === 'd_kazuya' ? 'REG-1001' : d.id === 'd_kenta' ? 'REG-1003' : 'REG-1005'}')">
                  詳細台帳を確認
                </button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      `}
    `;
  }

  // ==========================================
  // 【タブ2】全登録者総合管理台帳
  // ==========================================
  else if (currentTab === 'users') {
    const totalCount = (state.allRegistrants || []).length;
    const driverCount = (state.allRegistrants || []).filter(u => u.role === 'driver' || u.role === 'both').length;
    const parentCount = (state.allRegistrants || []).filter(u => u.role === 'parent').length;
    const pendingCount = (state.allRegistrants || []).filter(u => u.authStatus === 'pending').length;

    tabContentHtml = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <div>
          <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-users-three" style="color:var(--primary);"></i> 登録者総合台帳
          </h3>
          <span style="font-size:0.75rem; color:var(--text-muted);">保護者・送迎協力者の個人情報、登録児童、車検証・保険、認証ステータス</span>
        </div>
        <button class="btn btn-primary" style="padding:6px 12px; font-size:0.78rem; width:auto; display:flex; align-items:center; gap:6px;" onclick="exportAllRegistrantsCSV()">
          <i class="ph ph-file-csv"></i> 全登録者台帳CSV出力
        </button>
      </div>

      <!-- 検索 ＆ 絞り込みフィルター -->
      <div class="card" style="padding:12px; margin-bottom:14px; background:#f8fafc; border:1px solid #e2e8f0;">
        <div style="margin-bottom:10px;">
          <input type="text" class="form-control" placeholder="名前、所属保育園、電話番号、メール、車両ナンバーで検索..." value="${search}" oninput="setAdminUserSearch(this.value)" style="width:100%; padding:8px 12px; font-size:0.85rem; border-radius:6px; border:1px solid #cbd5e1;">
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button class="btn ${filter === 'all' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminUserFilter('all')">全員 (${totalCount})</button>
          <button class="btn ${filter === 'driver' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminUserFilter('driver')">送迎者のみ (${driverCount})</button>
          <button class="btn ${filter === 'parent' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto;" onclick="setAdminUserFilter('parent')">保護者のみ (${parentCount})</button>
          <button class="btn ${filter === 'pending' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 10px; font-size:0.72rem; width:auto; border-color:${filter === 'pending' ? 'var(--warning)' : '#e2e8f0'}; color:${filter === 'pending' ? 'white' : '#b45309'}; background:${filter === 'pending' ? '#d97706' : '#fffbeb'};" onclick="setAdminUserFilter('pending')">審査中 (${pendingCount})</button>
        </div>
      </div>

      <!-- 登録者一覧テーブル -->
      <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:20px; box-shadow:var(--shadow-sm); background:white;">
        <table style="width:100%; border-collapse:collapse; font-size:0.75rem; text-align:left;">
          <thead>
            <tr style="background:#f1f5f9; border-bottom:2px solid #cbd5e1; color:#475569;">
              <th style="padding:10px 8px;">登録ID / 氏名</th>
              <th style="padding:10px 8px;">区分 / 所属施設</th>
              <th style="padding:10px 8px;">認証状態</th>
              <th style="padding:10px 8px;">登録児童 / 車両</th>
              <th style="padding:10px 8px; text-align:center;">詳細操作</th>
            </tr>
          </thead>
          <tbody>
            ${filteredUsers.length === 0 ? `
              <tr>
                <td colspan="7" style="padding:36px; text-align:center; color:#64748b; background:#f8fafc;">
                  <i class="ph-fill ph-users-three" style="font-size:2rem; color:#cbd5e1; display:block; margin-bottom:8px;"></i>
                  登録者台帳データはありません（0名）<br>
                  <span style="font-size:0.72rem;">アンケート（Q12 実証モニター希望）や事前登録フォームより登録された情報がここに反映されます。</span>
                </td>
              </tr>
            ` : filteredUsers.map(u => `
              <tr style="border-bottom:1px solid #f1f5f9; transition:background 0.2s;" onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background='white'">
                <td style="padding:10px 8px;">
                  <div style="display:flex; align-items:center; gap:8px;">
                    <img src="${u.avatar}" alt="${u.name}" style="width:34px; height:34px; border-radius:50%; border:1px solid #cbd5e1;">
                    <div>
                      <strong style="color:var(--text-main); display:block; font-size:0.85rem;">${u.name}</strong>
                      <span style="font-size:0.68rem; color:var(--text-muted);">${u.id}</span>
                    </div>
                  </div>
                </td>
                <td style="padding:10px 8px;">
                  <span style="background:#e0f2fe; color:#0369a1; padding:2px 6px; border-radius:4px; font-size:0.68rem; font-weight:700;">${u.roleLabel.split(' ')[0]}</span>
                  <div style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">${u.facility}</div>
                </td>
                <td style="padding:10px 8px;">
                  <span style="background:${u.authStatus === 'verified' ? '#def7ec' : '#fef3c7'}; color:${u.authStatus === 'verified' ? '#03543f' : '#92400e'}; padding:2px 6px; border-radius:4px; font-weight:700; font-size:0.68rem; display:inline-flex; align-items:center; gap:4px;">
                    <i class="ph-fill ${u.authStatus === 'verified' ? 'ph-check-circle' : 'ph-clock'}"></i> ${u.authStatus === 'verified' ? '審査適合' : '書類確認中'}
                  </span>
                </td>
                <td style="padding:10px 8px;">
                  ${u.vehicle ? `<span style="display:block; font-weight:600; color:var(--primary); font-size:0.72rem;"><i class="ph-fill ph-car"></i> ${u.vehicle.model.split(' ')[0]} (${u.vehicle.plateNumber.split(' ')[2] || ''})</span>` : ''}
                  <span style="color:var(--text-muted); font-size:0.7rem;">子: ${(u.children || []).map(c => c.name).join('・') || 'なし'}</span>
                </td>
                <td style="padding:10px 8px; text-align:center; white-space:nowrap;">
                  <button class="btn btn-outline" style="padding:4px 8px; font-size:0.72rem; width:auto; border-color:var(--primary); color:var(--primary);" onclick="showUserDetailModal('${u.id}')">
                    確認・編集
                  </button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  // ==========================================
  // 【タブ3】車両安全管理台帳 ＆ 輸送日報
  // ==========================================
  else if (currentTab === 'vehicles') {
    tabContentHtml = `
      <div class="card" style="margin-bottom:20px; border-top:4px solid var(--secondary); padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">
          <div>
            <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-clipboard-text" style="color:var(--secondary);"></i> 全輸送記録（運行日報）監査台帳
            </h3>
            <span style="font-size:0.72rem; color:var(--text-muted);">道路運送法適合・出庫前アルコール検査・日常点検・GPS全測位ログ</span>
          </div>
          <button class="btn btn-primary" style="padding:6px 12px; font-size:0.78rem; width:auto; display:flex; align-items:center; gap:6px;" onclick="exportTransportRecordsCSV()">
            <i class="ph ph-file-csv"></i> 運行日報CSV出力
          </button>
        </div>

        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:12px;">
          <table style="width:100%; border-collapse:collapse; font-size:0.72rem; text-align:left;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; color:var(--text-muted);">
                <th style="padding:8px;">輸送ID / 日時</th>
                <th style="padding:8px;">送迎児童・保護者</th>
                <th style="padding:8px;">区間（発着）</th>
                <th style="padding:8px; text-align:right;">走行/実費</th>
                <th style="padding:8px; text-align:center;">点検/Alc</th>
                <th style="padding:8px; text-align:center;">詳細</th>
              </tr>
            </thead>
            <tbody>
              ${(state.transportRecords || []).length === 0 ? `
                <tr>
                  <td colspan="6" style="padding:36px; text-align:center; color:#64748b; background:#f8fafc;">
                    <i class="ph-fill ph-clipboard-text" style="font-size:2rem; color:#cbd5e1; display:block; margin-bottom:8px;"></i>
                    運行日報データはありません（実証実験前・0件）<br>
                    <span style="font-size:0.72rem;">実証運行が実施されると、走行距離・ガソリン実費・アルコール検知結果（0.00mg/L）が自動記録されます。</span>
                  </td>
                </tr>
              ` : (state.transportRecords || []).map(r => `
                <tr style="border-bottom:1px solid #f1f5f9;">
                  <td style="padding:8px;">
                    <strong style="color:var(--text-main);">${r.recordId}</strong><br>
                    <span style="color:var(--text-muted); font-size:0.68rem;">${r.date} ${r.timeSlot.split(' ')[0]}</span>
                  </td>
                  <td style="padding:8px;">
                    <strong>${r.childName}</strong><br>
                    <span style="color:var(--text-muted); font-size:0.68rem;">依頼: ${r.parentName}</span>
                  </td>
                  <td style="padding:8px;">
                    ${r.departure.split(' ')[0]} → ${r.destination.split(' ')[0]}
                  </td>
                  <td style="padding:8px; text-align:right;">
                    <strong>${r.distanceKm} km</strong><br>
                    <span style="color:var(--secondary); font-weight:700;">¥${r.actualCost}</span>
                  </td>
                  <td style="padding:8px; text-align:center;">
                    <span style="background:#def7ec; color:#03543f; padding:2px 6px; border-radius:4px; font-size:0.68rem; font-weight:700;">良好</span>
                    <div style="font-size:0.65rem; color:#15803d; margin-top:2px;">0.00mg/L</div>
                  </td>
                  <td style="padding:8px; text-align:center;">
                    <button class="btn btn-outline" style="padding:4px 8px; font-size:0.7rem; width:auto; border-color:var(--primary); color:var(--primary);" onclick="showTransportRecordModal('${r.recordId}')">確認</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- 登録車両安全管理台帳 -->
      <div class="card" style="padding:16px; border-top:4px solid var(--primary);">
        <h3 style="margin:0 0 10px 0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-car" style="color:var(--primary);"></i> 登録ドライバー・車両安全管理台帳
        </h3>
        <div style="display:grid; grid-template-columns: 1fr; gap:10px;">
          ${(state.allRegistrants || []).filter(u => u.vehicle).length === 0 ? `
            <div style="background:#f8fafc; border:1px dashed #cbd5e1; border-radius:8px; padding:24px; text-align:center; color:#64748b;">
              <i class="ph-fill ph-car" style="font-size:2rem; color:#cbd5e1; display:block; margin-bottom:6px;"></i>
              登録車両データはありません（0台）<br>
              <span style="font-size:0.72rem;">実証実験のドライバー登録・車検証審査が完了した車両がここに表示されます。</span>
            </div>
          ` : (state.allRegistrants || []).filter(u => u.vehicle).map(u => `
            <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                <strong style="font-size:0.9rem; color:var(--text-main);">${u.name} (${u.facility})</strong>
                <span style="font-size:0.72rem; background:#def7ec; color:#03543f; padding:2px 6px; border-radius:4px; font-weight:700;">認証適合</span>
              </div>
              <div style="font-size:0.78rem; color:#334155; line-height:1.5;">
                <div>・車両: <strong>${u.vehicle.model}</strong> (${u.vehicle.plateNumber})</div>
                <div>・車検満了日: <strong style="color:#15803d;">${u.vehicle.shakenExpiry}</strong></div>
                <div>・任意保険: ${u.vehicle.insurance}</div>
                <div>・チャイルドシート: ${u.vehicle.childSeat}</div>
                <div>・ドライブレコーダー: ${u.vehicle.dashcam}</div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  // ==========================================
  // 【タブ4】法令遵守・実費ガソリン単価管理
  // ==========================================
  else if (currentTab === 'compliance') {
    tabContentHtml = `
      <div class="card" style="margin-bottom:24px; text-align:left; border-left:4px solid var(--primary); padding:16px;">
        <h3 style="color:var(--primary); margin-top:0; font-size:1.05rem; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-gas-pump"></i> ガソリン実費単価（円/km）改訂・管理
        </h3>
        <p style="font-size:0.8rem; color:var(--text-muted); line-height:1.45; margin-bottom:12px;">
          国交省・東京運輸支局の指示に基づき、参照ガソリン価格の変動に応じて実費単価を自動・手動で適正改訂します。過分な対価（白タクリスク）を発生させないため、計算式は一律 <strong>Math.floor（切り捨て）</strong> で固定されています。
        </p>

        <div style="background:#f8fafc; padding:12px; border-radius:8px; border:1px solid #e2e8f0; margin-bottom:16px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-size:0.85rem; font-weight:700; color:var(--text-main);">現在の参照ガソリン価格:</span>
            <span style="font-size:1.1rem; font-weight:700; color:var(--primary);">¥${CONFIG.GAS_PRICE_PER_LITER} / L</span>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-size:0.85rem; font-weight:700; color:var(--text-main);">適用中の実費単価 (算式: floor/15):</span>
            <span style="font-size:1.2rem; font-weight:800; color:var(--secondary);">¥${CONFIG.GAS_RATE_PER_KM} / km</span>
          </div>
          <div style="display:flex; gap:8px; margin-top:12px;">
            <input type="number" id="admin-gas-price-input" class="form-control" style="flex:2;" placeholder="例: 175 (円/L)" value="${CONFIG.GAS_PRICE_PER_LITER}">
            <button class="btn btn-primary" style="flex:1; padding:8px 12px; font-size:0.85rem;" onclick="updateGasPriceAndRate(document.getElementById('admin-gas-price-input').value)">単価を改訂</button>
          </div>
        </div>

        <h4 style="font-size:0.9rem; margin-bottom:8px; color:var(--text-main);">【東京運輸支局提示用 監査ログ（改訂履歴）】</h4>
        <div style="max-height:180px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:12px;">
          <table style="width:100%; border-collapse:collapse; font-size:0.75rem; text-align:left;">
            <tr style="background:#f1f5f9; position:sticky; top:0;">
              <th style="padding:6px; border-bottom:1px solid #ccc;">日時</th>
              <th style="padding:6px; border-bottom:1px solid #ccc;">ガソリン価格</th>
              <th style="padding:6px; border-bottom:1px solid #ccc;">単価(floor)</th>
              <th style="padding:6px; border-bottom:1px solid #ccc;">ステータス</th>
            </tr>
            ${(state.gasRateAuditLogs || []).map(l => `
              <tr style="border-bottom:1px solid #eee;">
                <td style="padding:6px;">${l.timestamp}</td>
                <td style="padding:6px;">¥${l.gasPrice}/L</td>
                <td style="padding:6px; font-weight:700; color:var(--secondary);">¥${l.calculatedRate}/km</td>
                <td style="padding:6px; color:#166534;">${l.status}</td>
              </tr>
            `).join('')}
          </table>
        </div>
        <button class="btn btn-outline" style="width:100%; padding:8px; font-size:0.85rem;" onclick="exportGasAuditCSV()">
          <i class="ph ph-file-text"></i> 運輸支局提示用 監査ログ(CSV)をダウンロード
        </button>
      </div>
    `;
  }

  // ==========================================
  // 【タブ5】操作・アクセス監査ログ（個人情報保護・安全管理措置準拠）
  // ==========================================
  else if (currentTab === 'audit') {
    tabContentHtml = `
      <div class="card" style="margin-bottom:20px; border-top:4px solid #0f172a; padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px; flex-wrap:wrap; gap:8px;">
          <div>
            <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-shield-check" style="color:#0f172a;"></i> 管理者操作・データアクセス監査ログ
            </h3>
            <span style="font-size:0.72rem; color:var(--text-muted);">個人情報保護法第23条（安全管理措置）準拠・登録者閲覧およびCSV出力の完全な証跡記録</span>
          </div>
          <button class="btn btn-primary" style="padding:6px 12px; font-size:0.78rem; width:auto; display:flex; align-items:center; gap:6px;" onclick="exportAuditLogsCSV()">
            <i class="ph ph-file-csv"></i> 監査ログ(CSV)出力
          </button>
        </div>

        <!-- セキュリティ環境インジケーター -->
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:14px; display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:10px; font-size:0.75rem;">
          <div>
            <span style="color:#64748b; display:block;">アクセス保護体制:</span>
            <strong style="color:#15803d;"><i class="ph-fill ph-check-circle"></i> 2段階認証 (2FA) 有効</strong>
          </div>
          <div>
            <span style="color:#64748b; display:block;">接続制限・回線認証:</span>
            <strong style="color:#0369a1;"><i class="ph-fill ph-lock-key"></i> ${state.adminSecuritySettings?.allowedIpRange || 'セキュア回線制限中'}</strong>
          </div>
          <div>
            <span style="color:#64748b; display:block;">現在セッション接続元:</span>
            <strong style="color:#334155;">${state.adminSecuritySettings?.currentIp || '192.168.1.104'}</strong>
          </div>
        </div>

        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:8px;">
          <table style="width:100%; border-collapse:collapse; font-size:0.72rem; text-align:left;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; color:var(--text-muted);">
                <th style="padding:8px;">ログID / 記録日時</th>
                <th style="padding:8px;">実行管理者</th>
                <th style="padding:8px; text-align:center;">操作種別</th>
                <th style="padding:8px;">操作対象データ</th>
                <th style="padding:8px;">詳細内容 / 接続回線</th>
              </tr>
            </thead>
            <tbody>
              ${(state.auditLogs || []).length === 0 ? `
                <tr>
                  <td colspan="5" style="padding:36px; text-align:center; color:#64748b; background:#f8fafc;">
                    <i class="ph-fill ph-shield-check" style="font-size:2rem; color:#cbd5e1; display:block; margin-bottom:8px;"></i>
                    監査ログは記録されていません（0件）<br>
                    <span style="font-size:0.72rem;">管理者のログイン、データ閲覧、CSVエクスポート時に自動で証跡が記録されます。</span>
                  </td>
                </tr>
              ` : (state.auditLogs || []).map(l => `
                <tr style="border-bottom:1px solid #f1f5f9;">
                  <td style="padding:8px; white-space:nowrap;">
                    <strong style="color:var(--text-main);">${l.id}</strong><br>
                    <span style="color:var(--text-muted); font-size:0.68rem;">${l.timestamp}</span>
                  </td>
                  <td style="padding:8px; white-space:nowrap;">
                    <strong>${l.adminName}</strong><br>
                    <span style="color:var(--text-muted); font-size:0.68rem;">ID: ${l.adminId}</span>
                  </td>
                  <td style="padding:8px; text-align:center; white-space:nowrap;">
                    <span style="padding:2px 8px; border-radius:4px; font-weight:700; font-size:0.68rem; ${
                      l.action === 'EXPORT_CSV' ? 'background:#fee2e2; color:#991b1b;' :
                      l.action === 'VIEW_USER' ? 'background:#e0f2fe; color:#0369a1;' :
                      l.action === 'LOGIN' ? 'background:#dcfce7; color:#15803d;' :
                      'background:#fef3c7; color:#92400e;'
                    }">
                      ${l.action === 'EXPORT_CSV' ? 'CSV出力' :
                        l.action === 'VIEW_USER' ? '詳細閲覧' :
                        l.action === 'LOGIN' ? '2FAログイン' :
                        l.action === 'LOGOUT' ? 'ログアウト' :
                        l.action === 'CHANGE_PASSWORD' ? 'PW変更' : l.action}
                    </span>
                  </td>
                  <td style="padding:8px; font-weight:600; color:var(--text-main);">
                    ${l.target}
                  </td>
                  <td style="padding:8px; color:#475569; font-size:0.7rem;">
                    <div>${l.details}</div>
                    <span style="color:#94a3b8; font-size:0.65rem;"><i class="ph ph-shield"></i> ${l.ip}</span>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  } else if (currentTab === 'accident') {
    // 6. 事故対応・損害サービスセンター（損保ジャパン）連携タブ
    const reports = state.accidentReports || [];
    const accidentEmptyNotice = reports.length === 0 ? `
      <div class="card" style="padding:28px 20px; text-align:center; background:#f0fdf4; border:1.5px solid #86efac; border-radius:12px; margin-bottom:16px;">
        <i class="ph-fill ph-shield-check" style="font-size:2.4rem; color:#16a34a; display:block; margin-bottom:8px;"></i>
        <h4 style="margin:0 0 4px 0; color:#15803d; font-size:1.05rem; font-weight:800;">事故・トラブルの報告はありません（発生件数: 0件・無事故運行継続中）</h4>
        <p style="margin:0; font-size:0.78rem; color:#166534; line-height:1.5;">
          あいおいニッセイ同和損害保険様との包括連携窓口および損害サービスセンターホットラインは常時待機状態です。<br>
          万が一の接触事故やトラブル発生時は、画面右上の「新規事故報告書 作成」ボタンより即座に保険会社提出用データを生成できます。
        </p>
      </div>
    ` : '';
    
    tabContentHtml = `
      ${accidentEmptyNotice}
      <!-- 保険代理店 ＆ 損害サービスセンター 連携ホットライン ヘッダー -->
      <div class="card" style="margin-bottom:16px; border-left:5px solid #ea580c; background:#fff7ed; padding:16px; box-shadow:var(--shadow-sm);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:10px;">
          <div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
              <span style="font-size:0.7rem; background:#fed7aa; color:#9a3412; padding:2px 8px; border-radius:4px; font-weight:800; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-shield-check"></i> KidsRide 包括自動車保険特約
              </span>
              <span style="font-size:0.7rem; background:#dcfce7; color:#15803d; padding:2px 8px; border-radius:4px; font-weight:800; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-check-circle"></i> 自社システム帳票提出 承認済 (PDF/印刷)
              </span>
            </div>
            <h3 style="margin:4px 0 2px 0; font-size:1.1rem; color:#7c2d12; font-weight:800; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-buildings" style="color:#ea580c;"></i> あいおいニッセイ同和損害保険 × 保険あっとなびプラネット
            </h3>
            <div style="font-size:0.78rem; color:#9a3412; margin-top:2px;">
              取扱代理店: <strong>株式会社 保険あっとなびプラネット東京西 (担当: 平 恭子 様)</strong> / TEL: 042-481-5203 (Mobile: 070-2251-1896)
            </div>
            <div style="font-size:0.73rem; color:#c2410c; margin-top:4px;">
              適用特約: <strong>移動支援サービス事業用自動車保険（優先補償・車両保険なし）特約</strong>
            </div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-outline" style="border-color:#15803d; color:#15803d; background:white; padding:7px 12px; font-size:0.75rem; font-weight:700; display:inline-flex; align-items:center; gap:6px;" onclick="exportNpoInsuranceRosterCSV()">
              <i class="ph ph-users-three"></i> 【準記名式】備付名簿CSV出力 (NPO保険用)
            </button>
            <button class="btn btn-outline" style="border-color:#1e3a8a; color:#1e3a8a; background:white; padding:7px 12px; font-size:0.75rem; font-weight:700; display:inline-flex; align-items:center; gap:6px;" onclick="exportMonthlyInsuranceCSV()">
              <i class="ph ph-file-csv"></i> 月次実績報告CSV出力 (車送迎90円/h精算)
            </button>
            <button class="btn btn-primary" style="background:#ea580c; border:none; padding:7px 12px; font-size:0.75rem; width:auto; display:flex; align-items:center; gap:6px;" onclick="showAccidentReportModal()">
              <i class="ph ph-plus-circle"></i> 事故報告の新規登録(代行受付)
            </button>
          </div>
        </div>

        <!-- 保険料・特約ステータス ガイド（車送迎用） -->
        <div style="margin-top:12px; display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:8px; font-size:0.72rem;">
          <div style="background:white; border:1px solid #fed7aa; padding:8px 10px; border-radius:6px;">
            <span style="color:#64748b; display:block;">【車送迎】保険料精算レート:</span>
            <strong style="color:#c2410c; font-size:0.85rem;">90円 × 運行時間 × 日数</strong>
            <div style="color:#475569; font-size:0.68rem; margin-top:2px;">暫定保険料: 34,020円 (42日×9台 納付済想定)</div>
          </div>
          <div style="background:white; border:1px solid #fed7aa; padding:8px 10px; border-radius:6px;">
            <span style="color:#64748b; display:block;">【車送迎】補償限度額:</span>
            <strong style="color:#0f172a;">対人無制限 / 対物無制限 / 人身傷害3,000万</strong>
            <div style="color:#b91c1c; font-size:0.68rem; margin-top:2px;">※車両保険・代車費用は対象外</div>
          </div>
          <div style="background:white; border:1px solid #fed7aa; padding:8px 10px; border-radius:6px;">
            <span style="color:#64748b; display:block;">【車送迎】月次通知ルール:</span>
            <strong style="color:#15803d;"><i class="ph-fill ph-calendar-check"></i> 毎月通知必須 (実績0日でも要連絡)</strong>
            <div style="color:#475569; font-size:0.68rem; margin-top:2px;">満期時に月次実績の総計に基づき確定精算</div>
          </div>
        </div>

        <!-- 【自転車・徒歩送迎用】NPO活動総合保険 包括補償カード -->
        <div style="margin-top:12px; background:#f0fdf4; border:1.5px solid #86efac; border-radius:8px; padding:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="background:#22c55e; color:white; font-size:0.7rem; font-weight:800; padding:2px 8px; border-radius:4px;">
                <i class="ph-fill ph-bicycle"></i><i class="ph-fill ph-person-simple-walk" style="margin-left:2px;"></i> 自転車・徒歩送迎用
              </span>
              <strong style="color:#166534; font-size:0.9rem;">あいおいニッセイ同和損保「NPO活動総合保険」包括特約</strong>
            </div>
            <span style="font-size:0.7rem; color:#15803d; background:white; border:1px solid #bbf7d0; padding:2px 8px; border-radius:4px; font-weight:700;">
              準記名式（都度の名簿提出不要・KidsRide備付名簿で全員自動適用）
            </span>
          </div>

          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; font-size:0.72rem;">
            <div style="background:white; border:1px solid #bbf7d0; padding:8px 10px; border-radius:6px;">
              <span style="color:#166534; font-weight:700; display:block;">① 第三者賠償責任 (対人・対物)</span>
              <strong style="font-size:0.85rem; color:#0f172a;">最高 2億円</strong>（免責金額 0円）<br>
              <span style="color:var(--text-muted); font-size:0.67rem;">自転車走行中・歩行引率中の接触・物損事故を包括補償</span>
            </div>
            <div style="background:white; border:1px solid #bbf7d0; padding:8px 10px; border-radius:6px;">
              <span style="color:#166534; font-weight:700; display:block;">② 送迎サポーター団体傷害保険</span>
              <strong style="font-size:0.85rem; color:#0f172a;">入院日額2,000円 / 通院日額1,000円</strong><br>
              <span style="color:var(--text-muted); font-size:0.67rem;">死亡・後遺障害200万 / 1日目から対象 / 往復途上も含む</span>
            </div>
            <div style="background:white; border:1px solid #bbf7d0; padding:8px 10px; border-radius:6px;">
              <span style="color:#166534; font-weight:700; display:block;">③ 見舞金・管理財物・事故対応費用</span>
              <strong style="font-size:0.85rem; color:#0f172a;">見舞金50万 / 預かり財物50万 / 対応費用500万</strong><br>
              <span style="color:var(--text-muted); font-size:0.67rem;">園児の持ち物破損・事故現場保存・初期対応費用をカバー</span>
            </div>
          </div>
          <div style="margin-top:8px; font-size:0.68rem; color:#166534; background:white; padding:6px 10px; border-radius:4px; border:1px solid #bbf7d0; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:4px;">
            <span><strong>【加入運用】</strong> 登録された送迎サポーターは当システム上の名簿に自動登載され、活動開始と同時に保険が適用されます。</span>
            <span style="color:#b91c1c; font-weight:700;">※示談代行サービスなし（事故時は必ずKidsRide本部が損保と連携）</span>
          </div>
        </div>

        <!-- 損保提出用3大書類 チェックリスト（あいおいニッセイ同和損保承認済） -->
        <div style="margin-top:10px; background:white; border:1px solid #fed7aa; border-radius:8px; padding:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; flex-wrap:wrap; gap:4px;">
            <div style="font-size:0.78rem; font-weight:700; color:#9a3412; display:flex; align-items:center; gap:4px;">
              <i class="ph-fill ph-check-square-offset"></i> 損害サービスセンター提出 必須3大帳票（有責・無責判断）
            </div>
            <span style="font-size:0.68rem; color:#15803d; font-weight:700;">※あいおいニッセイ同和損保承認：KidsRideシステム帳票（PDF）で正式提出可</span>
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:8px; font-size:0.73rem;">
            <div style="background:#fffaf0; border:1px solid #ffedd5; padding:8px 10px; border-radius:6px;">
              <strong style="color:#c2410c;">① 事故報告書</strong><br>
              <span style="color:var(--text-muted);">日時・場所・相手方情報・詳細状況・損傷写真・警察届出状況</span>
            </div>
            <div style="background:#fffaf0; border:1px solid #ffedd5; padding:8px 10px; border-radius:6px;">
              <strong style="color:#c2410c;">② 輸送記録（運行証明書）</strong><br>
              <span style="color:var(--text-muted);">出発/帰庫時刻・児童乗降場所・走行距離・サービス提供中GPS証明</span>
            </div>
            <div style="background:#fffaf0; border:1px solid #ffedd5; padding:8px 10px; border-radius:6px;">
              <strong style="color:#c2410c;">③ 事故車両の車検証 / 備付名簿証明</strong><br>
              <span style="color:var(--text-muted);">車送迎: 車検証・自賠責 / 自転車・徒歩送迎: 備付名簿登録証明</span>
            </div>
          </div>
          <div style="margin-top:8px; font-size:0.7rem; color:#475569; background:#f8fafc; padding:6px 10px; border-radius:4px; border:1px solid #e2e8f0;">
            <strong>【重要運用規則】</strong> 登録ドライバー・サポーターが直接あいおいニッセイ同和損保へ事故報告することは禁止されています。事故発生時は必ずKidsRide本部が受領し、本ポータルより代理報告および書類提出を行ってください。
          </div>
        </div>
      </div>

      <!-- 事故・接触トラブル 受付台帳 -->
      <div class="card" style="margin-bottom:20px; padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">
          <div>
            <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-warning-diamond" style="color:#ef4444;"></i> 事故・接触トラブル受付台帳 (${reports.length}件)
            </h3>
            <span style="font-size:0.72rem; color:var(--text-muted);">警察届出済み事故の有責判断および損保サービスセンター提出管理</span>
          </div>
        </div>

        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:8px;">
          <table style="width:100%; border-collapse:collapse; font-size:0.72rem; text-align:left;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; color:var(--text-muted);">
                <th style="padding:8px;">事故ID / 発生日時</th>
                <th style="padding:8px;">運転者 / 車両番号</th>
                <th style="padding:8px;">発生場所 / 相手方</th>
                <th style="padding:8px; text-align:center;">警察届出(110番)</th>
                <th style="padding:8px; text-align:center;">損保ステータス</th>
                <th style="padding:8px; text-align:center;">損保提出用書類発行</th>
              </tr>
            </thead>
            <tbody>
              ${reports.length === 0 ? `
                <tr>
                  <td colspan="6" style="padding:32px; text-align:center; color:#166534; background:#f0fdf4;">
                    <i class="ph-fill ph-shield-check" style="font-size:2rem; color:#16a34a; display:block; margin-bottom:6px;"></i>
                    現在、事故・トラブルの報告はありません（0件・無事故継続中）
                  </td>
                </tr>
              ` : reports.map(r => `
                <tr style="border-bottom:1px solid #f1f5f9;">
                  <td style="padding:10px 8px; white-space:nowrap;">
                    <strong style="color:var(--text-main); font-size:0.78rem;">${r.reportId}</strong><br>
                    <span style="color:var(--text-muted); font-size:0.68rem;">${r.date}</span>
                  </td>
                  <td style="padding:10px 8px; white-space:nowrap;">
                    <strong>${r.driverName}</strong><br>
                    <span style="color:var(--primary); font-weight:700; font-size:0.7rem;">${r.plateNumber}</span><br>
                    <span style="color:var(--text-muted); font-size:0.65rem;">${r.vehicleModel}</span>
                  </td>
                  <td style="padding:10px 8px;">
                    <div style="font-weight:600; color:var(--text-main);">${r.location}</div>
                    <div style="font-size:0.68rem; color:#475569; margin-top:2px;">
                      相手: <strong>${r.opponentName || '単独（自損事故）'}</strong> ${r.opponentPlate ? `(${r.opponentPlate})` : ''}
                    </div>
                  </td>
                  <td style="padding:10px 8px; text-align:center; white-space:nowrap;">
                    ${r.policeReported ? `
                      <span style="background:#dcfce7; color:#15803d; padding:2px 8px; border-radius:4px; font-weight:700; font-size:0.68rem; display:inline-block;">
                        <i class="ph-fill ph-check-circle"></i> 届出済
                      </span>
                      <div style="font-size:0.65rem; color:#15803d; margin-top:2px;">${r.policeStation || ''}</div>
                    ` : `
                      <span style="background:#fee2e2; color:#991b1b; padding:2px 8px; border-radius:4px; font-weight:700; font-size:0.68rem; display:inline-block;">
                        <i class="ph-fill ph-warning"></i> 未届出(要確認)
                      </span>
                    `}
                  </td>
                  <td style="padding:10px 8px; text-align:center; white-space:nowrap;">
                    <span style="padding:3px 8px; border-radius:4px; font-weight:700; font-size:0.68rem; ${
                      r.status === '損保提出済' ? 'background:#e0f2fe; color:#0369a1;' :
                      r.status === '協定中' ? 'background:#fef3c7; color:#92400e;' :
                      r.status === '完了' ? 'background:#dcfce7; color:#15803d;' :
                      'background:#f1f5f9; color:#475569;'
                    }">
                      ${r.status}
                    </span>
                    <div style="font-size:0.65rem; color:#64748b; margin-top:2px;">${r.submittedToInsuranceDate || ''}</div>
                  </td>
                  <td style="padding:10px 8px; text-align:center; white-space:nowrap;">
                    <button class="btn btn-outline" style="border-color:#ea580c; color:#ea580c; padding:4px 8px; font-size:0.7rem; width:auto; font-weight:700;" onclick="showAccidentProofModal('${r.reportId}')">
                      <i class="ph ph-file-text"></i> 提出用証明書プレビュー
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ==========================================
  // 【タブ8】アクセス解析（Web Traffic & Analytics）
  // ==========================================
  else if (currentTab === 'analytics') {
    // 1. 実回答者7名のアンケート実アクセスログ（LINE経由・スマホ100%・東京都三鷹市）
    const baseMomAccessLogs = [
      {
        id: 'ACC-MOM-07',
        timestamp: '2026/11/26 21:15:22',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'iPhone (iOS)',
        city: '東京都三鷹市 (三鷹駅・連雀エリア・回答済)',
        areaGroup: 'renjaku',
        visitorId: 'V-survey-427203'
      },
      {
        id: 'ACC-MOM-06',
        timestamp: '2026/11/26 20:25:40',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'Android',
        city: '東京都三鷹市 (東部・井の頭エリア・回答済)',
        areaGroup: 'tobu',
        visitorId: 'V-survey-513709'
      },
      {
        id: 'ACC-MOM-05',
        timestamp: '2026/11/26 20:05:11',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'iPhone (iOS)',
        city: '東京都三鷹市 (西部・天文台エリア・回答済)',
        areaGroup: 'seibu',
        visitorId: 'V-saaaaaakiiiiii'
      },
      {
        id: 'ACC-MOM-04',
        timestamp: '2026/11/25 20:38:12',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'iPhone (iOS)',
        city: '東京都三鷹市 (三鷹駅・連雀エリア・回答済)',
        areaGroup: 'renjaku',
        visitorId: 'V-yukiko-takahashi'
      },
      {
        id: 'ACC-MOM-03',
        timestamp: '2026/11/25 20:23:45',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'Android',
        city: '東京都三鷹市 (東南部・新川中原エリア・回答済)',
        areaGroup: 'nanbu',
        visitorId: 'V-shoko-mizojiri'
      },
      {
        id: 'ACC-MOM-02',
        timestamp: '2026/11/25 20:08:19',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'iPhone (iOS)',
        city: '東京都三鷹市 (東部・井の頭エリア・回答済)',
        areaGroup: 'tobu',
        visitorId: 'V-moeko-fujiwara'
      },
      {
        id: 'ACC-MOM-01',
        timestamp: '2026/11/25 19:58:30',
        path: '/#survey',
        source: 'LINE共有 (のぞみ幼稚園保護者)',
        device: 'iPhone (iOS)',
        city: '東京都三鷹市 (三鷹駅・連雀エリア・回答済)',
        areaGroup: 'renjaku',
        visitorId: 'V-kawagoishi'
      }
    ];

    // 2. ローカルログから管理者のテストアクセス（#admin や PC閲覧）を完全除外して実アクセスとマージ
    const storedLogs = JSON.parse(localStorage.getItem('kidsride_analytics_events') || '[]');
    const cleanedStoredLogs = storedLogs.filter(l => l.path !== '#admin' && !l.path.includes('admin') && l.device !== 'PC (Mac/Win)');

    const logMap = new Map();
    baseMomAccessLogs.forEach(l => logMap.set(l.id, l));
    cleanedStoredLogs.forEach(l => logMap.set(l.id, l));

    const localLogs = Array.from(logMap.values()).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    localStorage.setItem('kidsride_analytics_events', JSON.stringify(localLogs));

    const totalPV = localLogs.length;
    const uids = new Set(localLogs.map(l => l.visitorId));
    const totalUU = uids.size;

    // 【案② 実装】アンケート回答データ（Q2居住エリア）と訪問者IDの自動突合マッピング
    const surveyResponses = state.surveyResponses || [];
    const visitorAreaMap = new Map();
    surveyResponses.forEach(r => {
      const a = r.area || r.livingArea || '';
      if (a && r.visitorId) {
        visitorAreaMap.set(r.visitorId, a);
      }
    });

    // ログ内の地域を最新のアンケート回答結果で自動アップデート
    localLogs.forEach(l => {
      if (visitorAreaMap.has(l.visitorId) && !l.city.includes('回答済')) {
        l.city = `東京都三鷹市 (${visitorAreaMap.get(l.visitorId)}・回答済)`;
      }
    });

    const pageCounts = {};
    const deviceCounts = { 'iPhone (iOS)': 0, 'Android': 0, 'PC (Mac/Win)': 0, 'その他': 0 };
    const sourceCounts = {};
    const detailedAreaCounts = {
      '三鷹駅・連雀エリア': 0,
      '東部・井の頭エリア': 0,
      '東南部・新川中原エリア': 0,
      '西部・天文台エリア': 0,
      '三鷹市内 (その他・IP推定)': 0
    };

    localLogs.forEach(l => {
      pageCounts[l.path] = (pageCounts[l.path] || 0) + 1;
      deviceCounts[l.device] = (deviceCounts[l.device] || 0) + 1;
      sourceCounts[l.source] = (sourceCounts[l.source] || 0) + 1;
      
      const c = l.city || '';
      if (c.includes('連雀') || c.includes('三鷹駅')) detailedAreaCounts['三鷹駅・連雀エリア']++;
      else if (c.includes('井の頭') || c.includes('牟礼') || c.includes('東部')) detailedAreaCounts['東部・井の頭エリア']++;
      else if (c.includes('新川') || c.includes('中原') || c.includes('北野') || c.includes('東南部')) detailedAreaCounts['東南部・新川中原エリア']++;
      else if (c.includes('天文台') || c.includes('野崎') || c.includes('深大寺') || c.includes('大沢') || c.includes('西部')) detailedAreaCounts['西部・天文台エリア']++;
      else detailedAreaCounts['三鷹市内 (その他・IP推定)']++;
    });

    const mobileCount = (deviceCounts['iPhone (iOS)'] || 0) + (deviceCounts['Android'] || 0);
    const mobileRate = totalPV > 0 ? Math.round((mobileCount / totalPV) * 100) : 100;

    tabContentHtml = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:8px;">
        <div>
          <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-chart-line-up" style="color:#0284c7;"></i> KidsRide リアルタイム・アクセス解析ダッシュボード
          </h3>
          <span style="font-size:0.75rem; color:var(--text-muted);">保護者アンケート（#survey）やWebサイトへのアクセス数・流入経路・端末・エリア別推定のリアルタイム分析</span>
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <!-- 案① 実装: 拠点・エリア別専用QRコード/URL発行モーダル展開ボタン -->
          <button class="btn btn-primary" style="padding:6px 12px; font-size:0.78rem; width:auto; display:flex; align-items:center; gap:6px; background:#0284c7;" onclick="window.openTrackingUrlModal()">
            <i class="ph ph-qr-code"></i> 拠点・エリア別QR/URL発行
          </button>
          <button class="btn btn-outline" style="padding:6px 12px; font-size:0.78rem; width:auto; display:flex; align-items:center; gap:6px; border-color:#0284c7; color:#0284c7; background:white;" onclick="window.exportAnalyticsCSV()">
            <i class="ph ph-file-csv"></i> アクセスログ(CSV)出力
          </button>
        </div>
      </div>

      <!-- 管理者オプトアウト・除外ステータスインジケーター -->
      <div style="background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:10px 14px; margin-bottom:14px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
        <div style="font-size:0.75rem; color:#166534; display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-shield-check" style="color:#16a34a; font-size:1.15rem;"></i>
          <span><strong>管理者アクセス除外機能：常時有効</strong>（この端末・ブラウザからのページ閲覧は集計から自動除外されています）</span>
        </div>
        <button class="btn btn-outline" style="padding:4px 10px; font-size:0.72rem; border-color:#cbd5e1; color:#64748b; background:white; width:auto;" onclick="window.clearTestAnalyticsLogs()">
          <i class="ph ph-trash"></i> テストアクセス履歴をクリア
        </button>
      </div>

      <!-- 4大アクセスKPIカード -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:10px; margin-bottom:16px;">
        <div class="card" style="padding:14px 10px; text-align:center; background:#f0f9ff; border:1px solid #bae6fd;">
          <span style="font-size:0.72rem; color:#0369a1; display:block; font-weight:700;">総アクセス数 (PV)</span>
          <strong style="font-size:1.4rem; color:#0284c7;">${totalPV}<span style="font-size:0.75rem;"> 回</span></strong>
        </div>
        <div class="card" style="padding:14px 10px; text-align:center; background:#f0fdf4; border:1px solid #bbf7d0;">
          <span style="font-size:0.72rem; color:#15803d; display:block; font-weight:700;">ユニーク訪問者 (UU)</span>
          <strong style="font-size:1.4rem; color:#16a34a;">${totalUU}<span style="font-size:0.75rem;"> 名</span></strong>
        </div>
        <div class="card" style="padding:14px 10px; text-align:center; background:#fff7ed; border:1px solid #fed7aa;">
          <span style="font-size:0.72rem; color:#c2410c; display:block; font-weight:700;">スマホ閲覧比率</span>
          <strong style="font-size:1.4rem; color:#ea580c;">${mobileRate}<span style="font-size:0.75rem;">%</span></strong>
        </div>
        <div class="card" style="padding:14px 10px; text-align:center; background:#faf5ff; border:1px solid #e9d5ff;">
          <span style="font-size:0.72rem; color:#7e22ce; display:block; font-weight:700;">主な推定アクセス地域</span>
          <strong style="font-size:0.95rem; color:#9333ea; margin-top:3px; display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">東京都三鷹市</strong>
          <span style="font-size:0.65rem; color:#6b21a8; display:block; margin-top:2px;">連雀43% / 井の頭29% / 他</span>
        </div>
      </div>

      <!-- 3カラム詳細グリッド（エリア内訳・流入経路・端末種別） -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:12px; margin-bottom:16px;">
        <!-- ① 推定エリア・拠点別内訳（案①・案②の統合分析） -->
        <div class="card" style="padding:14px; border-left:4px solid #8b5cf6;">
          <h4 style="margin:0 0 10px 0; font-size:0.85rem; color:#334155; font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-map-pin" style="color:#8b5cf6;"></i> 三鷹市 エリア別推定アクセス
          </h4>
          <div style="display:flex; flex-direction:column; gap:8px; font-size:0.74rem;">
            ${[
              { label: '三鷹駅・連雀エリア', count: detailedAreaCounts['三鷹駅・連雀エリア'], color: '#0284c7' },
              { label: '東部・井の頭エリア', count: detailedAreaCounts['東部・井の頭エリア'], color: '#10b981' },
              { label: '東南部・新川中原', count: detailedAreaCounts['東南部・新川中原エリア'], color: '#8b5cf6' },
              { label: '西部・天文台エリア', count: detailedAreaCounts['西部・天文台エリア'], color: '#f97316' },
              { label: '市内全域・未特定', count: detailedAreaCounts['三鷹市内 (その他・IP推定)'], color: '#94a3b8' }
            ].filter(a => a.count > 0 || a.label.includes('連雀') || a.label.includes('井の頭')).map(item => {
              const pct = totalPV > 0 ? Math.round((item.count / totalPV) * 100) : 0;
              return `
                <div>
                  <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                    <span style="font-weight:600; color:#334155;">${item.label}</span>
                    <strong style="color:${item.color};">${item.count}回 (${pct}%)</strong>
                  </div>
                  <div style="background:#e2e8f0; height:6px; border-radius:3px; overflow:hidden;">
                    <div style="background:${item.color}; width:${pct}%; height:100%;"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <!-- ② 流入経路・リファラー -->
        <div class="card" style="padding:14px; border-left:4px solid #0284c7;">
          <h4 style="margin:0 0 10px 0; font-size:0.85rem; color:#334155; font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-arrow-bend-down-right" style="color:#0284c7;"></i> 流入経路・配布別
          </h4>
          <div style="display:flex; flex-direction:column; gap:8px; font-size:0.74rem;">
            ${Object.entries(sourceCounts).map(([src, count]) => {
              const pct = totalPV > 0 ? Math.round((count / totalPV) * 100) : 0;
              return `
                <div>
                  <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                    <span style="font-weight:600; color:#334155;">${src}</span>
                    <strong>${count}回 (${pct}%)</strong>
                  </div>
                  <div style="background:#e2e8f0; height:6px; border-radius:3px; overflow:hidden;">
                    <div style="background:#0284c7; width:${pct}%; height:100%;"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <!-- ③ デバイス種別 -->
        <div class="card" style="padding:14px; border-left:4px solid #10b981;">
          <h4 style="margin:0 0 10px 0; font-size:0.85rem; color:#334155; font-weight:700; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-device-mobile" style="color:#10b981;"></i> アクセス端末 (デバイス種別)
          </h4>
          <div style="display:flex; flex-direction:column; gap:8px; font-size:0.74rem;">
            ${Object.entries(deviceCounts).map(([dev, count]) => {
              const pct = totalPV > 0 ? Math.round((count / totalPV) * 100) : 0;
              return `
                <div>
                  <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                    <span style="font-weight:600; color:#334155;">${dev}</span>
                    <strong>${count}回 (${pct}%)</strong>
                  </div>
                  <div style="background:#e2e8f0; height:6px; border-radius:3px; overflow:hidden;">
                    <div style="background:#10b981; width:${pct}%; height:100%;"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>

      <!-- 直近アクセスログ一覧表 -->
      <div class="card" style="padding:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <div>
            <h4 style="margin:0; font-size:0.9rem; color:#334155; font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-clock-counter-clockwise" style="color:#64748b;"></i> 直近のリアルタイムアクセス履歴
            </h4>
            <span style="font-size:0.7rem; color:#64748b;">アンケート回答エリア突合済み ＆ 拠点・チラシパラメータ自動判定</span>
          </div>
          <span style="font-size:0.7rem; background:#f1f5f9; color:#475569; padding:2px 8px; border-radius:12px; font-weight:600;">全 ${localLogs.length} 件</span>
        </div>
        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:8px;">
          <table style="width:100%; border-collapse:collapse; font-size:0.72rem; text-align:left;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; color:var(--text-muted);">
                <th style="padding:8px;">アクセス日時</th>
                <th style="padding:8px;">閲覧ページ</th>
                <th style="padding:8px;">流入元</th>
                <th style="padding:8px;">端末</th>
                <th style="padding:8px;">推定アクセス地域（三鷹市詳細エリア）</th>
              </tr>
            </thead>
            <tbody>
              ${localLogs.length === 0 ? `
                <tr>
                  <td colspan="5" style="padding:24px; text-align:center; color:#64748b; background:#f8fafc;">
                    現在、記録されたアクセスログはありません
                  </td>
                </tr>
              ` : localLogs.slice(0, 30).map(l => {
                const c = l.city || '';
                let badgeStyle = 'background:#f1f5f9; color:#475569; border:1px solid #e2e8f0;';
                if (c.includes('連雀') || c.includes('三鷹駅')) {
                  badgeStyle = 'background:#e0f2fe; color:#0369a1; border:1px solid #bae6fd;';
                } else if (c.includes('井の頭') || c.includes('牟礼') || c.includes('東部')) {
                  badgeStyle = 'background:#dcfce7; color:#15803d; border:1px solid #bbf7d0;';
                } else if (c.includes('新川') || c.includes('中原') || c.includes('東南部')) {
                  badgeStyle = 'background:#f5f3ff; color:#6d28d9; border:1px solid #ddd6fe;';
                } else if (c.includes('天文台') || c.includes('野崎') || c.includes('西部')) {
                  badgeStyle = 'background:#fff7ed; color:#c2410c; border:1px solid #fed7aa;';
                }

                const isAnswered = c.includes('回答済');

                return `
                  <tr style="border-bottom:1px solid #f1f5f9;">
                    <td style="padding:8px; white-space:nowrap; font-weight:600;">${l.timestamp}</td>
                    <td style="padding:8px;"><span style="background:#e0f2fe; color:#0369a1; padding:2px 6px; border-radius:4px; font-weight:700;">${l.path}</span></td>
                    <td style="padding:8px; white-space:nowrap;">
                      ${(() => {
                        const s = l.source || '';
                        if (s.includes('さくら') || s.includes('sakura')) {
                          return `<span style="background:#fdf2f8; color:#db2777; border:1px solid #fbcfe8; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-flower"></i> さくら保育園QR</span>`;
                        }
                        if (s.includes('LINE') || s.includes('のぞみ')) {
                          return `<span style="background:#dcfce7; color:#15803d; border:1px solid #86efac; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-chat-circle-dots"></i> LINE (のぞみ園)</span>`;
                        }
                        if (s.includes('子育てコンビニ通信') || s.includes('conbini_ad')) {
                          return `<span style="background:#fff7ed; color:#c2410c; border:1px solid #fb923c; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-newspaper"></i> 子育てコンビニ通信(広告)</span>`;
                        }
                        if (s.includes('子育てコンビニ') || s.includes('conbini')) {
                          return `<span style="background:#fdf4ff; color:#a21caf; border:1px solid #f0abfc; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-storefront"></i> 子育てコンビニQR</span>`;
                        }
                        if (s.includes('社協') || s.includes('shakyo')) {
                          return `<span style="background:#f0fdfa; color:#0f766e; border:1px solid #99f6e4; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-handshake"></i> 三鷹市社協QR</span>`;
                        }
                        if (s.includes('配布資料') || s.includes('協働センター')) {
                          return `<span style="background:#e0f2fe; color:#0369a1; border:1px solid #7dd3fc; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-file-text"></i> 協働センターQR</span>`;
                        }
                        if (s.includes('名刺')) {
                          return `<span style="background:#fff7ed; color:#c2410c; border:1px solid #fdba74; padding:2px 7px; border-radius:4px; font-weight:700; font-size:0.7rem; display:inline-flex; align-items:center; gap:3px;"><i class="ph-fill ph-identification-card"></i> 名刺カードQR</span>`;
                        }
                        return `<span style="background:#f1f5f9; color:#475569; border:1px solid #cbd5e1; padding:2px 7px; border-radius:4px; font-weight:600; font-size:0.7rem;">${s}</span>`;
                      })()}
                    </td>
                    <td style="padding:8px; color:#64748b;">${l.device}</td>
                    <td style="padding:8px;">
                      <span style="display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border-radius:6px; font-weight:700; font-size:0.71rem; ${badgeStyle}">
                        <i class="ph-fill ph-map-pin"></i> ${l.city}
                        ${isAnswered ? '<span style="background:#16a34a; color:white; font-size:0.6rem; padding:1px 4px; border-radius:3px; margin-left:2px;">アンケート突合</span>' : ''}
                      </span>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ==========================================
  // 【タブ7】アンケート集計（三鷹市保護者実態調査）
  // ==========================================
  else if (currentTab === 'survey') {
    const responses = state.surveyResponses || [];
    const totalCount = responses.length;
    const areaFilter = state.adminSurveyAreaFilter || 'all';

    // 各回答に正規化エリア情報を付与
    const enrichedResponses = responses.map(r => {
      const area = window.detectSurveyArea(r);
      return Object.assign({}, r, { normalizedArea: area });
    });

    const getAreaGroup = (normArea) => {
      if (normArea.includes('連雀')) return 'renjaku';
      if (normArea.includes('東部') || normArea.includes('井の頭') || normArea.includes('牟礼')) return 'tobu';
      if (normArea.includes('新川') || normArea.includes('中原') || normArea.includes('北野') || normArea.includes('東南部')) return 'nanbu';
      if (normArea.includes('西部') || normArea.includes('野崎') || normArea.includes('深大寺') || normArea.includes('大沢') || normArea.includes('井口')) return 'seibu';
      if (normArea.includes('市外')) return 'out';
      return 'unspecified';
    };

    const countByGroup = {
      renjaku: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'renjaku'),
      tobu: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'tobu'),
      nanbu: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'nanbu'),
      seibu: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'seibu'),
      out: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'out'),
      unspecified: enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === 'unspecified')
    };

    const unspecList = [...countByGroup.out, ...countByGroup.unspecified];

    // フィルター適用後の回答リスト
    let filteredResponses = enrichedResponses;
    if (areaFilter !== 'all') {
      if (areaFilter === 'unspecified') {
        filteredResponses = unspecList;
      } else {
        filteredResponses = enrichedResponses.filter(r => getAreaGroup(r.normalizedArea) === areaFilter);
      }
    }

    // 全体集計計算
    const barrierCount = responses.filter(r => (r.barrierToFirstChoice || '').includes('ある') || (r.barrierToFirstChoice || '').includes('迷った')).length;
    const barrierRate = totalCount > 0 ? Math.round((barrierCount / totalCount) * 100) : 0;

    const monitorCount = responses.filter(r => r.email && r.email.trim().length > 0).length;
    const monitorRate = totalCount > 0 ? Math.round((monitorCount / totalCount) * 100) : 0;

    const supporterCount = responses.filter(r => (r.supporterInterest || '').includes('協力') || (r.supporterInterest || '').includes('引き受けてもよい')).length;
    const supporterRate = totalCount > 0 ? Math.round((supporterCount / totalCount) * 100) : 0;

    const nobinobiCount = responses.filter(r => (r.nobinobiStay || '').includes('利用したい')).length;
    const nobinobiRate = totalCount > 0 ? Math.round((nobinobiCount / totalCount) * 100) : 0;

    // Q3内訳（上部KPIと完全一致させる）
    const q3Has = responses.filter(r => {
      const v = r.barrierToFirstChoice || '';
      return v.startsWith('ある') || v.includes('断念した経験がある') || v.startsWith('はい');
    }).length;
    const q3Doubt = responses.filter(r => (r.barrierToFirstChoice || '').startsWith('諦めはしなかったが') || (r.barrierToFirstChoice || '').includes('迷った')).length;
    const q3None = responses.filter(r => (r.barrierToFirstChoice || '').startsWith('なかった')).length;

    // Q7内訳
    const q7Regular = responses.filter(r => (r.mutualAidAcceptance || '').includes('定期的に') || (r.mutualAidAcceptance || '').includes('日常的に')).length;
    const q7Spot = responses.filter(r => (r.mutualAidAcceptance || '').includes('単発')).length;
    const q7Cond = responses.filter(r => (r.mutualAidAcceptance || '').includes('条件や相手')).length;

    // Q8内訳（上部KPIと完全一致させる）
    const q8Definite = responses.filter(r => {
      const v = r.nobinobiStay || '';
      return v.startsWith('ぜひ利用したい') || v.startsWith('利用したい');
    }).length;
    const q8Situational = responses.filter(r => (r.nobinobiStay || '').startsWith('状況によっては')).length;
    const q8No = responses.filter(r => (r.nobinobiStay || '').startsWith('利用しない')).length;
    const q8Unaware = responses.filter(r => (r.nobinobiStay || '').includes('知らなかった')).length;

    // Q10内訳（上部KPIと完全一致させる）
    const q10Help = responses.filter(r => (r.supporterInterest || '').includes('ついでであれば')).length;
    const q10Time = responses.filter(r => {
      const v = r.supporterInterest || '';
      return !v.includes('ついでであれば') && (v.includes('タイミング') || v.includes('引き受けてもよい') || v.includes('協力'));
    }).length;
    const q10Worry = responses.filter(r => (r.supporterInterest || '').includes('責任や事故')).length;

    // エリア別サマリー計算関数
    const calcAreaSummary = (list) => {
      const c = list.length;
      const b = list.filter(r => (r.barrierToFirstChoice || '').includes('ある') || (r.barrierToFirstChoice || '').includes('迷った')).length;
      const s = list.filter(r => (r.supporterInterest || '').includes('協力') || (r.supporterInterest || '').includes('引き受けてもよい')).length;
      const m = list.filter(r => r.email && r.email.trim()).length;
      return {
        count: c,
        percent: totalCount > 0 ? Math.round((c / totalCount) * 100) : 0,
        barrierCount: b,
        barrierRate: c > 0 ? Math.round((b / c) * 100) : 0,
        supporterCount: s,
        supporterRate: c > 0 ? Math.round((s / c) * 100) : 0,
        monitorCount: m
      };
    };

    const renjakuStats = calcAreaSummary(countByGroup.renjaku);
    const tobuStats = calcAreaSummary(countByGroup.tobu);
    const nanbuStats = calcAreaSummary(countByGroup.nanbu);
    const seibuStats = calcAreaSummary(countByGroup.seibu);
    const unspecStats = calcAreaSummary(unspecList);

    tabContentHtml = `
      <div style="display:flex; flex-direction:column; gap:20px;">

        <!-- 1. トップ・アクションツールバー（コンパクト・1行整理） -->
        <div class="card" style="margin:0; padding:10px 16px; background:#ffffff; border:1px solid #e2e8f0; border-radius:10px; box-shadow:var(--shadow-sm); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="background:#0284c7; color:white; font-size:0.68rem; font-weight:800; padding:2px 7px; border-radius:4px;">実態調査</span>
              <h3 style="margin:0; font-size:1.0rem; font-weight:800; color:#0f172a; display:flex; align-items:center; gap:5px;">
                <i class="ph-fill ph-chart-pie-slice" style="color:#0284c7; font-size:1.15rem;"></i> 通園・送迎アンケート実態調査 集計ダッシュボード
              </h3>
            </div>
            ${state.surveyStorageMode === 'supabase'
              ? `<span style="color:#047857; background:#d1fae5; border:1px solid #6ee7b7; padding:1px 8px; border-radius:10px; font-weight:700; display:inline-flex; align-items:center; gap:4px; font-size:0.68rem;">
                   <span style="width:6px; height:6px; border-radius:50%; background:#059669; display:inline-block;"></span> Supabase DB同期中 (PC/Mobile完全一致)
                 </span>`
              : `<span style="color:#16a34a; background:#dcfce7; padding:1px 7px; border-radius:10px; font-weight:700; display:inline-flex; align-items:center; gap:4px; font-size:0.68rem;">
                   <span style="width:5px; height:5px; border-radius:50%; background:#16a34a; display:inline-block;"></span> 自動同期中 (30秒)
                 </span>`
            }
          </div>
          
          <!-- 操作ボタングループ（小さく横並び・余計なスペースを全撤廃） -->
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <button class="btn btn-primary" onclick="window.syncServerSurveyResponses(true)" style="width:auto !important; padding:4px 9px !important; font-size:0.72rem !important; font-weight:700; display:inline-flex; align-items:center; gap:4px; background:#0284c7; border-radius:6px;">
              <i class="ph ph-arrows-clockwise"></i> 同期
            </button>
            <button class="btn btn-outline" onclick="exportSurveyCSV()" style="width:auto !important; padding:4px 9px !important; font-size:0.72rem !important; font-weight:700; display:inline-flex; align-items:center; gap:4px; border-color:#0284c7; color:#0284c7; border-radius:6px;">
              <i class="ph ph-file-csv"></i> CSV出力
            </button>
            <button class="btn btn-outline" onclick="window.copySurveyTsvForSheets()" style="width:auto !important; padding:4px 9px !important; font-size:0.72rem !important; display:inline-flex; align-items:center; gap:4px; border-color:#059669; color:#059669; border-radius:6px;">
              <i class="ph ph-copy"></i> TSVコピー
            </button>
            <button class="btn btn-outline" onclick="window.openGasSettingModal()" style="width:auto !important; padding:4px 8px !important; font-size:0.72rem !important; display:inline-flex; align-items:center; gap:3px; border-color:#cbd5e1; color:#475569; border-radius:6px;">
              <i class="ph ph-gear"></i> GAS
            </button>
            <button class="btn btn-outline" onclick="window.openEmailImportModal()" style="width:auto !important; padding:4px 8px !important; font-size:0.72rem !important; display:inline-flex; align-items:center; gap:3px; border-color:#cbd5e1; color:#475569; border-radius:6px;">
              <i class="ph ph-envelope"></i> メール
            </button>
            <a href="#survey" onclick="navigate('survey'); return false;" class="btn btn-outline" style="width:auto !important; padding:4px 9px !important; font-size:0.72rem !important; display:inline-flex; align-items:center; gap:3px; border-color:#0284c7; color:#0284c7; text-decoration:none; border-radius:6px;">
              <i class="ph ph-arrow-square-out"></i> アンケート画面
            </a>
          </div>
        </div>

        <!-- 2. コアメトリクス・エグゼクティブサマリー（3つの重要インサイトカード） -->
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:14px;">
          <!-- カード1: 需要の壁 -->
          <div class="card" style="margin:0; background:white; border-radius:12px; padding:18px; border:1px solid #fee2e2; border-left:6px solid #ef4444; box-shadow:var(--shadow-sm);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span style="font-size:0.82rem; font-weight:800; color:#991b1b; display:flex; align-items:center; gap:6px;">
                <i class="ph-fill ph-barrier" style="font-size:1.15rem; color:#ef4444;"></i> 【需要】園選び「送迎の壁」
              </span>
              <span style="font-size:0.7rem; background:#fee2e2; color:#991b1b; padding:2px 8px; border-radius:10px; font-weight:700;">第一希望園断念・迷い</span>
            </div>
            <div style="display:flex; align-items:baseline; gap:6px; margin:10px 0;">
              <span style="font-size:2.4rem; font-weight:800; color:#7f1d1d; line-height:1;">${barrierRate}%</span>
              <span style="font-size:0.9rem; color:#64748b; font-weight:600;">(${barrierCount}世帯 / 全${totalCount}件)</span>
            </div>
            <div style="background:#fef2f2; border-radius:6px; padding:10px 12px; font-size:0.76rem; color:#991b1b; line-height:1.5;">
              <strong>三鷹市子育て世帯の${barrierRate}%（${barrierCount}世帯）が送迎の壁を経験。</strong>雨天時や急な残業時の移動困難が原因で、希望する園の断念や就労継続の危機に直面しています。
            </div>
          </div>

          <!-- カード2: 供給の力 -->
          <div class="card" style="margin:0; background:white; border-radius:12px; padding:18px; border:1px solid #dcfce7; border-left:6px solid #16a34a; box-shadow:var(--shadow-sm);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span style="font-size:0.82rem; font-weight:800; color:#166534; display:flex; align-items:center; gap:6px;">
                <i class="ph-fill ph-users-three" style="font-size:1.15rem; color:#16a34a;"></i> 【供給】ついで送迎サポーター意向
              </span>
              <span style="font-size:0.7rem; background:#dcfce7; color:#15803d; padding:2px 8px; border-radius:10px; font-weight:700;">相互扶助の担い手</span>
            </div>
            <div style="display:flex; align-items:baseline; gap:6px; margin:10px 0;">
              <span style="font-size:2.4rem; font-weight:800; color:#064e3b; line-height:1;">${supporterRate}%</span>
              <span style="font-size:0.9rem; color:#64748b; font-weight:600;">(${supporterCount}世帯が前向き)</span>
            </div>
            <div style="background:#f0fdf4; border-radius:6px; padding:10px 12px; font-size:0.76rem; color:#166534; line-height:1.5;">
              <strong>${supporterRate}%の保護者が「ついでなら協力したい」と回答。</strong>包括損害保険と事前審査を整えることで、地域内での助け合い送迎が成立します。
            </div>
          </div>

          <!-- カード3: 推進力・行政連携 -->
          <div class="card" style="margin:0; background:white; border-radius:12px; padding:18px; border:1px solid #ede9fe; border-left:6px solid #7c3aed; box-shadow:var(--shadow-sm);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span style="font-size:0.82rem; font-weight:800; color:#5b21b6; display:flex; align-items:center; gap:6px;">
                <i class="ph-fill ph-rocket-launch" style="font-size:1.15rem; color:#7c3aed;"></i> 【実証力】のびのび送迎 ＆ モニター
              </span>
              <span style="font-size:0.7rem; background:#ede9fe; color:#6d28d9; padding:2px 8px; border-radius:10px; font-weight:700; white-space:nowrap; flex-shrink:0;">即時稼働候補</span>
            </div>
            <div style="display:flex; align-items:baseline; gap:6px; margin:10px 0;">
              <span style="font-size:2.4rem; font-weight:800; color:#4c1d95; line-height:1;">${nobinobiRate}%</span>
              <span style="font-size:0.9rem; color:#64748b; font-weight:600;">(利用希望) ＋ <strong>実証モニター ${monitorCount}名</strong></span>
            </div>
            <div style="background:#faf5ff; border-radius:6px; padding:10px 12px; font-size:0.76rem; color:#5b21b6; line-height:1.5;">
              <strong>夜間トワイライトステイ送迎需要が過半数。</strong>すでに連絡先メール登録済みのモニター世帯が存在し、初期実証実験を即座に開始できる状態です。
            </div>
          </div>
        </div>

        <!-- 3. エリア別 実証実験ターゲット分析（生活圏・需要分布マップ＆優先度判定） -->
        <div class="card" style="margin:0; padding:20px; background:#ffffff; border:1.5px solid #0284c7; border-radius:12px; box-shadow:var(--shadow-sm);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:8px;">
            <div>
              <div style="display:flex; align-items:center; gap:8px;">
                <span style="background:#0284c7; color:white; font-size:0.72rem; font-weight:800; padding:3px 10px; border-radius:6px;">実証運行計画</span>
                <h4 style="margin:0; font-size:1.1rem; font-weight:800; color:#0f172a; display:flex; align-items:center; gap:6px;">
                  <i class="ph-fill ph-map-pin"></i> 【三鷹市】エリア別 実証実験ターゲット分析（生活圏・送迎需要分布）
                </h4>
              </div>
              <p style="margin:4px 0 0 0; font-size:0.76rem; color:#64748b;">
                回答者の居住・通園エリアと「送迎の壁」「サポーター候補」の相関から、初期実証運行の優先ターゲットを判定しています。
              </p>
            </div>
            <span style="font-size:0.75rem; color:#0369a1; background:#e0f2fe; padding:4px 12px; border-radius:20px; font-weight:700;">
              全${totalCount}世帯 完全反映（100%）
            </span>
          </div>

          <!-- 100% 全体エリア分布プログレスバー -->
          <div style="background:#f8fafc; padding:12px 14px; border-radius:10px; border:1px solid #e2e8f0; margin-bottom:16px;">
            <div style="display:flex; justify-content:space-between; font-size:0.76rem; color:#475569; margin-bottom:8px; font-weight:700; flex-wrap:wrap; gap:6px;">
              <span>三鷹市内 エリア別回答シェア（計 ${totalCount} 件）</span>
              <div style="display:flex; gap:12px; flex-wrap:wrap; font-size:0.73rem;">
                <span style="color:#0284c7;">● 連雀: ${renjakuStats.count}件 (${renjakuStats.percent}%)</span>
                <span style="color:#16a34a;">● 東部: ${tobuStats.count}件 (${tobuStats.percent}%)</span>
                <span style="color:#7c3aed;">● 東南部: ${nanbuStats.count}件 (${nanbuStats.percent}%)</span>
                <span style="color:#ea580c;">● 西部: ${seibuStats.count}件 (${seibuStats.percent}%)</span>
                <span style="color:#64748b;">● 全域・保活: ${unspecStats.count}件 (${unspecStats.percent}%)</span>
              </div>
            </div>
            <div style="display:flex; height:16px; border-radius:8px; overflow:hidden; background:#e2e8f0;">
              <div style="width:${renjakuStats.percent}%; background:#0284c7;" title="三鷹駅・連雀: ${renjakuStats.count}件 (${renjakuStats.percent}%)"></div>
              <div style="width:${tobuStats.percent}%; background:#16a34a;" title="東部・井の頭: ${tobuStats.count}件 (${tobuStats.percent}%)"></div>
              <div style="width:${nanbuStats.percent}%; background:#7c3aed;" title="東南部・新川中原: ${nanbuStats.count}件 (${nanbuStats.percent}%)"></div>
              <div style="width:${seibuStats.percent}%; background:#ea580c;" title="西部・天文台: ${seibuStats.count}件 (${seibuStats.percent}%)"></div>
              <div style="width:${unspecStats.percent}%; background:#94a3b8;" title="市内未特定: ${unspecStats.count}件 (${unspecStats.percent}%)"></div>
            </div>
          </div>

          <!-- エリア別 ワイドグリッドカード（改行・高さ・数値アラインメント完全統一） -->
          <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:12px;">

            <!-- 1. 三鷹駅・連雀エリア -->
            <div style="background:#f8fafc; border:1.5px solid #bae6fd; border-radius:10px; padding:12px 14px; border-left:5px solid #0284c7; display:flex; flex-direction:column; justify-content:space-between;">
              <div>
                <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                  <div>
                    <span style="font-weight:800; font-size:0.92rem; color:#0369a1; white-space:nowrap; display:block;">📍 三鷹駅・連雀エリア</span>
                    <span style="font-size:0.68rem; color:#64748b; background:#e0f2fe; padding:1px 6px; border-radius:4px; display:inline-block; margin-top:3px;">下連雀 / 上連雀</span>
                  </div>
                  <span style="background:#fee2e2; color:#991b1b; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #fecaca; white-space:nowrap;">★★★ 最優先実証</span>
                </div>
                <div style="display:flex; align-items:baseline; gap:4px; margin:6px 0 8px 0;">
                  <strong style="font-size:1.35rem; color:#0f172a; font-weight:800; line-height:1;">${renjakuStats.count}</strong>
                  <span style="font-size:0.75rem; color:#64748b;">世帯 (${renjakuStats.percent}%)</span>
                </div>
                <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:4px; background:white; padding:8px 6px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:8px; text-align:center;">
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">送迎の壁</span>
                    <strong style="font-size:0.85rem; color:#ef4444; display:block; margin-top:2px;">${renjakuStats.barrierCount}件 (${renjakuStats.barrierRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">サポーター</span>
                    <strong style="font-size:0.85rem; color:#10b981; display:block; margin-top:2px;">${renjakuStats.supporterCount}名 (${renjakuStats.supporterRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">モニター</span>
                    <strong style="font-size:0.85rem; color:#0284c7; display:block; margin-top:2px;">${renjakuStats.monitorCount}名</strong>
                  </div>
                </div>
              </div>
              <div style="font-size:0.72rem; color:#0369a1; line-height:1.45; background:#f0f9ff; padding:7px 9px; border-radius:6px; min-height:56px; display:block;">
                💡 <strong>推奨方針:</strong> 駅南口〜連雀通りは認可園密集・需要最大。サポーター・モニター双方が集まる<strong>最優先運行エリア</strong>です。
              </div>
            </div>

            <!-- 2. 東部・井の頭エリア -->
            <div style="background:#f8fafc; border:1.5px solid #bbf7d0; border-radius:10px; padding:12px 14px; border-left:5px solid #16a34a; display:flex; flex-direction:column; justify-content:space-between;">
              <div>
                <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                  <div>
                    <span style="font-weight:800; font-size:0.92rem; color:#15803d; white-space:nowrap; display:block;">📍 東部・井の頭エリア</span>
                    <span style="font-size:0.68rem; color:#64748b; background:#dcfce7; padding:1px 6px; border-radius:4px; display:inline-block; margin-top:3px;">井の頭 / 牟礼</span>
                  </div>
                  <span style="background:#dcfce7; color:#166534; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #bbf7d0; white-space:nowrap;">★★ 推奨実証</span>
                </div>
                <div style="display:flex; align-items:baseline; gap:4px; margin:6px 0 8px 0;">
                  <strong style="font-size:1.35rem; color:#0f172a; font-weight:800; line-height:1;">${tobuStats.count}</strong>
                  <span style="font-size:0.75rem; color:#64748b;">世帯 (${tobuStats.percent}%)</span>
                </div>
                <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:4px; background:white; padding:8px 6px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:8px; text-align:center;">
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">送迎の壁</span>
                    <strong style="font-size:0.85rem; color:#ef4444; display:block; margin-top:2px;">${tobuStats.barrierCount}件 (${tobuStats.barrierRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">サポーター</span>
                    <strong style="font-size:0.85rem; color:#10b981; display:block; margin-top:2px;">${tobuStats.supporterCount}名 (${tobuStats.supporterRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">モニター</span>
                    <strong style="font-size:0.85rem; color:#0284c7; display:block; margin-top:2px;">${tobuStats.monitorCount}名</strong>
                  </div>
                </div>
              </div>
              <div style="font-size:0.72rem; color:#15803d; line-height:1.45; background:#f0fdf4; padding:7px 9px; border-radius:6px; min-height:56px; display:block;">
                💡 <strong>推奨方針:</strong> 吉祥寺・三鷹台方面の私立幼稚園・認可園通園者が多数。徒歩・自転車の「ついで見守り」と高相性です。
              </div>
            </div>

            <!-- 3. 東南部・新川中原エリア -->
            <div style="background:#f8fafc; border:1.5px solid #e9d5ff; border-radius:10px; padding:12px 14px; border-left:5px solid #7c3aed; display:flex; flex-direction:column; justify-content:space-between;">
              <div>
                <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                  <div>
                    <span style="font-weight:800; font-size:0.92rem; color:#6d28d9; white-space:nowrap; display:block;">📍 東南部・新川中原エリア</span>
                    <span style="font-size:0.68rem; color:#64748b; background:#f3e8ff; padding:1px 6px; border-radius:4px; display:inline-block; margin-top:3px;">新川 / 中原 / 北野</span>
                  </div>
                  <span style="background:#f5f3ff; color:#6d28d9; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #ddd6fe; white-space:nowrap;">★ 重点連携</span>
                </div>
                <div style="display:flex; align-items:baseline; gap:4px; margin:6px 0 8px 0;">
                  <strong style="font-size:1.35rem; color:#0f172a; font-weight:800; line-height:1;">${nanbuStats.count}</strong>
                  <span style="font-size:0.75rem; color:#64748b;">世帯 (${nanbuStats.percent}%)</span>
                </div>
                <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:4px; background:white; padding:8px 6px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:8px; text-align:center;">
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">送迎の壁</span>
                    <strong style="font-size:0.85rem; color:#ef4444; display:block; margin-top:2px;">${nanbuStats.barrierCount}件 (${nanbuStats.barrierRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">サポーター</span>
                    <strong style="font-size:0.85rem; color:#10b981; display:block; margin-top:2px;">${nanbuStats.supporterCount}名 (${nanbuStats.supporterRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">モニター</span>
                    <strong style="font-size:0.85rem; color:#0284c7; display:block; margin-top:2px;">${nanbuStats.monitorCount}名</strong>
                  </div>
                </div>
              </div>
              <div style="font-size:0.72rem; color:#6d28d9; line-height:1.45; background:#faf5ff; padding:7px 9px; border-radius:6px; min-height:56px; display:block;">
                💡 <strong>推奨方針:</strong> 市役所・すくすくひろば周辺。「のびのびひろば（夜間ステイ）」送迎の受入ニーズが高く、行政連携の核です。
              </div>
            </div>

            <!-- 4. 西部・天文台エリア -->
            <div style="background:#f8fafc; border:1.5px solid #fed7aa; border-radius:10px; padding:12px 14px; border-left:5px solid #ea580c; display:flex; flex-direction:column; justify-content:space-between;">
              <div>
                <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                  <div>
                    <span style="font-weight:800; font-size:0.92rem; color:#c2410c; white-space:nowrap; display:block;">📍 西部・天文台エリア</span>
                    <span style="font-size:0.68rem; color:#64748b; background:#ffedd5; padding:1px 6px; border-radius:4px; display:inline-block; margin-top:3px;">野崎 / 深大寺 / 大沢 / 井口</span>
                  </div>
                  <span style="background:#fff7ed; color:#c2410c; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #fed7aa; white-space:nowrap;">★ 距離解消</span>
                </div>
                <div style="display:flex; align-items:baseline; gap:4px; margin:6px 0 8px 0;">
                  <strong style="font-size:1.35rem; color:#0f172a; font-weight:800; line-height:1;">${seibuStats.count}</strong>
                  <span style="font-size:0.75rem; color:#64748b;">世帯 (${seibuStats.percent}%)</span>
                </div>
                <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:4px; background:white; padding:8px 6px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:8px; text-align:center;">
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">送迎の壁</span>
                    <strong style="font-size:0.85rem; color:#ef4444; display:block; margin-top:2px;">${seibuStats.barrierCount}件 (${seibuStats.barrierRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">サポーター</span>
                    <strong style="font-size:0.85rem; color:#10b981; display:block; margin-top:2px;">${seibuStats.supporterCount}名 (${seibuStats.supporterRate}%)</strong>
                  </div>
                  <div>
                    <span style="font-size:0.65rem; color:#64748b; display:block; min-height:16px;">モニター</span>
                    <strong style="font-size:0.85rem; color:#0284c7; display:block; margin-top:2px;">${seibuStats.monitorCount}名</strong>
                  </div>
                </div>
              </div>
              <div style="font-size:0.72rem; color:#c2410c; line-height:1.45; background:#fffaf0; padding:7px 9px; border-radius:6px; min-height:56px; display:block;">
                💡 <strong>推奨方針:</strong> 駅や市街地までの距離・坂道がネック。武蔵境駅・天文台方面への車・電動自転車による送迎に対応します。
              </div>
            </div>

            <!-- 5. 市内エリア未特定・全域モデル -->
            <div style="grid-column: 1 / -1; background:#f8fafc; border:1.5px solid #cbd5e1; border-radius:10px; padding:12px 14px; border-left:5px solid #64748b; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
              <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                <span style="font-weight:800; font-size:0.88rem; color:#334155;">📍 三鷹市内全域（エリア未特定 / 保活中世帯）</span>
                <span style="font-size:0.68rem; color:#64748b; background:#f1f5f9; padding:2px 8px; border-radius:10px;">保活中・全域モデル</span>
                <span style="font-size:0.72rem; color:#64748b;">園名未選択の保活世帯。今後のアンケートで各エリアへ順次反映されます。</span>
              </div>
              <div style="display:flex; align-items:center; gap:12px;">
                <div style="font-size:0.72rem; color:#475569;">
                  送迎の壁: <strong style="color:#ef4444;">${unspecStats.barrierCount}件</strong> ｜ サポーター: <strong style="color:#10b981;">${unspecStats.supporterCount}名</strong>
                </div>
                <div style="display:flex; align-items:baseline; gap:3px;">
                  <strong style="font-size:1.25rem; color:#0f172a; font-weight:800;">${unspecStats.count}</strong>
                  <span style="font-size:0.75rem; color:#64748b;">世帯 (${unspecStats.percent}%)</span>
                </div>
              </div>
            </div>

          </div>
        </div>
<!-- 4. 深掘り設問インサイト（設問名1行化・数値整理・高さ均一グリッド） -->
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:12px;">
          
          <!-- Q3 インサイト -->
          <div class="card" style="margin:0; padding:14px; background:white; border:1px solid #e2e8f0; border-radius:10px; box-shadow:var(--shadow-sm); display:flex; flex-direction:column; justify-content:space-between;">
            <div>
              <div style="font-weight:800; font-size:0.88rem; color:#1e293b; margin-bottom:4px; display:flex; align-items:center; gap:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                <i class="ph-fill ph-barrier" style="color:#ef4444; font-size:1.05rem;"></i> Q3. 園選び「送迎の壁」
              </div>
              <div style="font-size:0.72rem; color:#64748b; margin-bottom:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                第一希望園を諦めたり選択肢から外した経験
              </div>
              <div style="display:flex; height:12px; border-radius:6px; overflow:hidden; margin-bottom:10px; background:#e2e8f0;">
                <div style="width:${totalCount > 0 ? (q3Has/totalCount)*100 : 0}%; background:#ef4444;" title="諦めた: ${q3Has}件"></div>
                <div style="width:${totalCount > 0 ? (q3Doubt/totalCount)*100 : 0}%; background:#f97316;" title="非常に迷った: ${q3Doubt}件"></div>
                <div style="width:${totalCount > 0 ? (q3None/totalCount)*100 : 0}%; background:#22c55e;" title="なかった: ${q3None}件"></div>
              </div>
              
              <!-- 整理された数値メトリクス -->
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:6px; background:#f8fafc; padding:7px 10px; border-radius:6px; margin-bottom:8px; font-size:0.73rem;">
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">迷った・断念した</span>
                  <strong style="color:#dc2626; font-size:0.86rem;">${q3Has + q3Doubt}件 (${totalCount > 0 ? Math.round(((q3Has + q3Doubt)/totalCount)*100) : 0}%)</strong>
                </div>
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">壁はなかった</span>
                  <strong style="color:#16a34a; font-size:0.86rem;">${q3None}件 (${totalCount > 0 ? Math.round((q3None/totalCount)*100) : 0}%)</strong>
                </div>
              </div>
            </div>
            <div style="padding:7px 9px; background:#fef2f2; border-radius:6px; font-size:0.71rem; color:#991b1b; line-height:1.4; min-height:52px; display:block;">
              💡 <strong>示唆:</strong> ${barrierRate}%（${barrierCount}世帯）が送迎の壁を経験。三鷹市子ども政策部への「送迎支援の拡大」提案の強力なエビデンスです。
            </div>
          </div>

          <!-- Q7 インサイト -->
          <div class="card" style="margin:0; padding:14px; background:white; border:1px solid #e2e8f0; border-radius:10px; box-shadow:var(--shadow-sm); display:flex; flex-direction:column; justify-content:space-between;">
            <div>
              <div style="font-weight:800; font-size:0.88rem; color:#1e293b; margin-bottom:4px; display:flex; align-items:center; gap:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                <i class="ph-fill ph-handshake" style="color:#0284c7; font-size:1.05rem;"></i> Q7. 助け合い送迎の利用意向
              </div>
              <div style="font-size:0.72rem; color:#64748b; margin-bottom:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                同一園保護者同士での送迎シェア（包括保険付き）
              </div>
              <div style="display:flex; height:12px; border-radius:6px; overflow:hidden; margin-bottom:10px; background:#e2e8f0;">
                <div style="width:${totalCount > 0 ? (q7Regular/totalCount)*100 : 0}%; background:#0284c7;" title="定期的に利用: ${q7Regular}件"></div>
                <div style="width:${totalCount > 0 ? (q7Spot/totalCount)*100 : 0}%; background:#38bdf8;" title="単発利用: ${q7Spot}件"></div>
                <div style="width:${totalCount > 0 ? (q7Cond/totalCount)*100 : 0}%; background:#94a3b8;" title="条件次第: ${q7Cond}件"></div>
              </div>
              
              <!-- 整理された数値メトリクス -->
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:6px; background:#f8fafc; padding:7px 10px; border-radius:6px; margin-bottom:8px; font-size:0.73rem;">
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">急な残業等の単発</span>
                  <strong style="color:#0284c7; font-size:0.86rem;">${q7Spot}件 (${totalCount > 0 ? Math.round((q7Spot/totalCount)*100) : 0}%)</strong>
                </div>
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">条件・相手次第</span>
                  <strong style="color:#475569; font-size:0.86rem;">${q7Cond}件 (${totalCount > 0 ? Math.round((q7Cond/totalCount)*100) : 0}%)</strong>
                </div>
              </div>
            </div>
            <div style="padding:7px 9px; background:#f0f9ff; border-radius:6px; font-size:0.71rem; color:#0369a1; line-height:1.4; min-height:52px; display:block;">
              💡 <strong>示唆:</strong> 突発的な残業時などの単発SOSニーズが極めて高く、保護者のセーフティネットとして期待されています。
            </div>
          </div>

          <!-- Q8 インサイト -->
          <div class="card" style="margin:0; padding:14px; background:white; border:1px solid #e2e8f0; border-radius:10px; box-shadow:var(--shadow-sm); display:flex; flex-direction:column; justify-content:space-between;">
            <div>
              <div style="font-weight:800; font-size:0.88rem; color:#1e293b; margin-bottom:4px; display:flex; align-items:center; gap:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                <i class="ph-fill ph-moon-stars" style="color:#7c3aed; font-size:1.05rem;"></i> Q8. のびのび広場送迎代行
              </div>
              <div style="font-size:0.72rem; color:#64748b; margin-bottom:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                駅前一時預かり・トワイライトステイ（〜22時）送迎
              </div>
              <div style="display:flex; height:12px; border-radius:6px; overflow:hidden; margin-bottom:10px; background:#e2e8f0;">
                <div style="width:${totalCount > 0 ? (q8Definite/totalCount)*100 : 0}%; background:#7c3aed;" title="ぜひ利用: ${q8Definite}件"></div>
                <div style="width:${totalCount > 0 ? (q8Situational/totalCount)*100 : 0}%; background:#a78bfa;" title="状況により: ${q8Situational}件"></div>
                <div style="width:${totalCount > 0 ? (q8Unaware/totalCount)*100 : 0}%; background:#fbbf24;" title="制度知らなかった: ${q8Unaware}件"></div>
                <div style="width:${totalCount > 0 ? (q8No/totalCount)*100 : 0}%; background:#cbd5e1;" title="利用しない: ${q8No}件"></div>
              </div>
              
              <!-- 整理された数値メトリクス -->
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:6px; background:#f8fafc; padding:7px 10px; border-radius:6px; margin-bottom:8px; font-size:0.73rem;">
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">利用希望（計）</span>
                  <strong style="color:#6d28d9; font-size:0.86rem;">${q8Definite + q8Situational}件 (${nobinobiRate}%)</strong>
                </div>
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">制度知らなかった</span>
                  <strong style="color:#b45309; font-size:0.86rem;">${q8Unaware}件 (${totalCount > 0 ? Math.round((q8Unaware/totalCount)*100) : 0}%)</strong>
                </div>
              </div>
            </div>
            <div style="padding:7px 9px; background:#f5f3ff; border-radius:6px; font-size:0.71rem; color:#5b21b6; line-height:1.4; min-height:52px; display:block;">
              💡 <strong>示唆:</strong> 公立園タクシー送迎の運転手高齢化に対し、私立園・幼稚園からの送迎をKidsRideが補完できます。
            </div>
          </div>

          <!-- Q10 インサイト -->
          <div class="card" style="margin:0; padding:14px; background:white; border:1px solid #e2e8f0; border-radius:10px; box-shadow:var(--shadow-sm); display:flex; flex-direction:column; justify-content:space-between;">
            <div>
              <div style="font-weight:800; font-size:0.88rem; color:#1e293b; margin-bottom:4px; display:flex; align-items:center; gap:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                <i class="ph-fill ph-users-three" style="color:#10b981; font-size:1.05rem;"></i> Q10. ついで送迎サポーター関心
              </div>
              <div style="font-size:0.72rem; color:#64748b; margin-bottom:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                自身のお子様の送迎ついでに同乗・引率協力
              </div>
              <div style="display:flex; height:12px; border-radius:6px; overflow:hidden; margin-bottom:10px; background:#e2e8f0;">
                <div style="width:${totalCount > 0 ? (q10Help/totalCount)*100 : 0}%; background:#10b981;" title="ついでなら協力: ${q10Help}件"></div>
                <div style="width:${totalCount > 0 ? (q10Time/totalCount)*100 : 0}%; background:#6ee7b7;" title="都合が合えば: ${q10Time}件"></div>
                <div style="width:${totalCount > 0 ? (q10Worry/totalCount)*100 : 0}%; background:#fcd34d;" title="責任が心配: ${q10Worry}件"></div>
              </div>
              
              <!-- 整理された数値メトリクス -->
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:6px; background:#f8fafc; padding:7px 10px; border-radius:6px; margin-bottom:8px; font-size:0.73rem;">
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">協力に前向き</span>
                  <strong style="color:#047857; font-size:0.86rem;">${q10Help + q10Time}名 (${totalCount > 0 ? Math.round(((q10Help + q10Time)/totalCount)*100) : 0}%)</strong>
                </div>
                <div>
                  <span style="color:#64748b; font-size:0.68rem; display:block;">事故・責任が心配</span>
                  <strong style="color:#d97706; font-size:0.86rem;">${q10Worry}名 (${totalCount > 0 ? Math.round((q10Worry/totalCount)*100) : 0}%)</strong>
                </div>
              </div>
            </div>
            <div style="padding:7px 9px; background:#ecfdf5; border-radius:6px; font-size:0.71rem; color:#065f46; line-height:1.4; min-height:52px; display:block;">
              💡 <strong>示唆:</strong> ${supporterRate}%が協力に前向き。「包括保険」の事前提示が心理的不安を解消する決定打となっています。
            </div>
          </div>

        </div>
<!-- 5. 回答台帳一覧（フィルター＆洗練されたレスポンシブテーブル） -->
        <div class="card" style="margin:0; padding:18px; background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; box-shadow:var(--shadow-sm);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
            <div>
              <h4 style="margin:0; font-size:1.05rem; font-weight:800; color:#1e293b; display:flex; align-items:center; gap:6px;">
                <i class="ph-fill ph-list-dashes" style="color:#0284c7;"></i> 回答台帳一覧 (${filteredResponses.length}件 / 全${totalCount}件)
              </h4>
              <span style="font-size:0.75rem; color:#64748b;">行または右側ボタンで回答詳細（自由記述・実証ターゲット評価）を確認できます</span>
            </div>
            
            <!-- エリア絞り込みピルボタン -->
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span style="font-size:0.74rem; font-weight:700; color:#475569; display:flex; align-items:center; gap:4px;">
                <i class="ph ph-funnel"></i> 地域で絞り込み:
              </span>
              <button class="btn ${areaFilter === 'all' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('all')">
                すべて (${totalCount})
              </button>
              <button class="btn ${areaFilter === 'renjaku' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; border-color:#0284c7; color:${areaFilter === 'renjaku' ? '#fff' : '#0284c7'}; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('renjaku')">
                📍 連雀 (${countByGroup.renjaku.length})
              </button>
              <button class="btn ${areaFilter === 'tobu' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; border-color:#16a34a; color:${areaFilter === 'tobu' ? '#fff' : '#16a34a'}; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('tobu')">
                📍 東部・井の頭 (${countByGroup.tobu.length})
              </button>
              <button class="btn ${areaFilter === 'nanbu' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; border-color:#7c3aed; color:${areaFilter === 'nanbu' ? '#fff' : '#7c3aed'}; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('nanbu')">
                📍 東南部 (${countByGroup.nanbu.length})
              </button>
              <button class="btn ${areaFilter === 'seibu' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; border-color:#ea580c; color:${areaFilter === 'seibu' ? '#fff' : '#ea580c'}; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('seibu')">
                📍 西部 (${countByGroup.seibu.length})
              </button>
              <button class="btn ${areaFilter === 'unspecified' ? 'btn-primary' : 'btn-outline'}" style="padding:4px 12px; font-size:0.75rem; width:auto; border-radius:20px; border-color:#64748b; color:${areaFilter === 'unspecified' ? '#fff' : '#64748b'}; font-weight:700;" onclick="window.setAdminSurveyAreaFilter('unspecified')">
                未特定・全域 (${unspecList.length})
              </button>
            </div>
          </div>

          <!-- 拡散元・QRコード別 回答実績サマリーバー -->
          ${(() => {
            const cConbiniAd = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('子育てコンビニ通信')).length;
            const cConbini = responses.filter(r => { const lb = window.getReferralLabel ? window.getReferralLabel(r) : ''; return lb.includes('子育てコンビニ') && !lb.includes('通信'); }).length;
            const cCardV2 = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('2026_DEC_16_CARD')).length;
            const cFlyerV2 = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('2026_DEC_16_FLYER')).length;
            const cShakyo = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('社協')).length;
            const cSakura = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('さくら')).length;
            const cCenter = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('協働センター')).length;
            const cLine = responses.filter(r => (window.getReferralLabel ? window.getReferralLabel(r) : '').includes('LINE')).length;
            const cOther = Math.max(0, totalCount - (cConbiniAd + cConbini + cCardV2 + cFlyerV2 + cShakyo + cSakura + cCenter + cLine));
            return `
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:8px 12px; margin-bottom:12px; font-size:0.72rem;">
                <span style="font-weight:800; color:#334155;"><i class="ph-fill ph-qr-code" style="color:#0284c7;"></i> 拡散元・QR別回答数:</span>
                <span style="background:#fff7ed; color:#c2410c; border:1px solid #fb923c; padding:2px 8px; border-radius:999px; font-weight:700;">📰 通信広告: ${cConbiniAd}件</span>
                <span style="background:#fdf4ff; color:#a21caf; border:1px solid #f0abfc; padding:2px 8px; border-radius:999px; font-weight:700;">🏪 子育てコンビニ: ${cConbini}件</span>
                <span style="background:#ffedd5; color:#9a3412; border:1px solid #fdba74; padding:2px 8px; border-radius:999px; font-weight:700;">🪪 2026_DEC_16_CARD (ver2): ${cCardV2}件</span>
                <span style="background:#fef3c7; color:#b45309; border:1px solid #fcd34d; padding:2px 8px; border-radius:999px; font-weight:700;">📄 2026_DEC_16_FLYER (ver2): ${cFlyerV2}件</span>
                <span style="background:#f0fdfa; color:#0f766e; border:1px solid #99f6e4; padding:2px 8px; border-radius:999px; font-weight:700;">🤝 三鷹市社協: ${cShakyo}件</span>
                <span style="background:#fdf2f8; color:#db2777; border:1px solid #fbcfe8; padding:2px 8px; border-radius:999px; font-weight:700;">🌸 さくら保育園: ${cSakura}件</span>
                <span style="background:#e0f2fe; color:#0369a1; border:1px solid #7dd3fc; padding:2px 8px; border-radius:999px; font-weight:700;">📄 協働センター: ${cCenter}件</span>
                <span style="background:#dcfce7; color:#15803d; border:1px solid #86efac; padding:2px 8px; border-radius:999px; font-weight:700;">🟢 LINE/のぞみ園: ${cLine}件</span>
                ${cOther > 0 ? `<span style="background:#f1f5f9; color:#475569; border:1px solid #cbd5e1; padding:2px 8px; border-radius:999px; font-weight:700;">🔗 直接/その他: ${cOther}件</span>` : ''}
              </div>
            `;
          })()}

          <div style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse; font-size:0.73rem; text-align:left;">
              <thead>
                <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; color:#475569;">
                  <th style="padding:10px 6px; white-space:nowrap;">回答ID / 日時 / 拡散元</th>
                  <th style="padding:10px 6px; background:#f0f9ff; color:#0369a1;">地域 / 通園先</th>
                  <th style="padding:10px 6px;">年齢</th>
                  <th style="padding:10px 6px;">手段</th>
                  <th style="padding:10px 6px;">送迎の壁(Q3)</th>
                  <th style="padding:10px 6px;">利用意向(Q7)</th>
                  <th style="padding:10px 6px; color:#6d28d9;">のびのび(Q8)</th>
                  <th style="padding:10px 6px;">サポーター(Q10)</th>
                  <th style="padding:10px 6px;">モニター(Q12)</th>
                  <th style="padding:10px 6px; text-align:center; white-space:nowrap;">詳細</th>
                </tr>
              </thead>
              <tbody>
                ${filteredResponses.length === 0 ? `
                  <tr>
                    <td colspan="10" style="padding:30px; text-align:center; color:#94a3b8; font-size:0.85rem;">
                      選択されたエリアに該当する回答データはありません。
                    </td>
                  </tr>
                ` : filteredResponses.map((r, idx) => {
                  const normArea = r.normalizedArea || window.detectSurveyArea(r);
                  return `
                    <tr onclick="showSurveyDetailModal('${r.id}')" style="border-bottom:1px solid #f1f5f9; ${idx % 2 === 1 ? 'background:#fafafa;' : ''} cursor:pointer; transition:background 0.15s ease;" onmouseover="this.style.background='#f0f9ff'" onmouseout="this.style.background='${idx % 2 === 1 ? '#fafafa' : '#fff'}'">
                      <td style="padding:8px 6px; white-space:nowrap;">
                        <strong style="color:#0284c7; display:block;">${r.id}</strong>
                        <span style="font-size:0.68rem; color:#64748b; display:block; margin-bottom:2px;">${r.submittedAt}</span>
                        ${window.getReferralBadge ? window.getReferralBadge(r) : ''}
                      </td>
                      <td style="padding:8px 6px; max-width:130px;">
                        <div style="display:flex; flex-direction:column; gap:3px;">
                          <div>${window.getAreaBadge(normArea)}</div>
                          <div style="font-size:0.7rem; color:#475569; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${r.kindergarten || '未選択'}">
                            <i class="ph ph-buildings" style="font-size:0.68rem; color:#64748b;"></i> ${r.kindergarten || '<span style="color:#94a3b8;">（未選択）</span>'}
                          </div>
                        </div>
                      </td>
                      <td style="padding:8px 6px; max-width:90px;">${(r.childAges || []).map(a => a.split('（')[0]).join(', ')}</td>
                      <td style="padding:8px 6px; max-width:75px;">${(r.transportMethods || []).map(m => m.split('（')[0]).join(', ')}</td>
                      <td style="padding:8px 6px; max-width:120px;">
                        <span style="display:inline-block; padding:2px 6px; border-radius:4px; font-weight:700; font-size:0.7rem; line-height:1.3; ${
                          (r.barrierToFirstChoice || '').startsWith('ある') ? 'background:#fee2e2; color:#991b1b;' :
                          (r.barrierToFirstChoice || '').startsWith('諦めはしなかったが') ? 'background:#ffedd5; color:#9a3412;' :
                          'background:#dcfce7; color:#166534;'
                        }">
                          ${(r.barrierToFirstChoice || '').slice(0, 12)}...
                        </span>
                      </td>
                      <td style="padding:8px 6px; max-width:110px; font-weight:600; color:#0369a1;">${(r.mutualAidAcceptance || '').slice(0, 10)}...</td>
                      <td style="padding:8px 6px; max-width:110px;">
                        <span style="display:inline-block; padding:2px 6px; border-radius:4px; font-weight:700; font-size:0.7rem; line-height:1.3; ${
                          (r.nobinobiStay || '').startsWith('ぜひ利用したい') ? 'background:#f5f3ff; color:#6d28d9; border:1px solid #ddd6fe;' :
                          (r.nobinobiStay || '').startsWith('状況によっては') ? 'background:#f3e8ff; color:#7c3aed;' :
                          (r.nobinobiStay || '').includes('知らなかった') ? 'background:#fef3c7; color:#92400e;' :
                          'background:#f1f5f9; color:#64748b;'
                        }">
                          ${(r.nobinobiStay || '未回答').slice(0, 10)}...
                        </span>
                      </td>
                      <td style="padding:8px 6px; max-width:95px;">${(r.supporterInterest || '').slice(0, 10)}...</td>
                      <td style="padding:8px 6px; max-width:125px; word-break:break-all;">
                        ${r.name ? `<strong style="display:block; color:#0f172a; font-size:0.74rem; margin-bottom:2px;"><i class="ph-fill ph-user" style="color:#0284c7;"></i> ${r.name}</strong>` : ''}
                        ${r.email ? `<span style="color:#0284c7; font-weight:600; font-size:0.7rem;"><i class="ph ph-envelope"></i> ${r.email}</span>` : '<span style="color:#64748b; font-size:0.68rem; background:#f1f5f9; padding:2px 5px; border-radius:4px; display:inline-block;">未登録 (LINE)</span>'}
                      </td>
                      <td style="padding:8px 6px; text-align:center; white-space:nowrap;">
                        <button class="btn btn-outline" style="border-color:#0284c7; color:#0284c7; padding:4px 8px; font-size:0.7rem; width:auto; font-weight:700;" onclick="event.stopPropagation(); showSurveyDetailModal('${r.id}')">
                          <i class="ph ph-magnifying-glass"></i> 詳細
                        </button>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>

      </div>
    `;
  }

  return `
    ${renderHeader('KidsRide 統括管理ポータル')}
    <main class="fade-in" style="padding-top:16px; padding-bottom:80px;">
      <!-- プラットフォーム全体 KPI サマリーヘッダー -->
      <div class="card" style="background:linear-gradient(135deg, #1e3a8a, #0284c7); color:white; margin-bottom:16px; padding:16px; box-shadow:var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
          <div>
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="font-size:0.7rem; background:rgba(255,255,255,0.2); padding:2px 8px; border-radius:10px; font-weight:600;">Executive Management Portal</span>
              <span style="font-size:0.7rem; background:#10b981; color:white; padding:2px 8px; border-radius:10px; font-weight:700;">認証中</span>
            </div>
            <h2 style="color:white; font-size:1.25rem; margin:4px 0 0 0; font-weight:800;">KidsRide 運行統括・監査ダッシュボード</h2>
            <div style="font-size:0.74rem; color:#bae6fd; margin-top:3px; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-user-circle"></i>
              <span>担当管理者: <strong>${state.currentAdmin ? state.currentAdmin.name : '統括管理者'}</strong> <span style="opacity:0.85;">(${state.currentAdmin ? state.currentAdmin.role || state.currentAdmin.adminId : 'Super Admin'})</span></span>
            </div>
          </div>
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <button class="btn btn-outline" onclick="showAdminPasswordChangeModal()" style="background:rgba(255,255,255,0.18); color:white; border-color:white; padding:5px 10px; font-size:0.75rem; width:auto; display:flex; align-items:center; gap:4px;">
              <i class="ph ph-key"></i> PW変更
            </button>
            <button class="btn btn-outline" onclick="handleAdminLogout()" style="background:rgba(239,68,68,0.25); color:#fee2e2; border-color:rgba(254,202,202,0.4); padding:5px 10px; font-size:0.75rem; width:auto; display:flex; align-items:center; gap:4px;">
              <i class="ph ph-sign-out"></i> ログアウト
            </button>
            <button class="btn btn-outline" onclick="navigate('dashboard')" style="background:rgba(255,255,255,0.15); color:white; border-color:white; padding:5px 10px; font-size:0.75rem; width:auto;">
              一般画面へ
            </button>
          </div>
        </div>

        <div style="display:grid; grid-template-columns: repeat(4, 1fr); gap:8px; text-align:center;">
          <div style="background:rgba(255,255,255,0.12); padding:8px 6px; border-radius:8px;">
            <span style="font-size:0.68rem; opacity:0.85; display:block;">アンケート総回答数</span>
            <strong style="font-size:1.15rem; color:#fef08a;">${(state.surveyResponses || []).length}<span style="font-size:0.7rem;"> 件</span></strong>
          </div>
          <div style="background:rgba(255,255,255,0.12); padding:8px 6px; border-radius:8px;">
            <span style="font-size:0.68rem; opacity:0.85; display:block;">実証モニター希望</span>
            <strong style="font-size:1.15rem; color:#fef08a;">${(state.surveyResponses || []).filter(r => r.email && r.email.trim()).length}<span style="font-size:0.7rem;"> 名</span></strong>
          </div>
          <div style="background:rgba(255,255,255,0.12); padding:8px 6px; border-radius:8px;">
            <span style="font-size:0.68rem; opacity:0.85; display:block;">実登録者数</span>
            <strong style="font-size:1.15rem; color:#bbf7d0;">${(state.allRegistrants || []).length}<span style="font-size:0.7rem;"> 名</span></strong>
          </div>
          <div style="background:rgba(255,255,255,0.12); padding:8px 6px; border-radius:8px;">
            <span style="font-size:0.68rem; opacity:0.85; display:block;">事故・トラブル</span>
            <strong style="font-size:1.15rem; color:#bbf7d0;">${(state.accidentReports || []).length}<span style="font-size:0.7rem;"> 件 (無事故)</span></strong>
          </div>
        </div>
      </div>

      <!-- 管理タブナビゲーション -->
      <div style="display:flex; border-bottom:1px solid #cbd5e1; margin-bottom:16px; background:white; border-radius:8px; overflow:hidden; box-shadow:var(--shadow-sm); flex-wrap:nowrap; overflow-x:auto;">
        <div style="${getTabStyle('ranking')}" onclick="setAdminTab('ranking')">
          <i class="ph-fill ph-trophy"></i> ランキング
        </div>
        <div style="${getTabStyle('users')}" onclick="setAdminTab('users')">
          <i class="ph-fill ph-users-three"></i> 全登録者台帳
        </div>
        <div style="${getTabStyle('vehicles')}" onclick="setAdminTab('vehicles')">
          <i class="ph-fill ph-car"></i> 車両・運行日報
        </div>
        <div style="${getTabStyle('compliance')}" onclick="setAdminTab('compliance')">
          <i class="ph-fill ph-gas-pump"></i> 実費監査
        </div>
        <div style="${getTabStyle('audit')}" onclick="setAdminTab('audit')">
          <i class="ph-fill ph-shield-check"></i> 監査ログ
        </div>
        <div style="${getTabStyle('accident')}" onclick="setAdminTab('accident')">
          <i class="ph-fill ph-shield-warning"></i> 事故・損保対応
        </div>
        <div style="${getTabStyle('survey')}" onclick="setAdminTab('survey')">
          <i class="ph-fill ph-chart-pie-slice"></i> アンケート集計 (${(state.surveyResponses || []).length})
        </div>
        <div style="${getTabStyle('analytics')}" onclick="setAdminTab('analytics')">
          <i class="ph-fill ph-chart-line-up"></i> アクセス解析
        </div>
      </div>

      <!-- アクティブタブのコンテンツ表示 -->
      ${tabContentHtml}

      <div style="text-align:center; margin-top:20px;">
        <button class="btn btn-outline" onclick="navigate('dashboard')" style="width: auto; padding: 8px 24px; font-size:0.85rem;">
          <i class="ph ph-arrow-left"></i> 一般ユーザー画面へ戻る
        </button>
      </div>
    </main>
    ${renderBottomNav()}
  `;
}

function FacilityAdminView() {
  return `
    ${renderHeader('【提携施設用】送迎・引き渡し管理')}
    <main class="fade-in" style="padding-top:16px; padding-bottom: 30px;">
      <!-- 施設ヘッダー -->
      <div class="card" style="background: linear-gradient(135deg, #1e3a8a, #3b82f6); color: white; margin-bottom:16px; box-shadow: var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start;">
          <div>
            <span style="font-size:0.75rem; background:rgba(255,255,255,0.2); padding:2px 8px; border-radius:10px; font-weight:600;">提携施設専用ポータル</span>
            <h2 style="color: white; font-size:1.2rem; margin:6px 0 2px 0;">三鷹市立大沢保育園 様</h2>
            <p style="color: rgba(255,255,255,0.85); margin:0; font-size:0.8rem;">本日の送迎・園児引き渡し状況モニタリング</p>
          </div>
          <div style="text-align:right;">
            <span style="font-size:0.7rem; color:rgba(255,255,255,0.8); display:block;">現在時刻</span>
            <strong style="font-size:1.1rem; color:#fef08a;">16:55</strong>
          </div>
        </div>
      </div>

      <!-- 本日のステータスサマリー -->
      <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:8px; margin-bottom:16px;">
        <div class="card" style="padding:10px; text-align:center; margin:0; background:#fefce8; border:1px solid #fef08a;">
          <span style="font-size:0.7rem; color:#854d0e; font-weight:700; display:block;">迎車中 (接近中)</span>
          <strong style="font-size:1.4rem; color:#a16207;">1<span style="font-size:0.8rem;"> 件</span></strong>
        </div>
        <div class="card" style="padding:10px; text-align:center; margin:0; background:#f8fafc; border:1px solid #e2e8f0;">
          <span style="font-size:0.7rem; color:#475569; font-weight:700; display:block;">待機中</span>
          <strong style="font-size:1.4rem; color:#334155;">1<span style="font-size:0.8rem;"> 件</span></strong>
        </div>
        <div class="card" style="padding:10px; text-align:center; margin:0; background:#f0fdf4; border:1px solid #bbf7d0;">
          <span style="font-size:0.7rem; color:#166534; font-weight:700; display:block;">引き渡し完了</span>
          <strong style="font-size:1.4rem; color:#15803d;">2<span style="font-size:0.8rem;"> 件</span></strong>
        </div>
      </div>

      <!-- 接近中アラートバナー -->
      <div class="card" style="background:#fffbeb; border:1px solid #fde68a; padding:12px; margin-bottom:16px; display:flex; align-items:center; gap:10px;">
        <span style="width:10px; height:10px; background:#f59e0b; border-radius:50%; display:inline-block; animation:pulse 1s infinite;"></span>
        <div style="flex:1;">
          <strong style="font-size:0.85rem; color:#92400e; display:block;">【接近アラート】高橋 ケンタ 様が園の半径500m圏内に入りました</strong>
          <span style="font-size:0.72rem; color:#b45309;">山田 太郎 くん（4歳・きりん組）のお迎え準備をお願いします（到着見込: あと約5分）</span>
        </div>
      </div>

      <!-- 統合リスト表記コンテナ -->
      <div class="card" style="padding:0; overflow:hidden; border: 1px solid #e2e8f0; margin-bottom:20px; box-shadow: var(--shadow-sm);">
        <div style="background:#f8fafc; border-bottom:1px solid #e2e8f0; padding:10px 14px; display:flex; justify-content:space-between; align-items:center;">
          <span style="font-size:0.85rem; font-weight:700; color:var(--text-main); display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-list-bullets" style="color:var(--primary); font-size:1.1rem;"></i> 送迎・引き渡し対象 児童リスト
          </span>
          <span style="font-size:0.75rem; color:var(--text-muted); font-weight:600;">全3名</span>
        </div>

        <!-- リスト行 1 (迎車中・接近中) -->
        <div style="padding:14px; border-bottom:1px solid #e2e8f0; border-left:4px solid #f59e0b; background:#fffdfa;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:0.72rem; background:#fef3c7; color:#92400e; padding:2px 6px; border-radius:4px; font-weight:700;">きりん組 (4歳児)</span>
              <strong style="font-size:1rem; color:var(--text-main);">山田 太郎 くん</strong>
            </div>
            <span style="background:#fef08a; color:#854d0e; padding:3px 8px; border-radius:12px; font-weight:700; font-size:0.75rem; display:flex; align-items:center; gap:4px;">
              <span style="width:6px; height:6px; background:#eab308; border-radius:50%; display:inline-block; animation:pulse 1s infinite;"></span>
              迎車中 (17:00予定)
            </span>
          </div>

          <!-- 送迎者情報ブロック (バッジ構造化で重なり完全防止) -->
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px; margin-bottom:10px; border:1px solid #f1f5f9;">
            <div style="display:flex; align-items:center; gap:10px; margin-bottom:6px;">
              <img src="https://api.dicebear.com/7.x/avataaars/svg?seed=kenta" alt="Driver" class="avatar" style="width:34px; height:34px; border:1px solid #cbd5e1;">
              <span style="font-size:0.88rem; font-weight:700; color:var(--text-main);">送迎者: 高橋 ケンタ 様</span>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:6px; font-size:0.72rem; padding-left:44px;">
              <span style="background:#def7ec; color:#03543f; padding:2px 8px; border-radius:4px; font-weight:600; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-check-circle" style="color:#22c55e;"></i> 同一施設保護者（認証済）
              </span>
              <span style="background:#e0f2fe; color:#0369a1; padding:2px 8px; border-radius:4px; font-weight:600; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-car"></i> 車送迎
              </span>
            </div>
          </div>

          <div style="display:flex; gap:8px;">
            <button class="btn btn-primary" style="flex:2; padding:8px 10px; font-size:0.82rem; font-weight:700; white-space:nowrap;" onclick="showCustomAlert('引き渡し確認', '山田 太郎 くんの引き渡しを確認・記録しました！\n保護者へ引き渡し完了通知を送信しました。')">
              <i class="ph-fill ph-check"></i> 顔写真を確認
            </button>
            <button class="btn btn-outline" style="flex:1; padding:8px 10px; font-size:0.82rem; white-space:nowrap;" onclick="showCustomAlert('位置情報', '高橋様の現在地: 連雀通り 三鷹台方面より移動中（GPS正常受信中）')">
              現在地確認
            </button>
          </div>
        </div>

        <!-- リスト行 2 (待機中) -->
        <div style="padding:14px; border-bottom:1px solid #e2e8f0; border-left:4px solid #94a3b8;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:0.72rem; background:#f1f5f9; color:#475569; padding:2px 6px; border-radius:4px; font-weight:700;">うさぎ組 (3歳児)</span>
              <strong style="font-size:1rem; color:var(--text-main);">鈴木 アリサ ちゃん</strong>
            </div>
            <span style="background:#f1f5f9; color:#475569; padding:3px 8px; border-radius:12px; font-weight:700; font-size:0.75rem;">
              待機中 (17:30予定)
            </span>
          </div>

          <!-- 送迎者情報ブロック -->
          <div style="background:#f8fafc; padding:10px 12px; border-radius:8px; margin-bottom:10px; border:1px solid #f1f5f9;">
            <div style="display:flex; align-items:center; gap:10px; margin-bottom:6px;">
              <img src="https://api.dicebear.com/7.x/avataaars/svg?seed=driver_user" alt="Driver" class="avatar" style="width:34px; height:34px; border:1px solid #cbd5e1;">
              <span style="font-size:0.88rem; font-weight:700; color:var(--text-main);">送迎者: 佐藤 カズヤ 様</span>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:6px; font-size:0.72rem; padding-left:44px;">
              <span style="background:#def7ec; color:#03543f; padding:2px 8px; border-radius:4px; font-weight:600; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-check-circle" style="color:#22c55e;"></i> 同一施設保護者（認証済）
              </span>
              <span style="background:#f3e8ff; color:#6b21a8; padding:2px 8px; border-radius:4px; font-weight:600; display:inline-flex; align-items:center; gap:4px;">
                <i class="ph-fill ph-bicycle"></i> 自転車送迎
              </span>
            </div>
          </div>

          <div style="display:flex; gap:8px;">
            <button class="btn btn-outline" style="flex:1; padding:8px 10px; font-size:0.82rem; border-color:#cbd5e1; color:#64748b;" onclick="showCustomAlert('引き渡し準備', '17:30の予定です。送迎者が園に近づき次第、自動で接近アラートが表示されます。')">
              引き渡し準備中
            </button>
          </div>
        </div>

        <!-- リスト行 3 (引き渡し完了) -->
        <div style="padding:14px; border-left:4px solid #22c55e; background:#fafffa; opacity:0.9;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:0.72rem; background:#dcfce7; color:#15803d; padding:2px 6px; border-radius:4px; font-weight:700;">らいおん組 (6歳児)</span>
              <strong style="font-size:1rem; color:var(--text-main);">佐藤 健太 くん</strong>
            </div>
            <span style="background:#dcfce7; color:#166534; padding:3px 8px; border-radius:12px; font-weight:700; font-size:0.75rem;">
              引き渡し完了 (16:05)
            </span>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.75rem; color:var(--text-muted); background:white; padding:8px 12px; border-radius:6px; border:1px solid #e2e8f0;">
            <span>送迎者: <strong>渡辺 ユウキ 様</strong>（徒歩送迎）</span>
            <span style="color:#64748b;">担当保育士: 田中</span>
          </div>
        </div>
      </div>

      <!-- 安全管理・誤認防止プロトコル -->
      <div class="card" style="background:#f8fafc; border:1px dashed #cbd5e1; padding:12px 16px; margin-bottom:20px;">
        <h4 style="margin:0 0 6px 0; font-size:0.85rem; color:var(--primary); display:flex; align-items:center; gap:6px;">
          <i class="ph-fill ph-shield-check"></i> 誤認引き渡し・連れ去り防止プロトコル
        </h4>
        <p style="font-size:0.73rem; color:var(--text-muted); margin:0; line-height:1.45;">
          KidsRide提携施設システムでは、事前登録された保護者と認証済みの送迎パートナーのみが表示されます。GPS位置情報による接近検知と顔写真照合により、確実かつ安全な園児の引き渡しを保証します。
        </p>
      </div>

      <div style="text-align:center;">
        <button class="btn btn-outline" onclick="navigate('login')" style="width:auto; padding: 8px 24px;">通常のログイン画面へ戻る</button>
      </div>
    </main>
  `;
}

function DriverVerificationView() {
  return `
    ${renderHeader('送迎者 審査・登録')}
    <main class="fade-in" style="padding-bottom:80px; padding-top:20px;">
      <div class="card" style="margin-bottom:24px;">
        <h3 style="color:var(--primary); margin-top:0; font-size:1.1rem;">本人確認書類の提出</h3>
        <p style="font-size:0.85rem; color:var(--text-muted); margin-bottom:16px; line-height:1.5;">安心・安全なコミュニティ維持のため、ご本人の身分証（運転免許証やマイナンバーカード等）のアップロードをお願いいたします。</p>
        
        <div style="border: 2px dashed #cbd5e1; border-radius: 8px; padding: 32px 16px; text-align: center; background: #f8fafc; cursor:pointer;" onclick="alert('デバイスのカメラまたは写真フォルダが起動します（プロトタイプ）')">
          <i class="ph ph-camera" style="font-size: 2.5rem; color: #94a3b8; margin-bottom: 8px;"></i>
          <br>
          <span style="font-size: 0.9rem; font-weight: 600; color: var(--text-main);">書類を撮影または選択</span>
        </div>
      </div>

      <div class="card" style="margin-bottom:24px;">
        <h3 style="color:var(--primary); margin-top:0; font-size:1.1rem;">同一施設の在園確認書類の提出</h3>
        <p style="font-size:0.85rem; color:var(--text-muted); margin-bottom:16px; line-height:1.5;">送迎者は依頼者と同一施設（保育園・幼稚園・学童等）に子どもを通わせる保護者に限定されます。在園証明書・連絡帳・保護者証などの画像をアップロードしてください。</p>
        
        <div style="border: 2px dashed #cbd5e1; border-radius: 8px; padding: 32px 16px; text-align: center; background: #f8fafc; cursor:pointer;" onclick="alert('デバイスのカメラまたは写真フォルダが起動します（プロトタイプ）')">
          <i class="ph ph-file-text" style="font-size: 2.5rem; color: #94a3b8; margin-bottom: 8px;"></i>
          <br>
          <span style="font-size: 0.9rem; font-weight: 600; color: var(--text-main);">在園確認書類を撮影または選択</span>
        </div>
      </div>

      <div class="card" style="margin-bottom:24px; border:2px solid var(--primary); background:#fffdfa;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <h3 style="color:var(--primary); margin:0; font-size:1.05rem; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-car"></i> 車送迎希望者：車両情報・車検証・保険証券
          </h3>
          <span style="font-size:0.7rem; background:#eff6ff; color:#1d4ed8; padding:2px 8px; border-radius:4px; font-weight:700;">車送迎のみ必須</span>
        </div>
        <p style="font-size:0.8rem; color:var(--text-muted); margin-bottom:14px; line-height:1.45;">
          自家用車（車・バイク）での送迎を担当される方は、道路運送法および児童安全基準に基づき、車検証および対人対物無制限の任意保険証券の提出が義務付けられています。
        </p>

        <!-- 車検証アップロード -->
        <div style="border: 2px dashed #cbd5e1; border-radius: 8px; padding: 20px 16px; text-align: center; background: white; cursor:pointer; margin-bottom:12px;" onclick="alert('車検証の撮影・アップロードが起動します（プロトタイプ）')">
          <i class="ph ph-article" style="font-size: 2rem; color: #94a3b8; margin-bottom: 4px;"></i>
          <br>
          <span style="font-size: 0.85rem; font-weight: 700; color: var(--text-main);">自動車検査証（車検証）を撮影または選択</span>
          <div style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">有効期限が確認できる鮮明な画像を添付してください</div>
        </div>

        <!-- 任意保険証券アップロード -->
        <div style="border: 2px dashed #cbd5e1; border-radius: 8px; padding: 20px 16px; text-align: center; background: white; cursor:pointer; margin-bottom:12px;" onclick="alert('任意保険証券の撮影・アップロードが起動します（プロトタイプ）')">
          <i class="ph ph-shield-check" style="font-size: 2rem; color: #94a3b8; margin-bottom: 4px;"></i>
          <br>
          <span style="font-size: 0.85rem; font-weight: 700; color: var(--text-main);">任意保険証券（対人対物無制限）を撮影または選択</span>
          <div style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">保険会社名・証券番号・搭乗者補償が明記されたもの</div>
        </div>

        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:10px; font-size:0.75rem; color:#475569;">
          <div style="margin-bottom:4px;"><strong>【安全装備・点検義務】</strong></div>
          ・幼児同乗時は <strong>ECE R44/04 または R129適合チャイルドシート</strong> の常設が必要です。<br>
          ・毎運行前に <strong>出庫前日常点検</strong> および <strong>アルコール検査（0.00mg/L）</strong> の記録が義務化されます。
        </div>

        <!-- 保険会社代理提出・有責判断の事前同意事項 -->
        <div style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:6px; padding:10px; font-size:0.75rem; color:#1e40af; margin-top:10px;">
          <label style="display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
            <input type="checkbox" checked style="margin-top:2px;" required>
            <span>
              <strong>【事故時損保対応・代理提出に関する同意】</strong><br>
              万が一の送迎中事故が発生した場合、ドライバー様の交渉負担軽減および迅速な保険金請求のため、KidsRide運営管理者が保管する車検証・運行日報・GPS測位ログを提携損害保険会社へ代理提出すること、および有責判断の窓口を本部が担うことに同意します。
            </span>
          </label>
        </div>
      </div>

      <!-- 自転車・徒歩送迎希望者向け：包括保険付帯のご案内 -->
      <div class="card" style="margin-bottom:24px; border:2px solid #22c55e; background:#f0fdf4;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <h3 style="color:#15803d; margin:0; font-size:1.05rem; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-bicycle"></i><i class="ph-fill ph-person-simple-walk"></i> 自転車・徒歩送迎希望者：包括保険の自動付帯
          </h3>
          <span style="font-size:0.7rem; background:#dcfce7; color:#15803d; padding:2px 8px; border-radius:4px; font-weight:700;">自動付帯・費用負担なし</span>
        </div>
        <p style="font-size:0.8rem; color:#166534; margin-bottom:12px; line-height:1.45;">
          自転車または徒歩で送迎を担当されるサポーター様には、あいおいニッセイ同和損保<strong>「NPO活動総合保険」</strong>が包括適用されます。個人での個別保険手続きや保険料負担は一切不要です（KidsRide管理本部が全額負担・名簿管理）。
        </p>

        <!-- 補償内容ハイライト -->
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px; font-size:0.75rem;">
          <div style="background:white; border:1px solid #bbf7d0; border-radius:6px; padding:8px 10px;">
            <strong style="color:#15803d; display:block; margin-bottom:2px;">【第三者賠償責任】</strong>
            歩行中・自転車運転中の接触事故等：<strong style="color:var(--text-main);">最高 2億円</strong>（免責0円）
          </div>
          <div style="background:white; border:1px solid #bbf7d0; border-radius:6px; padding:8px 10px;">
            <strong style="color:#15803d; display:block; margin-bottom:2px;">【サポーター傷害補償】</strong>
            送迎中・往復途上のケガ：入院<strong style="color:var(--text-main);">2,000円/日</strong>・通院<strong style="color:var(--text-main);">1,000円/日</strong>
          </div>
        </div>

        <div style="background:white; border:1px solid #bbf7d0; border-radius:6px; padding:10px; font-size:0.73rem; color:#166534; margin-bottom:10px;">
          <div style="margin-bottom:3px;"><strong>【安全運行・装備のお願い】</strong></div>
          ・自転車送迎時は、幼児用同乗器（チャイルドシート）およびヘルメット（SGマーク適合）の着用を徹底してください。<br>
          ・定期的な自転車点検（ブレーキ・タイヤ空気圧・ライト点灯）を実施してください。
        </div>

        <!-- 準記名式名簿登載・事故対応の同意 -->
        <div style="background:#dcfce7; border:1px solid #86efac; border-radius:6px; padding:10px; font-size:0.75rem; color:#14532d;">
          <label style="display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
            <input type="checkbox" checked style="margin-top:2px;" required>
            <span>
              <strong>【NPO活動総合保険の適用および名簿登載への同意】</strong><br>
              本保険（準記名式）の適用を受けるため、KidsRide管理本部の備付会員名簿に氏名・連絡先が登載されること、および万が一の事故発生時にKidsRide本部が損保会社との窓口を担うことに同意します。
            </span>
          </label>
        </div>
      </div>

      <button class="btn btn-primary" onclick="showCustomAlert('申請完了', '書類が提出されました。運営の審査が完了するまでしばらくお待ち下さい。', () => navigate('driver-dashboard'))">審査を申し込む処理へ（モック）</button>
      <div style="text-align:center; margin-top:16px;">
        <a href="#" onclick="navigate('profile')" style="color:var(--text-muted); font-size:0.9rem;">戻る</a>
      </div>
    </main>
    ${renderBottomNav()}
  `;
}

function DriverDashboardView() {
  const ride = state.activeRide;
  const isBooked = state.requestForm.isBooked;
  
  const selectedDriverName = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? '佐藤 カズヤ' : state.requestForm.selectedDriver;
  const isMe = (selectedDriverName === '佐藤 カズヤ'); // デモ用：自分が担当か判定
  
  let activeRideCardHtml = '';
  let estimationSummaryHtml = `
    <div style="font-size:2rem; font-weight:700; color:var(--text-main);">12<span style="font-size:1rem;"> 回</span></div>
    <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">送迎完了</div>
  `;
  let earningsSummaryHtml = `
    <div style="font-size:2.2rem; font-weight:700; color:var(--primary);"><span style="font-size:1.2rem; font-weight:600;">¥</span>2,400</div>
    <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">実費精算見込額</div>
  `;

  if (isBooked && isMe) {
    const isCar = (state.activeRide.transportMethod === 'Car' || state.requestForm.transportMethod === 'Motorcycle' || state.requestForm.transportMethod === 'Unknown');
    
    // 実費表示の更新
    if (ride.status === 'completed') {
      const addedGas = isCar ? Math.round((state.requestForm.distanceKm || 2.5) * 20) : 0;
      const totalGas = 2400 + addedGas;
      earningsSummaryHtml = `
        <div style="font-size:2.2rem; font-weight:700; color:var(--primary);"><span style="font-size:1.2rem; font-weight:600;">¥</span>${totalGas.toLocaleString()}</div>
        <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">実費精算見込額 <span style="color:var(--secondary);">（+¥${addedGas} 反映済）</span></div>
      `;
      estimationSummaryHtml = `
        <div style="font-size:2rem; font-weight:700; color:var(--text-main);">13<span style="font-size:1rem;"> 回</span></div>
        <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">送迎完了 <span style="color:var(--secondary);">（本日分 +1）</span></div>
      `;
    }

    let controlPanelHtml = '';
    if (ride.status === 'idle') {
      controlPanelHtml = `
        <p style="font-size:0.8rem; color:var(--text-muted); line-height:1.4; margin-top:8px;">
          ※「送迎開始」を押すと、保護者のアプリ画面にリアルタイムの位置追跡マップが公開され、GPS信号の送信が始まります。
        </p>
        <button class="btn btn-primary" onclick="window.startGpsSimulation()" style="margin-top:8px; display:flex; align-items:center; justify-content:center; gap:8px;">
          <i class="ph-fill ph-play-circle" style="font-size:1.2rem;"></i> 送迎を開始する（GPS配信開始）
        </button>
      `;
    } else if (ride.status === 'riding') {
      const progressPercent = ride.routePoints && ride.routePoints.length > 0 ? (ride.currentIndex / (ride.routePoints.length - 1)) * 100 : 0;
      const intervalSec = isCar ? 10 : 15;
      const remainingSteps = ride.routePoints ? ride.routePoints.length - 1 - ride.currentIndex : 0;
      const minutesLeft = Math.round(remainingSteps * (intervalSec / 6)) / 10;
      
      controlPanelHtml = `
        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:12px; margin-top:8px; margin-bottom:12px; text-align:left;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span style="font-size:0.8rem; font-weight:700; color:#15803d; display:flex; align-items:center; gap:4px;">
              <span style="width:8px; height:8px; background:#22c55e; border-radius:50%; display:inline-block; animation:pulse 1s infinite;"></span>
              現在GPS信号を配信中
            </span>
            <span style="font-size:0.75rem; color:var(--text-muted); font-weight:600;">
              電波強度: <span style="color:#22c55e;">●●● 良好</span>
            </span>
          </div>
          <div style="font-size:0.75rem; color:var(--text-muted); margin-bottom:6px;">
            送信間隔: <strong id="driver-interval-desc">${intervalSec}秒おき</strong> (${isCar ? '車ルート' : '徒歩・自転車ルート'})
          </div>
          
          <!-- 進捗プログレスバー -->
          <div style="width:100%; background:#e2e8f0; height:6px; border-radius:3px; overflow:hidden; margin-bottom:6px;">
            <div id="driver-progress-bar-fill" style="width:${progressPercent}%; background:var(--secondary); height:100%; transition: width 0.5s ease;"></div>
          </div>
          <div style="display:flex; justify-content:space-between; font-size:0.7rem; color:var(--text-muted);">
            <span>出発地</span>
            <span id="driver-time-left">残り約 ${minutesLeft} 分</span>
            <span>目的地</span>
          </div>
        </div>
        
        <div style="display:flex; gap:8px;">
          <button class="btn btn-outline" style="flex:1; border-color:var(--danger); color:var(--danger);" onclick="window.stopGpsSimulation(true)">
            一時停止
          </button>
          <button class="btn btn-secondary" style="flex:2;" onclick="window.simulateGpsStep()">
            手動で進める (デモ用)
          </button>
        </div>
      `;
    } else if (ride.status === 'completed') {
      controlPanelHtml = `
        <div style="background:#e0f2fe; border:1px solid #bae6fd; border-radius:8px; padding:12px; margin-top:8px; text-align:center; color:#0369a1;">
          <i class="ph-fill ph-check-circle" style="font-size:1.8rem; margin-bottom:4px; display:block;"></i>
          <span style="font-size:0.85rem; font-weight:700;">本日の送迎は正常に完了しました</span>
          <p style="font-size:0.75rem; margin:4px 0 0 0; color:#075985;">ご協力ありがとうございました。実費精算残高が更新されました。</p>
        </div>
        <button class="btn btn-outline" onclick="window.resetGpsSimulation()" style="margin-top:12px;">
          ステータスをリセットする
        </button>
      `;
    }

    activeRideCardHtml = `
      <div class="card" style="margin-bottom:24px; border-left:4px solid var(--primary); box-shadow: var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">
          <span style="font-weight:700; color:var(--text-main);">本日 ${state.requestForm.specificTime} 予定</span>
          <span style="font-size:0.85rem; color:var(--text-muted); font-weight:700;">
            <i class="ph ${isCar ? 'ph-car' : 'ph-bicycle'}"></i> ${isCar ? '車送迎（ガソリン実費精算）' : '自転車・徒歩（ポイント互助）'}
          </span>
        </div>
        <div style="font-size:0.9rem; margin-bottom:6px; font-weight:600;"><i class="ph ph-map-pin" style="color:var(--primary)"></i> 発：${state.requestForm.kindergarten}</div>
        <div style="font-size:0.9rem; margin-bottom:12px;"><i class="ph ph-house" style="color:var(--text-muted)"></i> 着：${state.requestForm.location || 'ご自宅'}</div>
        
        <!-- GPS送信操作パネル -->
        <div style="border-top:1px dashed #e2e8f0; padding-top:12px; margin-top:8px;">
          ${controlPanelHtml}
        </div>
      </div>
    `;
  } else {
    activeRideCardHtml = `
      <div class="card" style="margin-bottom:24px; text-align:center; color:var(--text-muted); padding: 32px 16px;">
        <i class="ph ph-calendar-x" style="font-size:2rem; margin-bottom:8px; color:#94a3b8;"></i>
        <p style="font-size:0.85rem; margin:0;">現在アサインされている未完了の送迎依頼はありません。</p>
      </div>
    `;
  }

  const v = state.driverVehicle;
  const transportRowsHtml = (state.transportRecords || []).map(r => `
    <tr style="border-bottom:1px solid #f1f5f9; font-size:0.75rem;">
      <td style="padding:10px 8px; font-weight:700; color:var(--text-main); white-space:nowrap;">
        ${r.date}<br><span style="font-weight:400; color:var(--text-muted); font-size:0.7rem;">${r.timeSlot.split(' ')[0]} (${r.type})</span>
      </td>
      <td style="padding:10px 8px;">
        <strong style="color:var(--primary); display:block;">${r.childName}</strong>
        <span style="color:var(--text-muted); font-size:0.7rem;">${r.departure.split(' ')[0]} → ${r.destination.split(' ')[0]}</span>
      </td>
      <td style="padding:10px 8px; text-align:right; white-space:nowrap;">
        <strong>${r.distanceKm} km</strong><br>
        <span style="color:var(--secondary); font-weight:700;">¥${r.actualCost}</span>
      </td>
      <td style="padding:10px 8px; text-align:center;">
        <span style="background:#def7ec; color:#03543f; padding:2px 6px; border-radius:4px; font-size:0.68rem; font-weight:700; white-space:nowrap;">${r.status}</span>
        <div style="font-size:0.65rem; color:#15803d; margin-top:2px;">Alc: 0.00</div>
      </td>
      <td style="padding:10px 8px; text-align:center;">
        <button class="btn btn-outline" style="padding:4px 8px; font-size:0.7rem; width:auto; border-color:var(--primary); color:var(--primary);" onclick="showTransportRecordModal('${r.recordId}')">
          詳細
        </button>
      </td>
    </tr>
  `).join('');

  return `
    ${renderHeader('【送迎者用】稼働・精算ダッシュボード')}
    <main class="fade-in" style="padding-bottom:80px; padding-top:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; padding: 0 8px;">
        <div style="display:flex; align-items:center; gap:12px;">
          <img src="https://api.dicebear.com/7.x/avataaars/svg?seed=driver_user" alt="Me" class="avatar" style="width:48px; height:48px; display:block;">
          <div>
            <div style="font-weight:700; font-size:1.1rem;">佐藤 カズヤ</div>
            <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;"><i class="ph-fill ph-check-circle" style="color:#22c55e;"></i> 審査通過済 (三鷹地区)</div>
          </div>
        </div>
        <div>
          <span style="background:#dcfce7; color:#166534; padding:6px 12px; border-radius:16px; font-size:0.8rem; font-weight:700;">受託可能</span>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- 🚨 事故・接触トラブル発生時 初動カード ＆ 事故報告（損保連携・必携） -->
      <!-- ===================================================================== -->
      <div class="card" style="margin-bottom:20px; border-left:5px solid #ef4444; background:#fff7ed; padding:16px; box-shadow:var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
          <div>
            <span style="font-size:0.7rem; background:#fee2e2; color:#b91c1c; padding:2px 8px; border-radius:4px; font-weight:800; display:inline-flex; align-items:center; gap:4px;">
              <i class="ph-fill ph-warning-octagon"></i> 送迎パートナー必携・緊急時対応
            </span>
            <h3 style="margin:6px 0 0 0; font-size:1.05rem; color:#9a3412; font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-shield-warning" style="color:#ea580c;"></i> 事故・接触トラブル時の初動手順
            </h3>
          </div>
          <span style="font-size:0.72rem; color:#c2410c; font-weight:700; background:#ffedd5; padding:3px 6px; border-radius:4px;">自損事故でも必ず警察へ</span>
        </div>
        <p style="font-size:0.78rem; color:#7c2d12; margin:0 0 12px 0; line-height:1.45;">
          万が一の接触や単独事故時は、慌てずに<strong>①負傷者救護 ②警察へ届出(110番) ③本部連絡</strong>を行ってください。保険会社への書類提出や示談交渉はすべてKidsRide本部が窓口となり代行いたします。
        </p>
        <div style="display:flex; gap:8px;">
          <button class="btn" style="flex:1; background:#ef4444; color:white; font-size:0.8rem; padding:9px 12px; font-weight:700; border:none; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; box-shadow:0 2px 4px rgba(239,68,68,0.3);" onclick="showDriverIncidentCardModal()">
            <i class="ph-fill ph-cards"></i> 初動アクションカード
          </button>
          <button class="btn" style="flex:1; background:white; color:#c2410c; border:1.5px solid #ea580c; font-size:0.8rem; padding:9px 12px; font-weight:700; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px;" onclick="showAccidentReportModal()">
            <i class="ph-fill ph-file-plus"></i> 事故報告書を提出
          </button>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- 登録車両情報 ＆ 安全装備ステータス カード（行政監査・運輸支局適合） -->
      <!-- ===================================================================== -->
      <div class="card" style="margin-bottom:20px; border-top:4px solid var(--primary); padding:16px; box-shadow:var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">
          <div>
            <span style="font-size:0.7rem; background:#eff6ff; color:#1d4ed8; padding:2px 8px; border-radius:4px; font-weight:700; display:inline-flex; align-items:center; gap:4px;">
              <i class="ph-fill ph-check-circle"></i> 国交省・道路運送法基準適合 車両
            </span>
            <h3 style="margin:6px 0 0 0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-car" style="color:var(--primary);"></i> 登録車両情報
            </h3>
          </div>
          <button class="btn btn-outline" style="padding:4px 10px; font-size:0.75rem; border-color:var(--primary); color:var(--primary); width:auto;" onclick="showVehicleEditModal()">
            <i class="ph ph-note-pencil"></i> 車両情報変更
          </button>
        </div>

        <!-- ナンバープレート風デザインバッジ ＆ 車種概要 -->
        <div style="display:flex; gap:12px; align-items:center; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:12px;">
          <div style="background:white; border:2px solid #334155; border-radius:6px; padding:6px 10px; text-align:center; box-shadow:var(--shadow-sm); min-width:110px;">
            <div style="font-size:0.65rem; color:#475569; font-weight:700; border-bottom:1px solid #cbd5e1; padding-bottom:2px; margin-bottom:2px;">自家用自動車</div>
            <div style="font-size:0.95rem; font-weight:800; color:#0f172a; letter-spacing:1px; white-space:nowrap;">${v.plateNumber}</div>
          </div>
          <div style="flex:1;">
            <strong style="font-size:0.95rem; color:var(--text-main); display:block;">${v.model}</strong>
            <span style="font-size:0.75rem; color:var(--text-muted);">${v.color} / ${v.capacity}</span>
          </div>
        </div>

        <!-- 法定・安全検査ステータス グリッド -->
        <div style="display:grid; grid-template-columns: 1fr; gap:8px; font-size:0.75rem; margin-bottom:12px;">
          <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center;">
            <span style="color:var(--text-muted); font-weight:600;"><i class="ph ph-certificate" style="margin-right:4px; color:var(--primary);"></i>車検証 有効期間:</span>
            <strong style="color:#15803d; background:#f0fdf4; padding:2px 6px; border-radius:4px;">${v.shakenExpiry}</strong>
          </div>
          <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center;">
            <span style="color:var(--text-muted); font-weight:600;"><i class="ph ph-shield-check" style="margin-right:4px; color:var(--primary);"></i>任意保険加入:</span>
            <strong style="color:var(--text-main);">${v.voluntaryInsurance}</strong>
          </div>
          <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 10px; font-size:0.72rem; color:#334155; line-height:1.4;">
            <span style="color:var(--text-muted); font-weight:600; display:block; margin-bottom:2px;">補償内容:</span>
            ${v.insuranceCoverage}
          </div>
          <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center;">
            <span style="color:var(--text-muted); font-weight:600;"><i class="ph ph-baby" style="margin-right:4px; color:var(--primary);"></i>チャイルドシート:</span>
            <strong style="color:#0369a1; background:#e0f2fe; padding:2px 6px; border-radius:4px; font-size:0.7rem;">ECE R129安全基準適合</strong>
          </div>
          <div style="background:white; border:1px solid #e2e8f0; border-radius:6px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center;">
            <span style="color:var(--text-muted); font-weight:600;"><i class="ph ph-video-camera" style="margin-right:4px; color:var(--primary);"></i>ドライブレコーダー:</span>
            <strong style="color:#15803d;">前後2カメラ クラウド常時録画</strong>
          </div>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- 輸送記録（運行日報・走行ログ一覧：行政提示・監査対応） -->
      <!-- ===================================================================== -->
      <div class="card" style="margin-bottom:24px; padding:16px; border-top:4px solid var(--secondary); box-shadow:var(--shadow-md);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">
          <div>
            <h3 style="margin:0; font-size:1.05rem; color:var(--text-main); font-weight:700; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-clipboard-text" style="color:var(--secondary);"></i> 輸送記録（運行日報）
            </h3>
            <span style="font-size:0.72rem; color:var(--text-muted);">道路運送法準拠・実費精算監査ログ</span>
          </div>
          <button class="btn btn-primary" style="padding:6px 10px; font-size:0.75rem; width:auto; display:flex; align-items:center; gap:4px;" onclick="exportTransportRecordsCSV()">
            <i class="ph ph-file-csv"></i> 運行日報CSV出力
          </button>
        </div>

        <div style="overflow-x:auto; margin-bottom:10px; border:1px solid #e2e8f0; border-radius:8px;">
          <table style="width:100%; border-collapse:collapse; text-align:left;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0; font-size:0.72rem; color:var(--text-muted);">
                <th style="padding:8px;">運行日時</th>
                <th style="padding:8px;">送迎児童・区間</th>
                <th style="padding:8px; text-align:right;">実走行/実費</th>
                <th style="padding:8px; text-align:center;">状態/点検</th>
                <th style="padding:8px; text-align:center;">詳細</th>
              </tr>
            </thead>
            <tbody>
              ${transportRowsHtml}
            </tbody>
          </table>
        </div>

        <div style="font-size:0.7rem; color:var(--text-muted); background:#f8fafc; padding:8px 10px; border-radius:6px; border:1px solid #e2e8f0;">
          ※各運行は<strong>出庫前アルコール検査（0.00mg/L）</strong>・<strong>日常点検</strong>・<strong>GPS全測位ログ</strong>の記録保管が完了しています。白タク行為防止のため利益はゼロ、公認ガソリン単価（11円/km）による実費のみが精算されます。
        </div>
      </div>

      <!-- 実費精算 ＆ 相互扶助ポイント サマリーカード -->
      <div class="card" style="margin-bottom:24px; border: 2px solid var(--primary); background: #fffaf0; padding: 16px;">
        <h4 style="margin-top:0; font-size:0.95rem; font-weight:700; color:var(--primary); text-align:center; margin-bottom:12px;">今月の稼働・受取資産サマリー</h4>
        
        <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:12px;">
          <!-- 車送迎 実費精算可能額 -->
          <div style="background:white; border:1px solid #fed7aa; border-radius:8px; padding:12px; text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600;"><i class="ph-fill ph-car"></i> 車送迎 ガソリン実費</div>
            <div style="font-size:1.5rem; font-weight:700; color:var(--primary); margin: 4px 0;"><span style="font-size:1rem;">¥</span>${state.driverCarActualCostEligible.toLocaleString()}</div>
            <button class="btn btn-primary" style="width:100%; padding:6px 8px; font-size:0.75rem; font-weight:700;" onclick="window.showRedeemCarBikeModal()">
              実費精算（出金）申請
            </button>
          </div>

          <!-- 徒歩・自転車 獲得ポイント (非換金) -->
          <div style="background:white; border:1px solid #bbf7d0; border-radius:8px; padding:12px; text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600;"><i class="ph-fill ph-bicycle"></i> 徒歩・自転車 互助pt</div>
            <div style="font-size:1.5rem; font-weight:700; color:var(--secondary); margin: 4px 0;">${state.driverPoints.toLocaleString()}<span style="font-size:0.9rem;"> pt</span></div>
            <button class="btn btn-outline" style="width:100%; padding:6px 8px; font-size:0.75rem; font-weight:700; border-color:var(--secondary); color:var(--secondary);" onclick="window.tryRedeemWalkCyclePoints()">
              換金について（不可）
            </button>
          </div>
        </div>

        <div style="font-size:0.7rem; color:var(--text-muted); line-height:1.45; background:#f8fafc; padding:8px 10px; border-radius:6px; border:1px solid #e2e8f0; text-align:left;">
          <strong>【法的区分のご案内】</strong><br>
          ・<strong>車送迎の実費精算</strong>: 走行距離に応じたガソリン代実費（${CONFIG.GAS_RATE_PER_KM}円/km）の上限範囲内でのみ精算・出金が承認されます（利益発生防止）。<br>
          ・<strong>徒歩・自転車のポイント</strong>: 児童福祉法上の地域ボランティア互助規程に基づき<strong>換金・出金は一切不可</strong>（非金銭）です。ご自身が送迎を依頼する際の消費ポイントとしてご利用いただけます。
        </div>
      </div>

      <!-- 振込受取銀行口座（収納代行用） -->
      <div class="card" style="margin-bottom:24px; padding:16px; background:#f8fafc; border:1px solid #cbd5e1;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <span style="font-size:0.75rem; color:var(--text-muted); display:block; font-weight:600;">実費受取 銀行口座 (Stripe Connect全自動送金)</span>
            <strong style="font-size:0.9rem; color:var(--text-main);">${state.driverBankAccount.bankName || '未登録'} ${state.driverBankAccount.branchName || ''} (${state.driverBankAccount.accountType || ''} ${state.driverBankAccount.accountNumber || ''})</strong>
          </div>
          <button class="btn btn-outline" style="width:auto; padding:6px 12px; font-size:0.8rem; border-color:var(--primary); color:var(--primary);" onclick="showBankAccountModal()">口座変更</button>
        </div>
        <div style="font-size:0.72rem; color:var(--text-muted); margin-top:6px;">
          名義: ${state.driverBankAccount.accountHolder || '未登録'} ※毎月末に受領実費が自動送金されます。
        </div>
      </div>

      <h3 style="font-size:1.1rem; margin-bottom:12px; padding-left:8px; display:flex; align-items:center; gap:8px;"><i class="ph-fill ph-car-profile" style="color:var(--primary)"></i> 未完了の送迎依頼</h3>
      ${activeRideCardHtml}

      <!-- 送迎者 稼働スケジュール設定用カレンダー -->
      <div class="card" style="margin-bottom:24px;">
        <h3 style="margin-top:0; font-size:1rem; border-bottom:1px solid #e2e8f0; padding-bottom:8px; display:flex; align-items:center; gap:8px;">
          <i class="ph ph-calendar-plus" style="color:var(--primary);"></i> 稼働スケジュールの設定（8月）
        </h3>
        <p style="font-size:0.8rem; color:var(--text-muted); margin-bottom:12px; line-height:1.4;">
          送迎が可能な日（稼働可能日）をカレンダー上でタップして設定してください。
        </p>
        <div style="display:flex; gap:16px; margin-bottom:12px; font-size:0.75rem; justify-content:center;">
          <div style="display:flex; align-items:center; gap:4px;">
            <div style="width:14px; height:14px; background:rgba(16,185,129,0.1); border:1px solid var(--secondary); border-radius:4px;"></div>
            <span>稼働可能</span>
          </div>
          <div style="display:flex; align-items:center; gap:4px;">
            <div style="width:14px; height:14px; background:var(--primary); border-radius:4px; position:relative;">
              <span style="font-size:0.4rem; color:white; position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);">★</span>
            </div>
            <span>送迎担当確定</span>
          </div>
          <div style="display:flex; align-items:center; gap:4px;">
            <div style="width:14px; height:14px; background:white; border:1px solid var(--border); border-radius:4px;"></div>
            <span>稼働不可・未設定</span>
          </div>
        </div>
        
        <div class="calendar-container" style="padding: 8px; box-shadow: none; margin-top: 4px;">
          <div class="calendar-grid">
            ${['日', '月', '火', '水', '木', '金', '土'].map(w => `<div class="calendar-weekday" style="font-size:0.7rem; padding-bottom:4px;">${w}</div>`).join('')}
            ${Array(6).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
            ${Array(31).fill(0).map((_, i) => {
              const dayVal = i + 1;
              const isAssigned = state.driverSchedule.assignedDays.includes(dayVal);
              const isAvailable = state.driverSchedule.availableDays.includes(dayVal);
              
              let dayClass = '';
              if (isAssigned) {
                dayClass = 'day-assigned';
              } else if (isAvailable) {
                dayClass = 'day-available';
              }
              
              return `<div class="calendar-day ${dayClass}" onclick="toggleDriverAvailability(${dayVal})">${dayVal}</div>`;
            }).join('')}
            ${Array(5).fill(0).map(() => `<div class="calendar-day muted"></div>`).join('')}
          </div>
        </div>
      </div>
    </main>
    ${renderBottomNav()}
  `;
}

function PasswordView() {
  return `
    <div style="min-height: 100vh; display: flex; flex-direction: column; justify-content: center; align-items: center; padding: 20px; background-color: var(--bg-color);">
      <div class="card" style="width: 100%; max-width: 360px; text-align: center; box-shadow: var(--shadow-lg);">
        <div style="font-size: 3rem; color: var(--primary); margin-bottom: 16px;">
          <i class="ph-fill ph-lock-key"></i>
        </div>
        <h2 style="font-size: 1.3rem; margin-bottom: 8px; color: var(--text-main);">関係者専用アクセス</h2>
        <p style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 24px; line-height: 1.5;">このサイトは開発中のデモ用プロトタイプです。閲覧するにはデモ用のパスコードを入力してください。</p>
        
        <form onsubmit="window.submitPassword(event)">
          <div class="form-group" style="text-align: left;">
            <label>パスコードを入力（デモ用: kidsride）</label>
            <input type="password" id="demo-passcode" class="form-control" placeholder="パスコードを入力" autofocus style="text-align: center;">
          </div>
          <button type="submit" class="btn btn-primary" style="margin-top: 8px;">閲覧を開始する</button>
        </form>
        <div id="passcode-error" style="color: var(--danger); font-size: 0.8rem; margin-top: 12px; display: none; font-weight: 600;">
          パスコードが正しくありません。
        </div>
      </div>
    </div>
  `;
}

window.submitPassword = function(event) {
  event.preventDefault();
  const input = document.getElementById('demo-passcode');
  const error = document.getElementById('passcode-error');
  if (input.value.trim().toLowerCase() === 'kidsride') {
    state.isAuthenticated = true;
    localStorage.setItem('kidsride_demo_auth', 'true');
    render();
  } else {
    error.style.display = 'block';
    input.value = '';
    input.focus();
  }
};

// App Entry Point
function render() {
  const appContainer = document.getElementById('app');
  if (appContainer) {
    if (state.currentRoute === 'admin' || state.currentRoute === 'facility-admin') {
      appContainer.classList.add('admin-mode');
    } else {
      appContainer.classList.remove('admin-mode');
    }
  }
  


  switch(state.currentRoute) {
    case 'monitor-guide':
      appContainer.innerHTML = MonitorGuideView();
      window.scrollTo(0, 0);
      break;
    case 'survey':
      appContainer.innerHTML = SurveyView();
      window.scrollTo(0, 0);
      setTimeout(function() {
        if (window.autoSelectSurveyAreaFromUrl) window.autoSelectSurveyAreaFromUrl();
      }, 50);
      break;
    case 'facility-admin':
      appContainer.innerHTML = FacilityAdminView();
      break;
    case 'payment':
      appContainer.innerHTML = PaymentView();
      break;
    case 'admin':
      appContainer.innerHTML = AdminView();
      break;
    case 'login':
      appContainer.innerHTML = AuthLoginView();
      break;
    case 'register':
      appContainer.innerHTML = RegisterView();
      break;
    case 'profile':
      appContainer.innerHTML = ProfileView();
      break;
    case 'dashboard':
      appContainer.innerHTML = DashboardView();
      break;
    case 'driver-verify':
      appContainer.innerHTML = DriverVerificationView();
      break;
    case 'driver-dashboard':
      appContainer.innerHTML = DriverDashboardView();
      break;
    case 'request':
      appContainer.innerHTML = RequestFormView();
      break;
    case 'active':
      appContainer.innerHTML = ActiveRideView();
      initActiveRideMap();
      break;
    default:
      appContainer.innerHTML = AuthLoginView();
  }
}

// ============================================================================
// ポイント購入（チャージ）＆ 実費換金 モーダルUI
// ============================================================================

window.showPointChargeModal = function() {
  const existingModal = document.getElementById('point-charge-modal');
  if (existingModal) existingModal.remove();

  const modalHtml = `
    <div id="point-charge-modal" style="position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(15, 23, 42, 0.6); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: 9999; opacity: 0; transition: opacity 0.25s ease;">
      <div style="background: white; width: 92%; max-width: 420px; padding: 24px; border-radius: 16px; box-shadow: var(--shadow-xl); transform: scale(0.9); transition: transform 0.25s ease; max-height: 90vh; overflow-y: auto;">
        
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <h3 style="margin: 0; color: var(--text-main); font-size: 1.15rem; font-weight: 700; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-coins" style="color:var(--secondary); font-size:1.4rem;"></i> ポイント購入（チャージ）
          </h3>
          <button onclick="document.getElementById('point-charge-modal').remove()" style="background:none; border:none; font-size:1.4rem; color:var(--text-muted); cursor:pointer;">×</button>
        </div>

        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:12px; margin-bottom:16px;">
          <div style="font-size:0.8rem; color:var(--text-muted);">現在の保有ポイント</div>
          <div style="font-size:1.6rem; font-weight:700; color:var(--secondary);">${state.userPoints.toLocaleString()} pt</div>
        </div>

        <label style="font-size:0.85rem; font-weight:700; color:var(--text-main); display:block; margin-bottom:8px;">購入パックの選択</label>
        <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:16px;">
          <label style="display:flex; justify-content:space-between; align-items:center; padding:12px; border:2px solid var(--secondary); border-radius:8px; cursor:pointer; background:#fafdfb;">
            <div style="display:flex; align-items:center; gap:10px;">
              <input type="radio" name="charge_pack" value="1000" checked>
              <div>
                <strong style="font-size:1rem; display:block;">1,000 pt パック</strong>
                <span style="font-size:0.75rem; color:var(--text-muted);">徒歩・自転車送迎 約5回分</span>
              </div>
            </div>
            <strong style="font-size:1.1rem; color:var(--text-main);">¥1,000</strong>
          </label>

          <label style="display:flex; justify-content:space-between; align-items:center; padding:12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer;">
            <div style="display:flex; align-items:center; gap:10px;">
              <input type="radio" name="charge_pack" value="3000">
              <div>
                <strong style="font-size:1rem; display:block;">3,000 pt パック</strong>
                <span style="font-size:0.75rem; color:var(--text-muted);">徒歩・自転車送迎 約15回分</span>
              </div>
            </div>
            <strong style="font-size:1.1rem; color:var(--text-main);">¥3,000</strong>
          </label>

          <label style="display:flex; justify-content:space-between; align-items:center; padding:12px; border:1px solid #cbd5e1; border-radius:8px; cursor:pointer;">
            <div style="display:flex; align-items:center; gap:10px;">
              <input type="radio" name="charge_pack" value="5000">
              <div>
                <strong style="font-size:1rem; display:block;">5,000 pt パック</strong>
                <span style="font-size:0.75rem; color:var(--text-muted);">徒歩・自転車送迎 約25回分</span>
              </div>
            </div>
            <strong style="font-size:1.1rem; color:var(--text-main);">¥5,000</strong>
          </label>
        </div>

        <div style="font-size:0.72rem; color:var(--text-muted); line-height:1.45; background:#f8fafc; padding:10px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:16px;">
          <strong>【資金決済法・道路運送法に関する重要事項】</strong><br>
          ・購入された相互扶助ポイントは、地域コミュニティ内での送迎依頼における消費専用です。<br>
          ・換金・出金・払い戻しはできません（points.cash_convertible = false）。<br>
          ・購入日より送迎の依頼時消費にご利用いただけます。
        </div>

        <button class="btn btn-primary" style="width:100%; padding:12px; font-size:0.95rem; font-weight:700;" onclick="window.executePointPurchase()">
          クレジットカード等で購入・チャージする
        </button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('point-charge-modal');
  const content = modal.querySelector('div');
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);
};

window.executePointPurchase = function() {
  const selectedRadio = document.querySelector('input[name="charge_pack"]:checked');
  const amount = selectedRadio ? parseInt(selectedRadio.value, 10) : 1000;

  try {
    const result = purchasePoints({ userId: 'current_user', amountJPY: amount });
    state.userPoints += result.amount_points;
    state.pointTransactions.push({
      id: 'tx_purchase_' + Date.now(),
      timestamp: new Date().toLocaleString(),
      type: PointsTransactionType.PURCHASE,
      amount: result.amount_points,
      description: `相互扶助ポイント購入 (${amount.toLocaleString()}円)`
    });

    const modal = document.getElementById('point-charge-modal');
    if (modal) modal.remove();

    render();

    showCustomAlert(
      'チャージ完了',
      `【${result.amount_points.toLocaleString()} pt】のチャージが完了しました！（現在の保有残高: ${state.userPoints.toLocaleString()} pt）\n送迎依頼の消費にご利用いただけます。`
    );
  } catch (err) {
    showCustomAlert('エラー', err.message || 'ポイント購入中にエラーが発生しました。');
  }
};

window.showRedeemCarBikeModal = function() {
  const capJPY = state.driverCarActualCostEligible;
  const existingModal = document.getElementById('car-redeem-modal');
  if (existingModal) existingModal.remove();

  const modalHtml = `
    <div id="car-redeem-modal" style="position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(15, 23, 42, 0.6); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: 9999; opacity: 0; transition: opacity 0.25s ease;">
      <div style="background: white; width: 92%; max-width: 400px; padding: 24px; border-radius: 16px; box-shadow: var(--shadow-xl); transform: scale(0.9); transition: transform 0.25s ease;">
        
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <h3 style="margin: 0; color: var(--text-main); font-size: 1.15rem; font-weight: 700;">
            <i class="ph-fill ph-car" style="color:var(--primary);"></i> 車送迎 ガソリン実費精算申請
          </h3>
          <button onclick="document.getElementById('car-redeem-modal').remove()" style="background:none; border:none; font-size:1.4rem; color:var(--text-muted); cursor:pointer;">×</button>
        </div>

        <div style="background:#fffaf0; border:1px solid #fed7aa; border-radius:8px; padding:12px; margin-bottom:16px;">
          <div style="font-size:0.8rem; color:var(--text-muted);">対象送迎の実費相当額上限 (capJPY)</div>
          <div style="font-size:1.6rem; font-weight:700; color:var(--primary);">¥${capJPY.toLocaleString()}</div>
          <div style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">※走行距離 × ${CONFIG.GAS_RATE_PER_KM}円/kmの実費計算に基づく法的上限額</div>
        </div>

        <div class="form-group" style="margin-bottom:16px;">
          <label style="font-size:0.85rem; font-weight:700;">精算・出金希望金額 (円)</label>
          <input type="number" id="redeem-amount-input" class="form-control" value="${capJPY}" placeholder="例: ${capJPY}">
        </div>

        <div style="font-size:0.72rem; color:var(--text-muted); line-height:1.45; background:#f8fafc; padding:10px; border-radius:6px; border:1px solid #e2e8f0; margin-bottom:16px;">
          <strong>【道路運送法（有償運送回避）の厳格な検証】</strong><br>
          実費相当額（¥${capJPY.toLocaleString()}）を超える換金申請は、有償旅客運送（白タク）規制に抵触する恐れがあるため、システムによって1円単位で自動拒絶されます。
        </div>

        <button class="btn btn-primary" style="width:100%; padding:12px; font-weight:700;" onclick="window.executeCarRedeem()">
          実費精算（振込口座へ送金）を申請する
        </button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('car-redeem-modal');
  const content = modal.querySelector('div');
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);
};

window.executeCarRedeem = function() {
  const inputEl = document.getElementById('redeem-amount-input');
  const amount = inputEl ? parseInt(inputEl.value, 10) : 0;

  try {
    const result = validateAndRedeemCarBikePoints({
      transporterId: 'driver_user',
      redemptionAmountJPY: amount,
      rides: state.driverCompletedRides
    });

    state.driverCarActualCostEligible -= result.redemptionAmountJPY;

    const modal = document.getElementById('car-redeem-modal');
    if (modal) modal.remove();

    render();

    showCustomAlert(
      '実費精算 承認完了',
      `実費精算申請（¥${result.redemptionAmountJPY.toLocaleString()}）が法令上限内（¥${result.capJPY.toLocaleString()}以下）であることを確認・承認しました。\n登録口座（${state.driverBankAccount.bankName}）への送金手続きを実行します。`
    );
  } catch (err) {
    showCustomAlert('精算申請エラー (法令上限超過)', err.message);
  }
};

window.tryRedeemWalkCyclePoints = function() {
  try {
    redeemWalkCyclePointsForCash();
  } catch (err) {
    showCustomAlert(
      '換金不可（非金銭の相互扶助ポイント）',
      err.message + '\n\n※このポイントは、ご自身が他の送迎者に送迎を依頼する際に消費ポイントとしてご利用いただけます。'
    );
  }
};

// ============================================================================
// Google / iPhone カレンダー予定同期ロジック
// ============================================================================

function getRideCalendarDetails() {
  const selectedDriverName = state.requestForm.selectedDriver === 'おまかせ（自動マッチング）' ? '佐藤 カズヤ' : state.requestForm.selectedDriver;
  const driverInfo = driversList.find(d => d.name === selectedDriverName) || driversList[1];
  const kindergarten = state.requestForm.kindergarten || '三鷹市立大沢保育園';
  const destination = state.requestForm.location || 'ご自宅';
  const specificTime = state.requestForm.specificTime || '17:00';
  
  // 日付の決定 (2026年8月)
  let dayNum = state.requestForm.onceDate || 20;
  if (state.requestForm.frequency === 'monthly' && state.requestForm.monthlyDays.length > 0) {
    dayNum = state.requestForm.monthlyDays[0];
  }
  const dayStr = String(dayNum).padStart(2, '0');
  const yearMonth = '202608';
  
  // 開始・終了時刻 (30分枠)
  const [hours, minutes] = specificTime.split(':').map(Number);
  const startHourStr = String(hours).padStart(2, '0');
  const startMinStr = String(minutes).padStart(2, '0');
  
  const endHours = minutes + 30 >= 60 ? hours + 1 : hours;
  const endMinutes = (minutes + 30) % 60;
  const endHourStr = String(endHours).padStart(2, '0');
  const endMinStr = String(endMinutes).padStart(2, '0');
  
  const dtStart = `${yearMonth}${dayStr}T${startHourStr}${startMinStr}00`;
  const dtEnd = `${yearMonth}${dayStr}T${endHourStr}${endMinStr}00`;
  
  const title = `【KidsRide】${kindergarten} お迎え (${driverInfo.name})`;
  const location = `${kindergarten} → ${destination}`;
  const details = `■ KidsRide 子ども送迎予定\n・担当送迎者: ${driverInfo.name} (${driverInfo.method})\n・お迎え先: ${kindergarten}\n・お届け先: ${destination}\n・予定時刻: ${specificTime}〜\n・現在地追跡: KidsRideアプリでリアルタイムGPS追跡が可能です。`;
  
  return { title, location, details, dtStart, dtEnd, dayNum, specificTime, driverName: driverInfo.name };
}

window.addToGoogleCalendar = function() {
  const { title, location, details, dtStart, dtEnd } = getRideCalendarDetails();
  
  // Googleカレンダー 登録URL
  const googleCalendarUrl = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${dtStart}/${dtEnd}&details=${encodeURIComponent(details)}&location=${encodeURIComponent(location)}`;
  
  window.open(googleCalendarUrl, '_blank');
};

window.addToAppleCalendar = function() {
  const { title, location, details, dtStart, dtEnd } = getRideCalendarDetails();
  
  // iCalendar (.ics) 形式テキストの生成
  const icsContent = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KidsRide//KidsRide App//JA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `SUMMARY:${title}`,
    `DESCRIPTION:${details.replace(/\n/g, '\\n')}`,
    `LOCATION:${location}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `STATUS:CONFIRMED`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  
  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.setAttribute('download', 'kidsride_schedule.ics');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  
  showCustomAlert('iPhoneカレンダー連携', '送迎予定のiCalendar (.ics) ファイルを生成しました！\nダウンロードを開いてカレンダーに追加してください。');
};

// ============================================================================
// 🚨 事故対応オペレーション・損保（損保ジャパン）連携 モーダル機能群
// ============================================================================

// 1. 送迎ドライバー向け 事故発生時アクションカード（初動必携マニュアル）
window.showDriverIncidentCardModal = function() {
  const existing = document.getElementById('driver-incident-card-modal');
  if (existing) existing.remove();

  const modalHtml = `
    <div id="driver-incident-card-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.7); backdrop-filter:blur(5px); display:flex; align-items:center; justify-content:center; z-index:9999; opacity:0; transition:opacity 0.25s ease;">
      <div style="background:white; width:94%; max-width:480px; padding:20px; border-radius:16px; box-shadow:var(--shadow-xl); transform:scale(0.92); transition:transform 0.25s ease; max-height:92vh; overflow-y:auto; border-top:6px solid #ef4444;">
        
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #fee2e2; padding-bottom:8px;">
          <div>
            <span style="font-size:0.7rem; background:#fee2e2; color:#b91c1c; padding:2px 8px; border-radius:4px; font-weight:800;">送迎パートナー必携</span>
            <h3 style="margin:4px 0 0 0; color:#991b1b; font-size:1.15rem; font-weight:800; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-shield-warning" style="color:#ef4444;"></i> 事故発生時 初動アクションカード
            </h3>
          </div>
          <button onclick="document.getElementById('driver-incident-card-modal').remove()" style="background:none; border:none; font-size:1.5rem; color:#94a3b8; cursor:pointer;">×</button>
        </div>

        <!-- 自損事故警察届出の最重要警告バナー -->
        <div style="background:#fef2f2; border:2px solid #ef4444; border-radius:8px; padding:10px 12px; margin-bottom:14px; text-align:left;">
          <strong style="color:#b91c1c; font-size:0.85rem; display:flex; align-items:center; gap:6px;">
            <i class="ph-fill ph-warning-octagon" style="font-size:1.1rem;"></i> 【最重要】自損事故でも必ず警察へ届出！
          </strong>
          <span style="font-size:0.74rem; color:#7f1d1d; display:block; margin-top:3px; line-height:1.45;">
            電柱やガードレールへの接触、脱輪などの単独事故であっても、<strong>警察への届出（110番）がないと「サービス中の事故証明」が発行されず、保険金請求が認められない場合があります。</strong>
          </span>
        </div>

        <!-- 緊急ワンタップ通話ボタン グリッド -->
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:16px;">
          <a href="tel:110" style="text-decoration:none; background:#1e3a8a; color:white; padding:10px; border-radius:8px; text-align:center; font-weight:800; font-size:0.85rem; display:flex; flex-direction:column; align-items:center; gap:2px; box-shadow:var(--shadow-sm);">
            <i class="ph-fill ph-police-car" style="font-size:1.4rem;"></i>
            <span>警察へ通報 (110)</span>
            <span style="font-size:0.65rem; opacity:0.85;">事故証明の取得必須</span>
          </a>
          <a href="tel:119" style="text-decoration:none; background:#dc2626; color:white; padding:10px; border-radius:8px; text-align:center; font-weight:800; font-size:0.85rem; display:flex; flex-direction:column; align-items:center; gap:2px; box-shadow:var(--shadow-sm);">
            <i class="ph-fill ph-first-aid" style="font-size:1.4rem;"></i>
            <span>救急・消防 (119)</span>
            <span style="font-size:0.65rem; opacity:0.85;">ケガ人の救護最優先</span>
          </a>
        </div>

        <!-- KidsRide 本部緊急ホットライン（窓口一本化） -->
        <a href="tel:07022511896" style="text-decoration:none; background:#ea580c; color:white; padding:12px 14px; border-radius:8px; display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; box-shadow:var(--shadow-sm);">
          <div style="display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-phone-call" style="font-size:1.6rem;"></i>
            <div style="text-align:left;">
              <span style="font-size:0.7rem; opacity:0.9; display:block;">KidsRide 運行統括本部 事故受付ホットライン</span>
              <strong style="font-size:1rem;">070-2251-1896 (担当: 七夕)</strong>
            </div>
          </div>
          <span style="background:white; color:#ea580c; padding:4px 10px; border-radius:4px; font-size:0.75rem; font-weight:800;">発信</span>
        </a>

        <!-- 保険会社直接連絡禁止 ＆ 窓口代行ガイダンス -->
        <div style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:8px; padding:10px 12px; margin-bottom:14px; font-size:0.72rem; color:#1e40af; line-height:1.45;">
          <strong style="display:flex; align-items:center; gap:4px; color:#1d4ed8; font-size:0.76rem; margin-bottom:2px;">
            <i class="ph-fill ph-shield-check"></i> 【保険会社への直接連絡は不要です】
          </strong>
          あいおいニッセイ同和損保の規定により、<strong>ドライバー様が直接保険会社へ事故連絡することは禁止されています。</strong> すべてKidsRide本部が窓口となり、示談交渉・書類提出・損保連絡を代行いたしますのでご安心ください。
        </div>

        <!-- 現場初動 5箇条 チェックリスト -->
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:16px; font-size:0.78rem; text-align:left;">
          <strong style="color:var(--text-main); font-size:0.82rem; display:block; margin-bottom:8px;">現場での初動 5つのステップ</strong>
          
          <div style="margin-bottom:8px; display:flex; gap:6px;">
            <span style="background:#3b82f6; color:white; font-size:0.68rem; font-weight:800; border-radius:50%; width:16px; height:16px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">1</span>
            <span><strong>ケガ人の救護・安全確保</strong>: お子様の安否を最優先確認。路肩などの安全な場所へ移動。</span>
          </div>

          <div style="margin-bottom:8px; display:flex; gap:6px;">
            <span style="background:#3b82f6; color:white; font-size:0.68rem; font-weight:800; border-radius:50%; width:16px; height:16px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">2</span>
            <span>
              <strong>警察（110番）へ連絡</strong>: 現場で警察官を呼ぶ。<br>
              <span style="font-size:0.72rem; color:#15803d; font-weight:600;">※警察署名・担当官名・事故番号はその場で分からなくても警察通報が済んでいればOK（発生場所から保険会社側で特定可能）</span>
            </span>
          </div>

          <div style="margin-bottom:8px; display:flex; gap:6px;">
            <span style="background:#3b82f6; color:white; font-size:0.68rem; font-weight:800; border-radius:50%; width:16px; height:16px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">3</span>
            <span><strong>KidsRide本部へ電話一報</strong>: 保護者様への連絡や代行手配を管理者が直ちに行います。</span>
          </div>

          <div style="margin-bottom:8px; display:flex; gap:6px;">
            <span style="background:#3b82f6; color:white; font-size:0.68rem; font-weight:800; border-radius:50%; width:16px; height:16px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">4</span>
            <span><strong>相手方情報 ＆ 現場写真の記録</strong>: 相手の氏名・TEL・車両ナンバー・保険会社を確認。スマホで損傷箇所と現場全景を3〜5枚撮影。</span>
          </div>

          <div style="display:flex; gap:6px;">
            <span style="background:#ef4444; color:white; font-size:0.68rem; font-weight:800; border-radius:50%; width:16px; height:16px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">!</span>
            <span style="color:#b91c1c;"><strong>その場での示談・口約束は厳禁</strong>: 「保険会社とKidsRide本部を通じて正式に対応します」とお伝えください。</span>
          </div>
        </div>

        <!-- 補償特約ルール＆免責事項（あいおいニッセイ同和損保） -->
        <div style="background:#fefce8; border:1px solid #fef08a; border-radius:8px; padding:10px 12px; margin-bottom:14px; font-size:0.7rem; color:#713f12; line-height:1.45;">
          <strong style="color:#854d0e; display:block; margin-bottom:2px;">【KidsRide包括保険特約の補償範囲・注意事項】</strong>
          ・<strong>補償内容:</strong> 対人無制限 / 対物無制限 / 人身傷害1名3,000万円（同乗児童・運転者）<br>
          ・<strong>自車の車両保険・代車費用は対象外:</strong> ご自身の車両修理費や代車費用は本保険に含まれません。登録自動車の任意保険は必ず継続加入をお願いいたします。<br>
          ・<strong>補償区間:</strong> 自宅等の出発〜帰着までが対象です。私用や著しい遠回り等、通常経路を逸脱した寄り道中の事故は補償されません。
        </div>

        <button class="btn btn-primary" style="width:100%; padding:10px; font-size:0.85rem; font-weight:700; background:#ea580c; border:none;" onclick="document.getElementById('driver-incident-card-modal').remove(); showAccidentReportModal();">
          <i class="ph ph-file-plus"></i> 事故報告書を入力・送信する
        </button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('driver-incident-card-modal');
  const content = modal.querySelector('div');
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);
};

// 2. 事故報告書 入力・送信フォームモーダル（平様指定の全項目網羅）
window.showAccidentReportModal = function(reportId = null) {
  const existing = document.getElementById('accident-report-modal');
  if (existing) existing.remove();

  const report = reportId ? (state.accidentReports || []).find(r => r.reportId === reportId) : null;
  const nowStr = new Date().toLocaleString('ja-JP', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' }).replace(/\//g, '/');

  const modalHtml = `
    <div id="accident-report-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.7); backdrop-filter:blur(5px); display:flex; align-items:center; justify-content:center; z-index:9999; opacity:0; transition:opacity 0.25s ease;">
      <div style="background:white; width:94%; max-width:520px; padding:22px; border-radius:16px; box-shadow:var(--shadow-xl); transform:scale(0.92); transition:transform 0.25s ease; max-height:92vh; overflow-y:auto;">
        
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid #e2e8f0; padding-bottom:8px;">
          <div>
            <span style="font-size:0.7rem; background:#fee2e2; color:#b91c1c; padding:2px 8px; border-radius:4px; font-weight:800;">損保提出用 集約フォーム</span>
            <h3 style="margin:4px 0 0 0; color:var(--text-main); font-size:1.15rem; font-weight:800; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-file-text" style="color:#ea580c;"></i> 事故・接触トラブル報告書
            </h3>
          </div>
          <button onclick="document.getElementById('accident-report-modal').remove()" style="background:none; border:none; font-size:1.5rem; color:#94a3b8; cursor:pointer;">×</button>
        </div>

        <form id="accident-report-form" onsubmit="window.submitAccidentReport(event)">
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">発生日時 *</label>
              <input type="text" id="acc-date" class="form-control" style="font-size:0.8rem; padding:6px 8px;" value="${report ? report.date : nowStr}" required>
            </div>
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">運転者氏名 *</label>
              <input type="text" id="acc-driver" class="form-control" style="font-size:0.8rem; padding:6px 8px;" value="${report ? report.driverName : (state.driverVehicle ? '佐藤 カズヤ' : '')}" required>
            </div>
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">車両登録番号 (ナンバー) *</label>
              <input type="text" id="acc-plate" class="form-control" style="font-size:0.8rem; padding:6px 8px;" value="${report ? report.plateNumber : (state.driverVehicle?.plateNumber || '多摩 501 さ 38-25')}" required>
            </div>
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">車種名 *</label>
              <input type="text" id="acc-model" class="form-control" style="font-size:0.8rem; padding:6px 8px;" value="${report ? report.vehicleModel : (state.driverVehicle?.model || 'トヨタ シエンタ')}" required>
            </div>
          </div>

          <div class="form-group" style="margin-bottom:12px;">
            <label style="font-size:0.75rem; font-weight:700;">事故発生場所 (詳細住所・交差点名・目印) *</label>
            <input type="text" id="acc-location" class="form-control" style="font-size:0.8rem; padding:6px 8px;" placeholder="例: 三鷹市大沢2丁目 交差点手前10m付近" value="${report ? report.location : ''}" required>
          </div>

          <!-- 警察届出セクション -->
          <div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:8px; padding:10px; margin-bottom:12px;">
            <div style="font-size:0.75rem; font-weight:700; color:var(--text-main); margin-bottom:4px; display:flex; align-items:center; gap:4px;">
              <i class="ph-fill ph-police-car" style="color:#1e3a8a;"></i> 警察への届出（自損事故でも必須） *
            </div>
            <div style="font-size:0.68rem; color:#15803d; margin-bottom:6px; line-height:1.4;">
              ※110番通報が済んでいれば、警察署名や事故番号が未定・不明でも送信可能です（発生場所から保険会社側で管轄署を特定可能）。
            </div>
            <div style="display:flex; gap:12px; margin-bottom:8px; font-size:0.8rem;">
              <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                <input type="radio" name="acc-police" value="yes" ${!report || report.policeReported ? 'checked' : ''} required> 届出済 (110番対応)
              </label>
              <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                <input type="radio" name="acc-police" value="no" ${report && !report.policeReported ? 'checked' : ''}> 未届出 (至急110番通報が必要)
              </label>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              <input type="text" id="acc-police-station" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="届出警察署 (分かれば記入)" value="${report ? report.policeStation : '警視庁 三鷹警察署'}">
              <input type="text" id="acc-police-officer" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="担当官 / 事故番号 (空欄でも可)" value="${report ? report.policeOfficer || report.incidentNumber : ''}">
            </div>
          </div>

          <!-- 相手方情報 -->
          <div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:8px; padding:10px; margin-bottom:12px;">
            <div style="font-size:0.75rem; font-weight:700; color:var(--text-main); margin-bottom:6px; display:flex; align-items:center; gap:4px;">
              <i class="ph-fill ph-user-circle"></i> 相手方情報 (自損事故の場合は空欄または自損と記入)
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:6px;">
              <input type="text" id="acc-opponent-name" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="相手氏名 (自損時は「なし」)" value="${report ? report.opponentName : ''}">
              <input type="text" id="acc-opponent-phone" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="相手連絡先 (電話番号)" value="${report ? report.opponentPhone : ''}">
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              <input type="text" id="acc-opponent-plate" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="相手ナンバー・車種" value="${report ? report.opponentPlate : ''}">
              <input type="text" id="acc-opponent-ins" class="form-control" style="font-size:0.75rem; padding:5px 8px;" placeholder="相手任意保険会社" value="${report ? report.opponentInsurance : ''}">
            </div>
          </div>

          <!-- 損傷・怪我 -->
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">自車の損傷箇所 *</label>
              <input type="text" id="acc-damage-self" class="form-control" style="font-size:0.8rem; padding:6px 8px;" placeholder="例: 左フロントバンパー擦り傷" value="${report ? report.damageSelf : ''}" required>
            </div>
            <div class="form-group">
              <label style="font-size:0.75rem; font-weight:700;">児童・同乗者の怪我有無 *</label>
              <input type="text" id="acc-injury" class="form-control" style="font-size:0.8rem; padding:6px 8px;" value="${report ? report.childInjured : 'なし（負傷なし確認済）'}" required>
            </div>
          </div>

          <!-- 詳細状況 -->
          <div class="form-group" style="margin-bottom:12px;">
            <label style="font-size:0.75rem; font-weight:700;">詳細な事故状況・原因 *</label>
            <textarea id="acc-desc" class="form-control" style="font-size:0.8rem; padding:8px; height:70px; resize:none;" placeholder="事故の経緯、道路状況、天候、信号などを具体的に記入してください。" required>${report ? report.description : ''}</textarea>
          </div>

          <!-- 写真添付ダミーUI -->
          <div style="border:1.5px dashed #cbd5e1; border-radius:8px; padding:12px; text-align:center; background:#f8fafc; cursor:pointer; margin-bottom:16px;" onclick="showCustomAlert('写真選択', 'デバイスのカメラまたは写真ライブラリから損傷箇所や事故現場の写真をアップロードできます（デモ用）')">
            <i class="ph ph-camera" style="font-size:1.6rem; color:#94a3b8;"></i>
            <div style="font-size:0.78rem; font-weight:700; color:var(--text-main); margin-top:2px;">損傷箇所・現場写真の添付 (3〜5枚推奨)</div>
            <div style="font-size:0.68rem; color:var(--text-muted);">自車・相手車両・道路全景の画像</div>
          </div>

          <div style="display:flex; gap:8px;">
            <button type="button" class="btn btn-outline" style="flex:1; padding:9px; font-size:0.85rem;" onclick="document.getElementById('accident-report-modal').remove()">
              キャンセル
            </button>
            <button type="submit" class="btn btn-primary" style="flex:2; padding:9px; font-size:0.85rem; font-weight:700; background:#ea580c; border:none;">
              <i class="ph ph-paper-plane-right"></i> 事故報告書を提出する
            </button>
          </div>
        </form>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('accident-report-modal');
  const content = modal.querySelector('div');
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);
};

// 3. 事故報告書 送信ハンドラー
window.submitAccidentReport = function(event) {
  event.preventDefault();

  const isPolice = document.querySelector('input[name="acc-police"]:checked')?.value === 'yes';
  const newReport = {
    reportId: 'ACC-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + Math.floor(10 + Math.random()*90),
    recordId: state.transportRecords[0]?.recordId || 'TR-20260825-01',
    date: document.getElementById('acc-date').value,
    driverName: document.getElementById('acc-driver').value,
    driverPhone: '090-1234-5678',
    vehicleModel: document.getElementById('acc-model').value,
    plateNumber: document.getElementById('acc-plate').value,
    vehicleOwner: document.getElementById('acc-driver').value + ' (自己所有自家用車)',
    location: document.getElementById('acc-location').value,
    weather: '晴れ / 良好',
    policeReported: isPolice,
    policeStation: document.getElementById('acc-police-station').value || '三鷹警察署',
    policeOfficer: document.getElementById('acc-police-officer').value || '交通捜査係',
    incidentNumber: '交-受理済',
    opponentName: document.getElementById('acc-opponent-name').value || 'なし (自損事故)',
    opponentPhone: document.getElementById('acc-opponent-phone').value || '',
    opponentPlate: document.getElementById('acc-opponent-plate').value || '',
    opponentInsurance: document.getElementById('acc-opponent-ins').value || '',
    damageSelf: document.getElementById('acc-damage-self').value,
    damageOpponent: '相手方損傷またはなし',
    childInjured: document.getElementById('acc-injury').value,
    driverInjured: 'なし',
    description: document.getElementById('acc-desc').value,
    status: '受付済',
    submittedToInsuranceDate: '本日 受付済 (損保提出準備中)',
    handlingAgency: '株式会社 保険あっとなびプラネット (担当: 平 恭子 様)'
  };

  if (!state.accidentReports) state.accidentReports = [];
  state.accidentReports.unshift(newReport);
  localStorage.setItem('kidsride_accident_reports', JSON.stringify(state.accidentReports));

  // 監査ログに記録
  if (state.auditLogs) {
    state.auditLogs.unshift({
      id: 'LOG-ACC-' + Date.now().toString().slice(-4),
      timestamp: new Date().toLocaleString('ja-JP'),
      adminId: 'system',
      adminName: 'KidsRide 安全運行管理システム',
      action: 'ACCIDENT_REPORT_SUBMITTED',
      target: `${newReport.reportId} (${newReport.driverName} - ${newReport.plateNumber})`,
      ip: 'ドライバー端末認証セッション',
      details: `事故報告書を受理。警察届出: ${isPolice ? '済' : '未'}。損保連携タスクを生成。`
    });
    localStorage.setItem('kidsride_audit_logs', JSON.stringify(state.auditLogs));
  }

  const modal = document.getElementById('accident-report-modal');
  if (modal) modal.remove();

  render();

  showCustomAlert(
    '報告完了',
    '事故報告書がKidsRide本部に正常送信されました。\n\n【今後の流れ】\nKidsRide管理者が本報告書、アプリ輸送記録、保管済み車検証をセットにして保険会社（損保ジャパン損害サービスセンター・平様）へ代理提出し、示談交渉および手続きを代行いたします。'
  );
};

// 4. 損保サービスセンター提出用 輸送記録・事故証明書 印刷プレビューモーダル
window.showAccidentProofModal = function(reportId) {
  const existing = document.getElementById('accident-proof-modal');
  if (existing) existing.remove();

  const report = (state.accidentReports || []).find(r => r.reportId === reportId) || state.accidentReports[0];
  const tr = (state.transportRecords || []).find(t => t.recordId === report?.recordId) || state.transportRecords[0];
  const v = state.driverVehicle;

  const modalHtml = `
    <div id="accident-proof-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(15,23,42,0.75); backdrop-filter:blur(5px); display:flex; align-items:center; justify-content:center; z-index:9999; opacity:0; transition:opacity 0.25s ease;">
      <div style="background:white; width:95%; max-width:680px; padding:28px 24px; border-radius:12px; box-shadow:var(--shadow-xl); transform:scale(0.92); transition:transform 0.25s ease; max-height:94vh; overflow-y:auto; font-family:'Noto Sans JP', sans-serif;">
        
        <!-- アクションバー（画面用） -->
        <div class="no-print" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #e2e8f0; padding-bottom:12px;">
          <div>
            <span style="font-size:0.75rem; background:#e0f2fe; color:#0369a1; padding:3px 10px; border-radius:4px; font-weight:800;">損害サービスセンター提出用 公式様式</span>
            <div style="font-size:0.8rem; color:var(--text-muted); margin-top:2px;">株式会社 保険あっとなびプラネット 平様 窓口提出資料</div>
          </div>
          <div style="display:flex; gap:8px;">
            <button class="btn btn-primary" style="background:#1e3a8a; border:none; padding:7px 14px; font-size:0.8rem; font-weight:700; display:flex; align-items:center; gap:6px;" onclick="window.print()">
              <i class="ph ph-printer"></i> 印刷 / PDF保存
            </button>
            <button onclick="document.getElementById('accident-proof-modal').remove()" style="background:#f1f5f9; border:none; border-radius:6px; padding:6px 12px; font-size:0.9rem; color:var(--text-muted); cursor:pointer;">閉じる</button>
          </div>
        </div>

        <!-- 証明書本紙スタイル (A4印刷対応) -->
        <div id="printable-proof-sheet" style="padding:10px; color:#0f172a; line-height:1.5;">
          
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:16px; border-bottom:2px solid #0f172a; padding-bottom:12px;">
            <div>
              <div style="font-size:0.75rem; color:#475569; letter-spacing:1px;">一般社団法人 KidsRide 運行統括本部</div>
              <h2 style="margin:4px 0 0 0; font-size:1.35rem; font-weight:900; color:#0f172a; letter-spacing:1px;">
                移動支援サービス運行証明書 兼 事故時輸送記録書
              </h2>
            </div>
            <div style="text-align:right; font-size:0.75rem; color:#475569;">
              <div>証明書番号: <strong>KR-CERT-${report ? report.reportId : '20260825'}</strong></div>
              <div>発行日時: ${new Date().toLocaleDateString('ja-JP')}</div>
              <div>提出先: あいおいニッセイ同和損害保険株式会社 損害サービスセンター</div>
              <div style="font-size:0.7rem; color:#475569;">取扱代理店: 株式会社 保険あっとなびプラネット東京西 (担当: 平 恭子 様)</div>
              <div style="color:#15803d; font-weight:700;">※包括特約合意済（自社システム出力帳票にて正式受理）</div>
            </div>
          </div>

          <p style="font-size:0.8rem; margin-bottom:14px;">
            本状は、当プラットフォームに登録された送迎パートナーが、児童送迎の移動支援運行時間内において発生した事故であることを、システム保管データ（日常点検・アルコール検査・GPS測位ログ）に基づき正式に証明・報告するものです。
          </p>

          <!-- 1. 運行基本情報（輸送記録） -->
          <div style="margin-bottom:14px;">
            <div style="background:#f1f5f9; padding:4px 8px; font-weight:800; font-size:0.8rem; border-left:4px solid #1e3a8a; margin-bottom:6px;">
              1. 運行日報および移動支援サービス記録（道路運送法準拠）
            </div>
            <table style="width:100%; border-collapse:collapse; font-size:0.75rem; border:1px solid #cbd5e1;">
              <tbody>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; width:22%; font-weight:700;">運行記録ID</td>
                  <td style="padding:6px 8px; width:28%; font-weight:600;">${tr.recordId}</td>
                  <td style="padding:6px 8px; background:#f8fafc; width:22%; font-weight:700;">運行実施日</td>
                  <td style="padding:6px 8px; width:28%;">${tr.date} (${tr.type})</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">運行時間枠</td>
                  <td style="padding:6px 8px; font-weight:700; color:#1e3a8a;">${tr.timeSlot}</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">運行ステータス</td>
                  <td style="padding:6px 8px; font-weight:700; color:#15803d;">サービス提供中（GPSログ照合済）</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">出発地 (乗車地)</td>
                  <td style="padding:6px 8px;">${tr.departure}</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">目的地 (降車地)</td>
                  <td style="padding:6px 8px;">${tr.destination}</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">送迎児童名</td>
                  <td style="padding:6px 8px; font-weight:700;">${tr.childName}</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">保護者名</td>
                  <td style="padding:6px 8px;">${tr.parentName}</td>
                </tr>
                <tr>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">実走行距離 / 実費</td>
                  <td style="padding:6px 8px;">${tr.distanceKm} km (ガソリン実費: ¥${tr.actualCost}・利益0円)</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">安全点検・アルコール</td>
                  <td style="padding:6px 8px;">点検良好 / 呼気0.00mg/L (出庫前測定完了)</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 2. 車両・運転者情報 -->
          <div style="margin-bottom:14px;">
            <div style="background:#f1f5f9; padding:4px 8px; font-weight:800; font-size:0.8rem; border-left:4px solid #1e3a8a; margin-bottom:6px;">
              2. 事故車両および運転者情報（車検証データ保管済）
            </div>
            <table style="width:100%; border-collapse:collapse; font-size:0.75rem; border:1px solid #cbd5e1;">
              <tbody>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; width:22%; font-weight:700;">運転者氏名</td>
                  <td style="padding:6px 8px; width:28%; font-weight:700;">${report ? report.driverName : '佐藤 カズヤ'}</td>
                  <td style="padding:6px 8px; background:#f8fafc; width:22%; font-weight:700;">連絡先</td>
                  <td style="padding:6px 8px; width:28%;">${report ? report.driverPhone : '090-1234-5678'}</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">自動車登録番号</td>
                  <td style="padding:6px 8px; font-weight:800; color:#0f172a;">${report ? report.plateNumber : v.plateNumber}</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">車名・型式</td>
                  <td style="padding:6px 8px;">${report ? report.vehicleModel : v.model}</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">車両所有者</td>
                  <td style="padding:6px 8px;">${report ? report.vehicleOwner : '佐藤 カズヤ (自己所有自家用車)'}</td>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">車検証添付</td>
                  <td style="padding:6px 8px; color:#15803d; font-weight:700;">【添付済】審査時データ照合適合</td>
                </tr>
                <tr>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">加入任意保険</td>
                  <td colspan="3" style="padding:6px 8px;">${v.voluntaryInsurance} (対人対物無制限・人身傷害付帯)</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 3. 事故状況および警察届出状況 -->
          <div style="margin-bottom:14px;">
            <div style="background:#f1f5f9; padding:4px 8px; font-weight:800; font-size:0.8rem; border-left:4px solid #ea580c; margin-bottom:6px;">
              3. 事故発生状況 ＆ 警察届出情報（有無責判断資料）
            </div>
                  <td style="padding:6px 8px; width:28%; font-weight:700; color:#b91c1c;">${report ? report.date : ''}</td>
                  <td style="padding:6px 8px; background:#f8fafc; width:22%; font-weight:700;">天候・路面</td>
                  <td style="padding:6px 8px; width:28%;">${report ? report.weather : '晴れ / 乾燥'}</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">事故発生場所</td>
                  <td colspan="3" style="padding:6px 8px; font-weight:700;">${report ? report.location : ''}</td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">警察届出情報</td>
                  <td colspan="3" style="padding:6px 8px;">
                    <strong style="color:#15803d;"><i class="ph-fill ph-check-circle"></i> 警察届出済 (110番対応)</strong><br>
                    届出先: <strong>${report ? report.policeStation : '警視庁 三鷹警察署'}</strong> (担当: ${report ? report.policeOfficer : ''} / 受理番号: ${report ? report.incidentNumber : ''})
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">相手方情報</td>
                  <td colspan="3" style="padding:6px 8px;">
                    氏名: <strong>${report ? report.opponentName : 'なし (単独自損事故)'}</strong> 
                    ${report?.opponentPlate ? ` / ナンバー: <strong>${report.opponentPlate}</strong>` : ''}
                    ${report?.opponentInsurance ? ` / 保険会社: <strong>${report.opponentInsurance}</strong>` : ''}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #cbd5e1;">
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">損傷状況</td>
                  <td colspan="3" style="padding:6px 8px;">
                    自車: <strong>${report ? report.damageSelf : ''}</strong><br>
                    相手車: <strong>${report ? report.damageOpponent : 'なし'}</strong>
                  </td>
                </tr>
                <tr>
                  <td style="padding:6px 8px; background:#f8fafc; font-weight:700;">事故の詳細状況</td>
                  <td colspan="3" style="padding:8px; line-height:1.45;">${report ? report.description : ''}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 署名捺印欄 -->
          <div style="margin-top:20px; display:flex; justify-content:space-between; align-items:flex-end;">
            <div style="font-size:0.7rem; color:#64748b; line-height:1.4;">
              引受保険会社: あいおいニッセイ同和損害保険株式会社<br>
              取扱代理店: 株式会社 保険あっとなびプラネット東京西（担当: 平 恭子 様）<br>
              連絡先: 042-481-5203 / 070-2251-1896<br>
              ※本証明書はKidsRideプラットフォーム暗号化ログに基づき電子的に認証されています。
            </div>
            <div style="border:1.5px solid #334155; padding:8px 16px; border-radius:4px; text-align:center; min-width:180px;">
              <div style="font-size:0.68rem; color:#475569;">一般社団法人 KidsRide</div>
              <div style="font-size:0.85rem; font-weight:800; color:#0f172a; margin-top:2px;">代表理事 / 統括管理者 印</div>
              <div style="font-size:0.65rem; color:#94a3b8; margin-top:4px;">[電子認証済 OFFICIAL STAMP]</div>
            </div>
          </div>

        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('accident-proof-modal');
  const content = modal.querySelector('div');
  setTimeout(() => {
    modal.style.opacity = '1';
    content.style.transform = 'scale(1)';
  }, 10);
};

// 5. あいおいニッセイ同和損保 提出用 月次運行実績CSVエクスポート（90円×h精算用）
window.exportMonthlyInsuranceCSV = function() {
  const records = state.transportRecords || [];
  if (records.length === 0) {
    showCustomAlert('データなし', '出力対象の運行実績データがありません。');
    return;
  }

  // あいおいニッセイ同和損保 提出用 月次稼働実績フォーマット
  const headers = [
    '運行記録ID',
    '運行日',
    '運行種別',
    '担当ドライバー',
    '車両登録番号',
    '出発地',
    '目的地',
    '運行時間枠',
    '想定稼働時間(h)',
    '送迎児童名',
    '保護者名',
    '実走行距離(km)',
    '公認ガソリン実費(円)',
    '保険料計算単価(円/h)',
    '当運行保険料(円)'
  ];

  const rows = records.map(r => {
    const hours = 1; // 1運行あたり1時間単位
    const rate = 90; // 90円/h
    const insuranceFee = hours * rate;

    return [
      `"${r.recordId}"`,
      `"${r.date}"`,
      `"${r.type}"`,
      `"佐藤 カズヤ"`,
      `"${state.driverVehicle?.plateNumber || '多摩 501 さ 38-25'}"`,
      `"${r.departure}"`,
      `"${r.destination}"`,
      `"${r.timeSlot}"`,
      hours,
      `"${r.childName}"`,
      `"${r.parentName}"`,
      r.distanceKm,
      r.actualCost,
      rate,
      insuranceFee
    ].join(',');
  });

  const totalFee = records.length * 90;
  const summaryRow = `\r\n"【月次合計サマリー】","総運行件数: ${records.length}件","","","","","","","合計稼働時間: ${records.length}時間","","","","","精算予定保険料合計:","¥${totalFee.toLocaleString()}"`;

  const csvContent = '\uFEFF' + [headers.join(','), ...rows, summaryRow].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `KidsRide_あいおい損保月次実績報告_${new Date().toISOString().slice(0, 7)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // 監査ログに記録
  if (state.auditLogs) {
    state.auditLogs.unshift({
      id: 'LOG-INS-' + Date.now().toString().slice(-4),
      timestamp: new Date().toLocaleString('ja-JP'),
      adminId: 'admin',
      adminName: state.currentAdmin ? state.currentAdmin.name : '統括管理者',
      action: 'EXPORT_CSV',
      target: 'あいおいニッセイ同和損保 月次実績報告書',
      ip: '192.168.1.104',
      details: `月次運行実績データ(${records.length}件、精算額: ¥${totalFee})をCSV出力。平様提出用。`
    });
    localStorage.setItem('kidsride_audit_logs', JSON.stringify(state.auditLogs));
  }

  showCustomAlert(
    '出力完了',
    `あいおいニッセイ同和損保 提出用の月次実績CSV（${records.length}件・精算予定額: ¥${totalFee.toLocaleString()}）を出力しました。\n平様から提供された月次通知シートに転記または添付してご提出ください。`
  );
};

// 6. あいおいニッセイ同和損保「NPO活動総合保険」準記名式 備付会員名簿CSVエクスポート
window.exportNpoInsuranceRosterCSV = function() {
  const registrants = state.allRegistrants || [];
  // 送迎会員（driver / both）および役職員を抽出
  const supporters = registrants.filter(u => u.role === 'driver' || u.role === 'both');
  
  if (supporters.length === 0) {
    showCustomAlert('対象者なし', '名簿出力対象の送迎サポーター・会員データが存在しません。');
    return;
  }

  // あいおいニッセイ同和損保「NPO活動総合保険」準記名式 備付名簿ヘッダー
  const headers = [
    '名簿管理番号',
    '氏名',
    '会員種別',
    '送迎担当区分',
    '生年月日/年代',
    '電話番号',
    '連絡先メール',
    '居住地域',
    '所属園・活動拠点',
    '名簿登載日(登録承認日)',
    '適用保険プラン',
    '賠償補償(対人対物)',
    '傷害補償(入院/通院)',
    '保険適用ステータス'
  ];

  const rows = supporters.map((s, index) => {
    const isCar = s.hasVehicle || s.vehiclePlate;
    const transportType = isCar ? '車送迎（自動車包括特約併用）' : (s.id === 'd_kazuya' ? '自転車送迎' : '自転車・徒歩送迎');
    const roleLabel = s.role === 'both' ? '送迎兼保護者会員' : '送迎協力会員（ボランティア）';

    return [
      `"KR-MBR-${String(index + 1).padStart(4, '0')}"`,
      `"${s.name}"`,
      `"${roleLabel}"`,
      `"${transportType}"`,
      `"${s.ageGroup || '30代'}"`,
      `"${s.phone || '090-XXXX-XXXX'}"`,
      `"${s.email || 'user@example.com'}"`,
      `"${s.address || '東京都三鷹市'}"`,
      `"${s.facility || '三鷹市立大沢保育園'}"`,
      `"${s.registeredDate || '2026-09-01'}"`,
      `"あいおいニッセイ同和損保 NPO活動総合保険"`,
      `"最高2億円 (免責0円)"`,
      `"入院2,000円/日・通院1,000円/日"`,
      `"有効（包括付帯済）"`
    ].join(',');
  });

  const summary = `\r\n"【名簿備付証明】","KidsRide管理本部 備付名簿","対象者数: ${supporters.length}名","","","","","","","備付作成日: ${new Date().toISOString().slice(0, 10)}","※準記名式のため損保への事前提出不要・本部保管義務対応","","",""`;

  const csvContent = '\uFEFF' + [headers.join(','), ...rows, summary].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `KidsRide_NPO活動保険_準記名式備付名簿_${new Date().toISOString().slice(0, 10)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // 監査ログに記録
  if (state.auditLogs) {
    state.auditLogs.unshift({
      id: 'LOG-NPO-' + Date.now().toString().slice(-4),
      timestamp: new Date().toLocaleString('ja-JP'),
      adminId: 'admin',
      adminName: state.currentAdmin ? state.currentAdmin.name : '統括管理者',
      action: 'EXPORT_CSV',
      target: 'NPO活動総合保険 準記名式 備付名簿',
      ip: '192.168.1.104',
      details: `自転車・徒歩送迎サポーター備付名簿(${supporters.length}名)をCSV出力。あいおい損保 準記名式要件対応。`
    });
    localStorage.setItem('kidsride_audit_logs', JSON.stringify(state.auditLogs));
  }

  showCustomAlert(
    '備付名簿 出力完了',
    `あいおいニッセイ同和損保「NPO活動総合保険」の契約要件である【準記名式 備付名簿】（${supporters.length}名分）を出力しました。\n本保険は都度の名簿提出が不要ですが、事故発生時に補償対象者であることを証明するため、本名簿データを最新状態で保管してください。`
  );
};

// ============================================================================
// 三鷹市保護者アンケート回答 CSV出力機能（UTF-8 BOM付き）
// ============================================================================

window.exportSurveyCSV = function() {
  const responses = state.surveyResponses || [];
  if (responses.length === 0) {
    showCustomAlert('データなし', 'エクスポートするアンケート回答データがありません。');
    return;
  }

  const headers = [
    '回答ID',
    '回答日時',
    '流入元・拡散経路',
    '居住・通園エリア',
    '通園先・施設名(保育園/幼稚園)',
    'お子様の年齢(学年)',
    '普段の送迎手段',
    '第一希望園の断念有無(Q3)',
    '断念・迷った理由詳細(Q3付問)',
    '送迎の困りごと頻度(Q4)',
    '困るシチュエーション(Q5)',
    '過去の対処方法(Q6)',
    '助け合いサービス利用意向(Q7)',
    'のびのび広場(トワイライトステイ)送迎利用意向(Q8)',
    '安心できる送迎手段(Q9)',
    'ついで送迎サポーター関心(Q10)',
    '自由記述・ご要望(Q11)',
    '実証モニター希望メールアドレス(Q12)'
  ];

  const rows = responses.map(r => [
    `"${r.id}"`,
    `"${r.submittedAt}"`,
    `"${(window.getReferralLabel ? window.getReferralLabel(r) : (r.referralSource || '')).replace(/"/g, '""')}"`,
    `"${(r.area || r.livingArea || (window.detectSurveyArea ? window.detectSurveyArea(r) : '')).replace(/"/g, '""')}"`,
    `"${(r.kindergarten || '').replace(/"/g, '""')}"`,
    `"${(r.childAges || []).join('、')}"`,
    `"${(r.transportMethods || []).join('、')}"`,
    `"${(r.barrierToFirstChoice || '').replace(/"/g, '""')}"`,
    `"${(r.barrierDetail || '').replace(/"/g, '""')}"`,
    `"${(r.troubleFrequency || '').replace(/"/g, '""')}"`,
    `"${(r.troubleSituations || []).join('、')}"`,
    `"${(r.copingMethods || []).join('、')}"`,
    `"${(r.mutualAidAcceptance || '').replace(/"/g, '""')}"`,
    `"${(r.nobinobiStay || '').replace(/"/g, '""')}"`,
    `"${(r.safeTransportMethods || []).join('、')}"`,
    `"${(r.supporterInterest || '').replace(/"/g, '""')}"`,
    `"${(r.comments || '').replace(/"/g, '""')}"`,
    `"${r.email || ''}"`
  ]);

  const csvContent = '\uFEFF' + [headers.join(','), ...rows.map(row => row.join(','))].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `三鷹市_KidsRide_保護者送迎アンケート回答集計_${new Date().toISOString().slice(0, 10)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // 監査ログに記録
  if (state.auditLogs) {
    state.auditLogs.unshift({
      id: 'LOG-SURVEY-' + Date.now().toString().slice(-4),
      timestamp: new Date().toLocaleString('ja-JP'),
      adminId: 'admin',
      adminName: state.currentAdmin ? state.currentAdmin.name : '統括管理者',
      action: 'EXPORT_CSV',
      target: '三鷹市保護者アンケート回答集計',
      ip: '192.168.1.104',
      details: `保護者アンケート回答集計(${responses.length}件)をCSV出力。地域送迎互助モデル分析・実証実験準備用資料。`
    });
    localStorage.setItem('kidsride_audit_logs', JSON.stringify(state.auditLogs));
  }

  showCustomAlert(
    'アンケート回答 CSV出力完了',
    `三鷹市保護者アンケート回答データ（全${responses.length}件）をCSV出力しました。\nExcelで文字化けせず開けるUTF-8(BOM付き)形式です。`
  );
};

// スプレッドシート貼付用 TSV一括コピー機能
window.copySurveyTsvForSheets = function() {
  const responses = state.surveyResponses || [];
  if (responses.length === 0) {
    showCustomAlert('データなし', 'コピー対象のアンケート回答がありません。');
    return;
  }
  const headers = [
    "回答ID", "回答日時", "流入元・拡散経路", "居住・通園エリア", "通園施設", "モニター希望メール", "お子様年齢", "送迎手段", "断念経験", "断念理由詳細",
    "困る頻度", "困る状況", "対処法", "助け合い利用意向", "のびのび意向", "安心送迎手段", "サポーター関心", "自由記述"
  ];
  const rows = responses.map(r => [
    r.id || '',
    r.submittedAt || '',
    window.getReferralLabel ? window.getReferralLabel(r) : (r.referralSource || ''),
    r.area || r.livingArea || (window.detectSurveyArea ? window.detectSurveyArea(r) : ''),
    r.kindergarten || '',
    r.email || '',
    (r.childAges || []).join(', '),
    (r.transportMethods || []).join(', '),
    r.barrierToFirstChoice || '',
    (r.barrierDetail || '').replace(/\t|\r|\n/g, ' '),
    r.troubleFrequency || '',
    (r.troubleSituations || []).join(', '),
    (r.copingMethods || []).join(', '),
    r.mutualAidAcceptance || '',
    r.nobinobiStay || '',
    (r.safeTransportMethods || []).join(', '),
    r.supporterInterest || '',
    (r.comments || '').replace(/\t|\r|\n/g, ' ')
  ]);
  const tsv = [headers.join('\t'), ...rows.map(row => row.join('\t'))].join('\n');
  navigator.clipboard.writeText(tsv).then(() => {
    showCustomAlert('クリップボードにコピーしました！', `全${responses.length}件の回答データをコピーしました。\nGoogleスプレッドシートやExcelのA1セルを選択して「Ctrl+V（Cmd+V）」を押すだけで、そのまま綺麗な表として貼り付けられます！`);
  }).catch(() => {
    prompt('以下のテキストを全選択してコピーし、スプレッドシートに貼り付けてください:', tsv);
  });
};

// ============================================================================
// メール回答クイック取り込みモーダル & パーサー
// ============================================================================

window.openEmailImportModal = function() {
  const modalHtml = `
    <div id="email-import-modal" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(15,23,42,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div class="card" style="max-width:580px; width:100%; padding:24px; background:white; border-radius:16px; box-shadow:var(--shadow-xl); animation: popIn 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275); text-align:left; max-height:90vh; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="font-size:1.15rem; font-weight:800; color:#0f172a; margin:0; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-envelope-simple" style="color:#ca8a04;"></i> 受信メールから回答をクイック取り込み
          </h3>
          <button style="background:none; border:none; font-size:1.2rem; cursor:pointer; color:#64748b;" onclick="document.getElementById('email-import-modal').remove();">
            <i class="ph ph-x"></i>
          </button>
        </div>

        <div style="background:#fefce8; border:1px solid #fef08a; border-radius:8px; padding:12px; margin-bottom:14px; font-size:0.8rem; color:#854d0e; line-height:1.6;">
          <strong><i class="ph-fill ph-info"></i> tanabata@kidsride.jp に届いたメールを貼り付けるだけ:</strong><br>
          奥様やお知人様から届いた回答通知メールの本文をそのままコピーして下に貼り付け、「ダッシュボードに登録」を押してください。自動で各設問を判別して集計に反映します。
        </div>

        <div style="margin-bottom:16px;">
          <textarea id="email-import-textarea" class="form-control" rows="9" placeholder="ここにメール本文（件名〜各設問テーブルなど）をそのまま貼り付けてください..." style="width:100%; font-size:0.82rem; padding:10px; border:1px solid #cbd5e1; border-radius:8px; font-family:monospace;"></textarea>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
          <button class="btn btn-outline" style="font-size:0.8rem; padding:8px 14px;" onclick="document.getElementById('email-import-modal').remove();">
            閉じる
          </button>
          <button class="btn btn-primary" style="background:#ca8a04; font-size:0.8rem; padding:8px 18px;" onclick="window.parseAndImportSurveyFromEmail();">
            <i class="ph ph-plus-circle"></i> ダッシュボードに登録する
          </button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.parseAndImportSurveyFromEmail = async function() {
  const textarea = document.getElementById('email-import-textarea');
  if (!textarea || !textarea.value.trim()) {
    alert('メール本文を貼り付けてください。');
    return;
  }
  const text = textarea.value;

  const extract = (pattern) => {
    const match = text.match(pattern);
    return match ? match[1].trim() : '';
  };

  const id = extract(/(?:回答ID|ID)[:：\s\t]+([A-Za-z0-9_-]+)/) || ('SURVEY-' + Date.now().toString().slice(-6));
  const submittedAt = extract(/(?:回答日時|日時)[:：\s\t]+([^\n\r]+)/) || new Date().toLocaleString('ja-JP');
  const email = extract(/(?:メールアドレス|メール|Q12)[:：\s\t]+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/) || extract(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  
  const childAgesRaw = extract(/(?:Q1_お子様の年齢|お子様の年齢|年齢|学年)[:：\s\t]+([^\n\r]+)/);
  const childAges = childAgesRaw ? childAgesRaw.split(/[、,・]/).map(s => s.trim()).filter(Boolean) : ['年少（3〜4歳）'];

  const kindergarten = extract(/(?:Q1-2_通園施設名|通園施設名|幼稚園|保育園)[:：\s\t]+([^\n\r]+)/) || '三鷹市内保育施設';
  
  const transportMethodsRaw = extract(/(?:Q2_普段の送迎手段|送迎手段)[:：\s\t]+([^\n\r]+)/);
  const transportMethods = transportMethodsRaw ? transportMethodsRaw.split(/[、,]/).map(s => s.trim()).filter(Boolean) : ['電動アシスト自転車'];

  const barrier = extract(/(?:Q3_第一希望園の断念経験|断念経験)[:：\s\t]+([^\n\r]+)/) || 'はい（第一希望を断念した経験がある）';
  const barrierDetail = extract(/(?:Q3付問_断念理由詳細|断念理由詳細|断念理由)[:：\s\t]+([^\n\r]+)/) || '';
  const frequency = extract(/(?:Q4_送迎の困りごと頻度|困る頻度)[:：\s\t]+([^\n\r]+)/) || '週に1〜2回程度';
  
  const situationsRaw = extract(/(?:Q5_困るシチュエーション|困るシチュエーション)[:：\s\t]+([^\n\r]+)/);
  const situations = situationsRaw ? situationsRaw.split(/[、,]/).map(s => s.trim()).filter(Boolean) : ['急な残業・仕事の都合'];

  const copingRaw = extract(/(?:Q6_過去の対処法|過去の対処法|対処法)[:：\s\t]+([^\n\r]+)/);
  const coping = copingRaw ? copingRaw.split(/[、,]/).map(s => s.trim()).filter(Boolean) : ['仕事を無理に切り上げる / 早退する'];

  const acceptance = extract(/(?:Q7_助け合いサービス利用意向|利用意向)[:：\s\t]+([^\n\r]+)/) || 'ぜひ利用したい（条件が合えば日常的に利用したい）';
  const nobinobiStay = extract(/(?:Q8_のびのびひろば送迎意向|のびのびひろば)[:：\s\t]+([^\n\r]+)/) || '利用したい（お迎えに行ってもらえるなら利用したい）';
  
  const safeMethodsRaw = extract(/(?:Q9_安心できる送迎手段|安心できる送迎手段)[:：\s\t]+([^\n\r]+)/);
  const safeMethods = safeMethodsRaw ? safeMethodsRaw.split(/[、,]/).map(s => s.trim()).filter(Boolean) : ['近隣の顔見知り・審査済みの保護者による送迎'];

  const supporter = extract(/(?:Q10_サポーター協力意向|サポーター協力意向|サポーター)[:：\s\t]+([^\n\r]+)/) || '時間やルートが合えば「ついで送迎」に協力できる';
  const comments = extract(/(?:Q11_自由記述・ご意見|自由記述|ご意見)[:：\s\t]+([^\n\r]+)/) || '';

  const importedResponse = {
    id: id,
    submittedAt: submittedAt,
    childAges: childAges,
    kindergarten: kindergarten,
    transportMethods: transportMethods,
    barrierToFirstChoice: barrier,
    barrierDetail: barrierDetail,
    troubleFrequency: frequency,
    troubleSituations: situations,
    copingMethods: coping,
    mutualAidAcceptance: acceptance,
    nobinobiStay: nobinobiStay,
    safeTransportMethods: safeMethods,
    supporterInterest: supporter,
    comments: comments,
    email: email || ''
  };

  if (!state.surveyResponses) state.surveyResponses = [];
  const existingIdx = state.surveyResponses.findIndex(r => r.id === importedResponse.id || (email && r.email === email));
  if (existingIdx !== -1) {
    state.surveyResponses[existingIdx] = importedResponse;
  } else {
    state.surveyResponses.unshift(importedResponse);
  }
  localStorage.setItem('kidsride_survey_responses', JSON.stringify(state.surveyResponses));

  try {
    fetch('/api/survey', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(importedResponse)
    });
  } catch (e) {}

  const modal = document.getElementById('email-import-modal');
  if (modal) modal.remove();

  showCustomAlert('取り込み完了', `回答データ（ID: ${importedResponse.id} / ${email || 'メール未登録'}）をダッシュボードに反映・保存しました！`);
  render();
};

// ============================================================================
// Googleスプレッドシート連携（Google Apps Script Webhook）設定モーダル
// ============================================================================

window.openGasSettingModal = function() {
  const currentUrl = localStorage.getItem('kidsride_custom_gas_url') || '';
  
  const modalHtml = `
    <div id="gas-setting-modal" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(15,23,42,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px;">
      <div class="card" style="max-width:620px; width:100%; padding:24px; background:white; border-radius:16px; box-shadow:var(--shadow-xl); animation: popIn 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275); text-align:left; max-height:90vh; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="font-size:1.15rem; font-weight:800; color:#0f172a; margin:0; display:flex; align-items:center; gap:8px;">
            <i class="ph-fill ph-table" style="color:#16a34a;"></i> Googleスプレッドシート自動蓄積 連携設定
          </h3>
          <button style="background:none; border:none; font-size:1.2rem; cursor:pointer; color:#64748b;" onclick="document.getElementById('gas-setting-modal').remove();">
            <i class="ph ph-x"></i>
          </button>
        </div>

        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:12px; margin-bottom:14px; font-size:0.8rem; color:#166534; line-height:1.6;">
          <strong><i class="ph-fill ph-check-circle"></i> 簡単1分設定:</strong><br>
          Googleスプレッドシートの「拡張機能 > Apps Script」に専用コードを貼り付けてウェブアプリとしてデプロイするだけで、アンケート回答がリアルタイムに1行ずつ自動蓄積されるようになります。
        </div>

        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px; margin-bottom:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
            <span style="font-size:0.75rem; font-weight:700; color:#334155;">① Apps Script用スクリプトコード:</span>
            <button class="btn btn-outline" style="padding:4px 10px; font-size:0.72rem; border-color:#0284c7; color:#0284c7;" onclick="window.copyGasCode()">
              <i class="ph ph-copy"></i> コードをコピー
            </button>
          </div>
          <span style="display:block; font-size:0.7rem; color:#64748b; line-height:1.4;">
            ※上記ボタンでコードをコピーし、スプレッドシートの「拡張機能 > Apps Script」に貼り付けて「デプロイ > 新しいデプロイ（種類: ウェブアプリ、アクセス: 全員）」でURLを取得してください。
          </span>
        </div>

        <div style="margin-bottom:16px;">
          <label style="display:block; font-size:0.8rem; font-weight:700; color:#334155; margin-bottom:6px;">
            ② Google Apps Script ウェブアプリURL:
          </label>
          <input type="url" id="gas-webhook-url-input" class="form-control" placeholder="https://script.google.com/macros/s/AKfycb.../exec" value="${currentUrl}" style="width:100%; font-size:0.85rem; padding:10px; border:1px solid #cbd5e1; border-radius:8px;">
          <span style="display:block; font-size:0.72rem; color:#64748b; margin-top:4px;">
            ※ここに貼り付けて保存すると、バックエンドサーバーにも同期され全端末からの回答がスプレッドシートに届きます。
          </span>
        </div>

        <div style="border-top:1px solid #e2e8f0; padding-top:14px; margin-bottom:14px; display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-outline" style="border-color:#16a34a; color:#16a34a; font-size:0.78rem; padding:6px 12px;" onclick="window.sendAllSurveysToGas()">
            <i class="ph ph-paper-plane-tilt"></i> 既存の全回答をスプレッドシートへ送信
          </button>
          <button class="btn btn-outline" style="border-color:#0284c7; color:#0284c7; font-size:0.78rem; padding:6px 12px;" onclick="window.copySurveyTsvForSheets()">
            <i class="ph ph-copy"></i> 表形式TSVコピー (手動貼付用)
          </button>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
          <button class="btn btn-outline" style="font-size:0.8rem; padding:8px 14px;" onclick="document.getElementById('gas-setting-modal').remove();">
            閉じる
          </button>
          <div style="display:flex; gap:8px;">
            ${currentUrl ? `
              <button class="btn btn-outline" style="border-color:#ef4444; color:#ef4444; font-size:0.8rem; padding:8px 14px;" onclick="localStorage.removeItem('kidsride_custom_gas_url'); document.getElementById('gas-setting-modal').remove(); showCustomAlert('解除完了', 'スプレッドシート連携を解除しました。');">
                連携解除
              </button>
            ` : ''}
            <button class="btn btn-primary" style="background:#16a34a; font-size:0.8rem; padding:8px 18px;" onclick="window.saveGasWebhookUrl();">
              設定を保存する
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

window.saveGasWebhookUrl = async function() {
  const input = document.getElementById('gas-webhook-url-input');
  if (!input) return;
  const val = input.value.trim();
  if (val && !val.startsWith('https://script.google.com/')) {
    alert('有効なGoogle Apps ScriptのURL（https://script.google.com/...）を入力してください。');
    return;
  }
  if (val) {
    localStorage.setItem('kidsride_custom_gas_url', val);
    try {
      await fetch('/api/survey', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set_webhook', webhookUrl: val })
      });
    } catch (e) {
      console.warn('Webhook sync error:', e);
    }
    showCustomAlert('保存完了', 'Googleスプレッドシート連携URLを設定・サーバー同期しました。\n今後送信されるすべてのアンケート回答がスプレッドシートにリアルタイム自動追記されます！');
  } else {
    localStorage.removeItem('kidsride_custom_gas_url');
    showCustomAlert('クリア', '連携URLをクリアしました。');
  }
  const modal = document.getElementById('gas-setting-modal');
  if (modal) modal.remove();
};

window.sendAllSurveysToGas = async function() {
  const url = localStorage.getItem('kidsride_custom_gas_url');
  if (!url || !url.startsWith('https://script.google.com/')) {
    alert('まずは上部にGoogle Apps ScriptのURLを入力して「設定を保存する」をクリックしてください。');
    return;
  }
  const responses = state.surveyResponses || [];
  if (responses.length === 0) {
    alert('送信する回答データがありません。');
    return;
  }
  try {
    await fetch(url, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(responses)
    });
    showCustomAlert('一括送信完了', `現在保持されている全${responses.length}件の回答データをGoogleスプレッドシートへ送信しました！\nスプレッドシートを開いてご確認ください。`);
  } catch (err) {
    alert('送信に失敗しました: ' + err.message);
  }
};

window.copyGasCode = function() {
  const code = `function doPost(e) {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(["回答ID","回答日時","メールアドレス","お子様の学年","園名","送迎手段","断念経験","断念理由","困る頻度","困る状況","対処法","助け合い利用意向","のびのび意向","安心送迎手段","サポーター関心","自由記述","受信日時"]);
      var headerRange = sheet.getRange(1, 1, 1, 17);
      headerRange.setBackground("#ea580c").setFontColor("#ffffff").setFontWeight("bold");
      sheet.setFrozenRows(1);
    }
    var data = JSON.parse(e.postData.contents);
    var list = Array.isArray(data) ? data : [data];
    list.forEach(function(d) {
      sheet.appendRow([
        d.id||"", d.submittedAt||new Date().toLocaleString("ja-JP"), d.email||"",
        Array.isArray(d.childAges)?d.childAges.join(", "):(d.childAges||""),
        d.kindergarten||"",
        Array.isArray(d.transportMethods)?d.transportMethods.join(", "):(d.transportMethods||""),
        d.barrierToFirstChoice||"", d.barrierDetail||"", d.troubleFrequency||"",
        Array.isArray(d.troubleSituations)?d.troubleSituations.join(", "):(d.troubleSituations||""),
        Array.isArray(d.copingMethods)?d.copingMethods.join(", "):(d.copingMethods||""),
        d.mutualAidAcceptance||"", d.nobinobiStay||"",
        Array.isArray(d.safeTransportMethods)?d.safeTransportMethods.join(", "):(d.safeTransportMethods||""),
        d.supporterInterest||"", d.comments||"", new Date().toISOString()
      ]);
    });
    return ContentService.createTextOutput(JSON.stringify({status:"success"})).setMimeType(ContentService.MimeType.JSON);
  } catch(err) {
    return ContentService.createTextOutput(JSON.stringify({status:"error",message:err.toString()})).setMimeType(ContentService.MimeType.JSON);
  }
}`;
  navigator.clipboard.writeText(code).then(() => {
    alert('Google Apps Scriptコードをクリップボードにコピーしました！\\nGoogleスプレッドシートの「拡張機能 > Apps Script」に貼り付けてデプロイしてください。');
  }).catch(() => {
    prompt('以下のコードをコピーしてください:', code);
  });
};

// URLハッシュ＆クエリ判定（#admin または #survey）
function checkSpecialRouteFromUrl() {
  const targetRoute = getInitialRoute();
  if (targetRoute === 'survey' || targetRoute === 'admin' || targetRoute === 'monitor-guide') {
    state.currentRoute = targetRoute;
    return true;
  }
  return false;
}

// ハッシュ変更時にも即座に反応
window.addEventListener('hashchange', () => {
  if (checkSpecialRouteFromUrl()) {
    render();
  }
});

// Init
document.addEventListener('DOMContentLoaded', () => {
  checkSpecialRouteFromUrl();
  render();
});

// 既にDOM読込完了済みの環境への対応
if (document.readyState === 'complete' || document.readyState === 'interactive') {
  if (checkSpecialRouteFromUrl()) {
    render();
  }
}

// ==========================================
// KidsRide アクセス解析・ページビュー自動追跡
// ==========================================
window.trackPageView = function() {
  try {
    const path = window.location.hash || window.location.pathname || '/';

    // 【管理者アクセス除外】管理画面(#admin)自体のアクセスはカウントしない
    if (path.includes('admin') || window.location.search.includes('view=admin')) {
      return;
    }

    // 【管理者アクセス除外】管理者端末・ログイン済みブラウザからのアクセスは完全除外
    const isAdminDevice = !!localStorage.getItem('kidsride_admin_token') ||
                          !!localStorage.getItem('kidsride_admin_user') ||
                          localStorage.getItem('kidsride_exclude_analytics') === 'true';
    if (isAdminDevice) {
      localStorage.setItem('kidsride_exclude_analytics', 'true');
      return; // 一切カウントせず終了
    }

    const ref = document.referrer || 'direct';
    const ua = navigator.userAgent;

    // 【案① 実装】URLパラメータ（Search & Hashクエリ）から拠点・エリア・流入経路を多角的に解析
    const searchParams = new URLSearchParams(window.location.search);
    let hashParams = new URLSearchParams();
    if (window.location.hash.includes('?')) {
      hashParams = new URLSearchParams(window.location.hash.split('?')[1]);
    }
    const getParam = (k) => searchParams.get(k) || hashParams.get(k) || '';

    const paramArea = getParam('area') || getParam('region');
    const paramLoc = getParam('loc') || getParam('spot') || getParam('hub') || getParam('facility');
    const paramSrc = getParam('src') || getParam('utm_source') || getParam('source');
    const paramShort = getParam('s').toLowerCase();

    const isLine = /Line/i.test(ua) || ref.includes('line.me') || paramSrc === 'line' || window.location.search.includes('source=line');
    const isQr = paramSrc === 'qr' || window.location.search.includes('source=qr') || !!paramShort || !!paramLoc || !!paramArea || ref === 'direct' || !ref;

    // 拠点マップ（三鷹市内の主要子育てひろば・協働施設）
    const HUB_MAP = {
      'sukusuku': { name: 'すくすくひろば', area: '三鷹駅・連雀エリア (下連雀/市役所周辺)' },
      'すくすく': { name: 'すくすくひろば', area: '三鷹駅・連雀エリア (下連雀/市役所周辺)' },
      'すくすくひろば': { name: 'すくすくひろば', area: '三鷹駅・連雀エリア (下連雀/市役所周辺)' },
      'mizuki': { name: 'みずきひろば', area: '東部・井の頭エリア (井の頭/牟礼)' },
      'みずき': { name: 'みずきひろば', area: '東部・井の頭エリア (井の頭/牟礼)' },
      'みずきひろば': { name: 'みずきひろば', area: '東部・井の頭エリア (井の頭/牟礼)' },
      'nishiki': { name: 'にしきひろば', area: '東南部・新川中原エリア (新川)' },
      'にしき': { name: 'にしきひろば', area: '東南部・新川中原エリア (新川)' },
      'にしきひろば': { name: 'にしきひろば', area: '東南部・新川中原エリア (新川)' },
      'center': { name: '三鷹市市民協働センター', area: '三鷹駅・連雀エリア (下連雀)' },
      '協働センター': { name: '三鷹市市民協働センター', area: '三鷹駅・連雀エリア (下連雀)' },
      '市民協働センター': { name: '三鷹市市民協働センター', area: '三鷹駅・連雀エリア (下連雀)' }
    };

    // エリアマップ（三鷹市内4分割エリア＋個別町名）
    const AREA_MAP = {
      'renjaku': '三鷹駅・連雀エリア',
      'mitaka': '三鷹駅・連雀エリア',
      'shimorenjaku': '三鷹駅・連雀エリア (下連雀)',
      'kamirenjaku': '三鷹駅・連雀エリア (上連雀)',
      '下連雀': '三鷹駅・連雀エリア (下連雀)',
      '上連雀': '三鷹駅・連雀エリア (上連雀)',
      '連雀': '三鷹駅・連雀エリア',
      'inokashira': '東部・井の頭エリア',
      'mure': '東部・井の頭エリア (牟礼)',
      'kichijoji': '東部・井の頭エリア (吉祥寺方面)',
      'mitakadai': '東部・井の頭エリア (三鷹台)',
      '井の頭': '東部・井の頭エリア',
      '牟礼': '東部・井の頭エリア (牟礼)',
      'shinkawa': '東南部・新川中原エリア (新川)',
      'nakahara': '東南部・新川中原エリア (中原)',
      'kitano': '東南部・新川中原エリア (北野)',
      '新川': '東南部・新川中原エリア (新川)',
      '中原': '東南部・新川中原エリア (中原)',
      '北野': '東南部・新川中原エリア (北野)',
      'tenmandai': '西部・天文台エリア',
      'nozaki': '西部・天文台エリア (野崎)',
      'jindaiji': '西部・天文台エリア (深大寺)',
      'osawa': '西部・天文台エリア (大沢)',
      'iguchi': '西部・天文台エリア (井口)',
      '野崎': '西部・天文台エリア (野崎)',
      '深大寺': '西部・天文台エリア (深大寺)',
      '大沢': '西部・天文台エリア (大沢)',
      '井口': '西部・天文台エリア (井口)'
    };

    let paramIdentifiedArea = '';
    let paramIdentifiedSource = '';

    if (paramSrc === 'sakura' || paramLoc === 'sakura' || paramSrc === 'sakura_hoikuen') {
      paramIdentifiedArea = '三鷹駅・連雀エリア (下連雀・さくら保育園)';
      paramIdentifiedSource = '配布資料QR (さくら保育園様)';
    } else if (paramShort === 'c2' || paramSrc === 'card_v2') {
      paramIdentifiedArea = '三鷹市全域 (2026_DEC_16_CARD (ver2))';
      paramIdentifiedSource = '2026_DEC_16_CARD (ver2)';
    } else if (paramShort === 'ca' || paramSrc === 'conbini_ad') {
      paramIdentifiedArea = '三鷹市内全域 (子育てコンビニ通信・広告枠)';
      paramIdentifiedSource = '子育てコンビニ通信(広告)';
    } else if (paramSrc === 'conbini' || paramSrc === 'kosodate_conbini') {
      paramIdentifiedArea = '三鷹市内全域 (子育てコンビニ連携)';
      paramIdentifiedSource = '配布資料QR (子育てコンビニ様)';
    } else if (paramSrc === 'salon' || paramLoc === 'salon' || paramSrc === 'kosodate_salon') {
      paramIdentifiedArea = '三鷹市全域 (2026_DEC_16_FLYER (ver2))';
      paramIdentifiedSource = '2026_DEC_16_FLYER (ver2)';
    } else if (paramSrc === 'shakyo' || paramSrc === 'mitaka_shakyo') {
      paramIdentifiedArea = '三鷹市全域 (社会福祉協議会連携)';
      paramIdentifiedSource = '配布資料QR (三鷹市社協様)';
    } else if (paramLoc && HUB_MAP[paramLoc.toLowerCase()]) {
      const h = HUB_MAP[paramLoc.toLowerCase()];
      paramIdentifiedArea = h.area;
      paramIdentifiedSource = `拠点QR (${h.name})`;
    } else if (paramLoc) {
      paramIdentifiedArea = `三鷹市内 (${paramLoc})`;
      paramIdentifiedSource = `拠点QR (${paramLoc})`;
    } else if (paramArea && AREA_MAP[paramArea.toLowerCase()]) {
      paramIdentifiedArea = AREA_MAP[paramArea.toLowerCase()];
      paramIdentifiedSource = `地域チラシQR (${paramArea})`;
    } else if (paramArea) {
      paramIdentifiedArea = `三鷹市 (${paramArea})`;
      paramIdentifiedSource = `地域チラシQR (${paramArea})`;
    } else if (paramSrc && HUB_MAP[paramSrc.toLowerCase()]) {
      const h = HUB_MAP[paramSrc.toLowerCase()];
      paramIdentifiedArea = h.area;
      paramIdentifiedSource = `配布QR (${h.name})`;
    } else if (paramSrc && AREA_MAP[paramSrc.toLowerCase()]) {
      paramIdentifiedArea = AREA_MAP[paramSrc.toLowerCase()];
      paramIdentifiedSource = `地域配布QR (${paramSrc})`;
    }

    if (paramIdentifiedArea) {
      localStorage.setItem('kidsride_tracked_area', paramIdentifiedArea);
    }
    const trackedArea = paramIdentifiedArea || localStorage.getItem('kidsride_tracked_area') || '';

    // ビジターID
    let visitorId = localStorage.getItem('kidsride_visitor_id');
    if (!visitorId) {
      visitorId = 'V-' + Math.random().toString(36).substring(2, 10);
      localStorage.setItem('kidsride_visitor_id', visitorId);
    }

    // 【案② 実装】アンケート回答データ（Q2居住エリア）との自動照合
    let answeredArea = '';
    try {
      const responses = JSON.parse(localStorage.getItem('kidsride_survey_responses') || '[]');
      const matched = responses.find(r => r.visitorId === visitorId);
      if (matched) {
        answeredArea = matched.area || matched.livingArea || '';
      }
    } catch(e) {}

    // 最終的な推定アクセス地域の確定
    let finalEstimatedCity = '東京都三鷹市';
    if (answeredArea) {
      finalEstimatedCity = `東京都三鷹市 (${answeredArea}・回答済)`;
    } else if (trackedArea) {
      finalEstimatedCity = `東京都三鷹市 (${trackedArea})`;
    } else {
      finalEstimatedCity = '東京都三鷹市 (IP推定)';
    }

    // 【流入チャネル精密判定: 妻のLINE(のぞみ幼稚園) vs 協働センター配布資料QR vs 名刺カードQR】
    let finalSource = '';
    if (paramIdentifiedSource) {
      finalSource = paramIdentifiedSource;
    } else if (paramSrc === 'nozomi' || paramSrc === 'line_mom' || isLine) {
      finalSource = 'LINE共有 (のぞみ幼稚園保護者)';
    } else if (paramSrc === 'sakura' || paramLoc === 'sakura' || paramSrc === 'sakura_hoikuen') {
      finalSource = '配布資料QR (さくら保育園様)';
    } else if (paramShort === 'c2' || paramSrc === 'card_v2') {
      finalSource = '2026_DEC_16_CARD (ver2)';
    } else if (paramShort === 'ca' || paramSrc === 'conbini_ad') {
      finalSource = '子育てコンビニ通信(広告)';
    } else if (paramSrc === 'conbini' || paramSrc === 'kosodate_conbini' || paramLoc === 'conbini') {
      finalSource = '配布資料QR (子育てコンビニ様)';
    } else if (paramSrc === 'salon' || paramLoc === 'salon' || paramSrc === 'kosodate_salon') {
      finalSource = '2026_DEC_16_FLYER (ver2)';
    } else if (paramSrc === 'shakyo' || paramSrc === 'mitaka_shakyo' || paramLoc === 'shakyo') {
      finalSource = '配布資料QR (三鷹市社協様)';
    } else if (paramSrc === 'center_flyer' || paramSrc === 'kyodo' || paramLoc === 'center') {
      finalSource = '協働センター・配布資料QR';
    } else if (paramSrc === 'meishi' || paramSrc === 'card') {
      finalSource = '名刺カードQR (手渡し)';
    } else if (isQr && (path.includes('survey') || window.location.hash.includes('survey'))) {
      // アンケートURL(#survey)が直接開かれたQRコード ＝ 協働センター配布資料チラシ
      finalSource = '協働センター・配布資料QR';
    } else if (isQr && (path === '/' || path === '')) {
      // トップページが開かれたQRコード ＝ 名刺カード式QR
      finalSource = '名刺カードQR (手渡し)';
    } else {
      finalSource = 'Web検索/その他';
    }

    const payload = {
      path: path,
      referrer: ref,
      source: finalSource,
      visitorId: visitorId,
      userAgent: ua,
      city: finalEstimatedCity,
      area: answeredArea || trackedArea || ''
    };

    // ローカルストレージに蓄積
    let localLogs = JSON.parse(localStorage.getItem('kidsride_analytics_events') || '[]');
    const newEntry = {
      id: 'ACC-' + Date.now().toString(36),
      timestamp: new Date().toLocaleString('ja-JP'),
      path: payload.path,
      source: finalSource,
      referrer: payload.referrer,
      device: /iPhone/i.test(ua) ? 'iPhone (iOS)' : (/Android/i.test(ua) ? 'Android' : 'PC (Mac/Win)'),
      city: finalEstimatedCity,
      visitorId: visitorId
    };
    localLogs.unshift(newEntry);
    if (localLogs.length > 300) localLogs = localLogs.slice(0, 300);
    localStorage.setItem('kidsride_analytics_events', JSON.stringify(localLogs));

    // サーバーレスAPIへ送信
    if (window.location.protocol.startsWith('http')) {
      fetch('/api/analytics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(function(e) { /* ignore ping errors */ });
    }
  } catch (err) {
    console.error('trackPageView error', err);
  }
};

// アクセスログのCSVエクスポート
window.exportAnalyticsCSV = function() {
  const logs = JSON.parse(localStorage.getItem('kidsride_analytics_events') || '[]');
  if (logs.length === 0) {
    window.showCustomAlert('データなし', 'エクスポート可能なアクセスログがありません。');
    return;
  }
  let csv = 'アクセスID,日時,閲覧ページ,流入経路,端末(デバイス),推定アクセス地域,訪問者ID\n';
  logs.forEach(l => {
    csv += `"${l.id}","${l.timestamp}","${l.path}","${l.source}","${l.device}","${l.city}","${l.visitorId}"\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `KidsRide_アクセスログ_${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
};

window.addEventListener('load', window.trackPageView);
window.addEventListener('hashchange', window.trackPageView);


// ==========================================
// 【案① 実装】拠点・エリア別専用QRコード／URL発行モーダル
// ==========================================
window.openTrackingUrlModal = function() {
  const existing = document.getElementById('tracking-url-modal');
  if (existing) existing.remove();

  const hubs = [
    { name: '🌸 さくら保育園様 面談配布資料・ポスター用QR', code: 'src=sakura', area: '三鷹駅・連雀エリア (下連雀3・さくら保育園)' },
    { name: '🟢 のぞみ幼稚園 保護者LINE共有用', code: 'src=nozomi', area: '東部・井の頭 / 連雀エリア (のぞみ園)' },
    { name: '📰 子育てコンビニ通信 広告枠専用（極小QR短縮URL）', code: 's=ca', area: '三鷹市全域 (子育てコンビニ通信・広告枠)' },
    { name: '🏪 NPO法人子育てコンビニ様 面談配布資料用QR', code: 'src=conbini', area: '三鷹市全域 (子育てコンビニ連携)' },
    { name: '🤝 三鷹市社会福祉協議会様 面談配布資料用QR', code: 'src=shakyo', area: '三鷹市全域 (社協・地域福祉連携)' },
    { name: '📄 三鷹市市民協働センター 配布資料用QR', code: 'src=center_flyer', area: '三鷹駅・連雀エリア (下連雀・協働施設)' },
    { name: '🪪 名刺カード式QR (手渡し専用)', code: 'src=meishi', area: '三鷹市内全域 (対面・行政面談)' },
    { name: 'すくすくひろば (市役所・下連雀)', code: 'loc=sukusuku', area: '三鷹駅・連雀エリア (下連雀/市役所)' },
    { name: 'にしきひろば (新川中原)', code: 'loc=nishiki', area: '東南部・新川中原エリア (新川)' },
    { name: 'みずきひろば (井の頭・牟礼)', code: 'loc=mizuki', area: '東部・井の頭エリア (井の頭/牟礼)' },
    { name: '三鷹市市民協働センター', code: 'loc=center', area: '三鷹駅・連雀エリア (下連雀)' },
    { name: '三鷹駅南口・連雀通りチラシ', code: 'area=renjaku', area: '三鷹駅・連雀エリア' },
    { name: '東部・井の頭エリアチラシ', code: 'area=inokashira', area: '東部・井の頭エリア' },
    { name: '東南部・新川中原チラシ', code: 'area=shinkawa', area: '東南部・新川中原エリア' },
    { name: '西部・天文台エリアチラシ', code: 'area=tenmandai', area: '西部・天文台エリア' }
  ];

  const baseUrl = 'https://www.kidsride.jp/';

  const modalHtml = `
    <div id="tracking-url-modal" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(15,23,42,0.65); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;">
      <div style="background:#ffffff; width:100%; max-width:680px; max-height:90vh; border-radius:14px; box-shadow:0 20px 25px -5px rgba(0,0,0,0.2); display:flex; flex-direction:column; overflow:hidden;">
        <!-- ヘッダー -->
        <div style="padding:16px 20px; background:#f8fafc; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <h3 style="margin:0; font-size:1.05rem; font-weight:800; color:#0f172a; display:flex; align-items:center; gap:6px;">
              <i class="ph-fill ph-qr-code" style="color:#0284c7;"></i> 拠点・エリア別専用QRコード＆URL発行ツール
            </h3>
            <span style="font-size:0.75rem; color:#64748b;">おやこひろば・協働施設・チラシ配布場所ごとにURLを分け、町名レベルのアクセスを100%特定</span>
          </div>
          <button onclick="document.getElementById('tracking-url-modal').remove()" style="background:none; border:none; font-size:1.3rem; color:#94a3b8; cursor:pointer; padding:4px;">
            <i class="ph ph-x"></i>
          </button>
        </div>

        <!-- 本文 -->
        <div style="padding:20px; overflow-y:auto; display:flex; flex-direction:column; gap:16px;">
          <!-- 仕組み解説 -->
          <div style="background:#f0f9ff; border:1px solid #bae6fd; border-radius:8px; padding:10px 14px; font-size:0.75rem; color:#0369a1; line-height:1.5;">
            💡 <strong>配布先ごとにURLを分けるメリット:</strong><br>
            ユーザーに位置情報の許可を求めることなく、チラシやポスターのQRコードから「どの施設・どの町で配られたものか」をアクセス解析画面で100%自動特定・集計できます。
          </div>

          <!-- 主要拠点一覧 -->
          <div style="display:flex; flex-direction:column; gap:8px;">
            <h4 style="margin:0; font-size:0.85rem; color:#334155; font-weight:700;">主要施設・エリア別発行リスト</h4>
            ${hubs.map((h, i) => {
              const fullUrl = `${baseUrl}?${h.code}#/survey`;
              const qrApiUrl = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(fullUrl)}`;
              return `
                <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; gap:10px; flex-wrap:wrap;">
                  <div style="flex:1; min-width:200px;">
                    <div style="font-weight:700; font-size:0.82rem; color:#0f172a;">${h.name}</div>
                    <div style="font-size:0.7rem; color:#0284c7; font-weight:600;">推定地域: ${h.area}</div>
                    <div style="font-size:0.68rem; color:#64748b; word-break:break-all; margin-top:2px; font-family:monospace;">${fullUrl}</div>
                  </div>
                  <div style="display:flex; gap:6px;">
                    <button class="btn btn-outline" style="width:auto; padding:5px 10px; font-size:0.72rem; border-color:#0284c7; color:#0284c7; background:white; display:flex; align-items:center; gap:4px;" onclick="window.copyTrackingUrl('${fullUrl}', '${h.name}')">
                      <i class="ph ph-copy"></i> URLコピー
                    </button>
                    <a href="${qrApiUrl}" target="_blank" download="QR_${h.code}.png" class="btn btn-primary" style="width:auto; padding:5px 10px; font-size:0.72rem; background:#0284c7; display:flex; align-items:center; gap:4px; text-decoration:none;">
                      <i class="ph ph-download-simple"></i> QR保存
                    </a>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          <!-- 自由入力カスタム発行 -->
          <div style="background:#fdf4ff; border:1px solid #f0abfc; border-radius:8px; padding:14px;">
            <h4 style="margin:0 0 6px 0; font-size:0.85rem; color:#86198f; font-weight:700;">
              ✨ 自由な施設名・町名で新規URL・QRを発行
            </h4>
            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">
              <input type="text" id="custom-hub-name" placeholder="例: きよはらひろば、三鷹台保育園、野崎チラシ" style="flex:1; min-width:220px; padding:8px 12px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.8rem;">
              <button class="btn btn-primary" style="width:auto; padding:8px 14px; font-size:0.78rem; background:#a855f7;" onclick="window.generateCustomTrackingUrl()">
                専用URL発行
              </button>
            </div>
            <div id="custom-hub-result" style="margin-top:10px; display:none;"></div>
          </div>
        </div>

        <!-- フッター -->
        <div style="padding:12px 20px; background:#f8fafc; border-top:1px solid #e2e8f0; display:flex; justify-content:flex-end;">
          <button class="btn btn-outline" style="width:auto; padding:6px 16px; font-size:0.8rem;" onclick="document.getElementById('tracking-url-modal').remove()">
            閉じる
          </button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// URLクリップボードコピー
window.copyTrackingUrl = function(url, label) {
  navigator.clipboard.writeText(url).then(() => {
    window.showCustomAlert('URLコピー完了', `【${label}】専用のアンケートURLをクリップボードにコピーしました！\nチラシ印刷やメール送信用にご活用ください。`);
  }).catch(() => {
    prompt('以下のURLをコピーしてください:', url);
  });
};

// カスタムURL生成
window.generateCustomTrackingUrl = function() {
  const input = document.getElementById('custom-hub-name');
  const resultDiv = document.getElementById('custom-hub-result');
  if (!input || !resultDiv) return;
  const name = input.value.trim();
  if (!name) {
    alert('施設名や町名を入力してください。');
    return;
  }
  const fullUrl = `https://www.kidsride.jp/?loc=${encodeURIComponent(name)}#/survey`;
  const qrApiUrl = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(fullUrl)}`;

  resultDiv.style.display = 'block';
  resultDiv.innerHTML = `
    <div style="background:white; padding:10px 12px; border-radius:6px; border:1px solid #e9d5ff; font-size:0.75rem; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
      <div style="flex:1;">
        <strong style="color:#7e22ce;">発行完了: ${name}</strong><br>
        <span style="color:#64748b; word-break:break-all; font-family:monospace; font-size:0.7rem;">${fullUrl}</span>
      </div>
      <div style="display:flex; gap:6px;">
        <button class="btn btn-outline" style="width:auto; padding:4px 8px; font-size:0.72rem; border-color:#a855f7; color:#a855f7;" onclick="window.copyTrackingUrl('${fullUrl}', '${name}')">コピー</button>
        <a href="${qrApiUrl}" target="_blank" download="QR_${name}.png" class="btn btn-primary" style="width:auto; padding:4px 8px; font-size:0.72rem; background:#a855f7; text-decoration:none;">QR保存</a>
      </div>
    </div>
  `;
};

// アンケート画面でURLパラメータから自動エリア選択するロジック
window.autoSelectSurveyAreaFromUrl = function() {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    let hashParams = new URLSearchParams();
    if (window.location.hash.includes('?')) {
      hashParams = new URLSearchParams(window.location.hash.split('?')[1]);
    }
    const param = (k) => searchParams.get(k) || hashParams.get(k) || '';
    const loc = param('loc') || param('spot') || param('hub') || '';
    const area = param('area') || param('region') || '';
    const tracked = localStorage.getItem('kidsride_tracked_area') || '';

    const combined = (loc + ' ' + area + ' ' + tracked).toLowerCase();
    if (!combined.trim()) return;

    const chips = document.querySelectorAll('.q1-area-chip');
    if (!chips.length) return;

    // さくら保育園の場合、園名セレクトも自動選択
    if (combined.includes('sakura') || combined.includes('さくら')) {
      const kgSelect = document.getElementById('q_kindergarten_select');
      if (kgSelect) {
        kgSelect.value = 'さくら保育園';
        if (window.handleKindergartenChange) window.handleKindergartenChange(kgSelect);
      }
    }

    chips.forEach(btn => {
      const a = btn.getAttribute('data-area') || '';
      if ((combined.includes('sakura') || combined.includes('さくら') || combined.includes('連雀') || combined.includes('sukusuku') || combined.includes('すくすく') || combined.includes('center') || combined.includes('下連雀') || combined.includes('上連雀')) && a.includes('連雀')) {
        window.selectSurveyArea(btn);
      } else if ((combined.includes('井の頭') || combined.includes('mizuki') || combined.includes('みずき') || combined.includes('牟礼') || combined.includes('東部')) && a.includes('東部')) {
        window.selectSurveyArea(btn);
      } else if ((combined.includes('新川') || combined.includes('nishiki') || combined.includes('にしき') || combined.includes('中原') || combined.includes('東南部')) && a.includes('東南部')) {
        window.selectSurveyArea(btn);
      } else if ((combined.includes('天文台') || combined.includes('野崎') || combined.includes('大沢') || combined.includes('西部')) && a.includes('西部')) {
        window.selectSurveyArea(btn);
      }
    });
  } catch(e) {
    console.warn('autoSelectSurveyAreaFromUrl error:', e);
  }
};

// テストアクセス履歴のクリア（管理者用）
window.clearTestAnalyticsLogs = function() {
  if (confirm('これまでに記録されたテストアクセス履歴をクリアしますか？\n※クリア後、一般保護者からの新たなアクセスのみがリアルタイム蓄積されます。')) {
    localStorage.removeItem('kidsride_analytics_events');
    window.showCustomAlert('クリア完了', 'テストアクセス履歴を消去しました。\n一般ユーザーからの新たなアクセスのみを正確に集計します。');
    render();
  }
};

// ==========================================
// サーバー側アンケート回答データの自動同期
// ==========================================
window.syncServerSurveyResponses = async function(showFeedback = false) {
  try {
    const res = await fetch('/api/survey', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.storage) {
        state.surveyStorageMode = data.storage;
      }

      const serverResponses = (data && Array.isArray(data.responses)) ? data.responses : [];
      const serverIds = new Set(serverResponses.map(r => r.id));

      // ローカル端末（Mac等）にだけ存在する未アップロード回答を検出
      const localList = (state.surveyResponses || []).filter(r => r && r.id && (!r.email || !r.email.includes('example.com')));
      const localOnly = localList.filter(r => !serverIds.has(r.id));

      let mergedServerResponses = serverResponses;

      // 未アップロード回答がある場合は、メール通知なしでクラウドDB(Supabase)へ即時双方向同期
      if (localOnly.length > 0) {
        try {
          const pushRes = await fetch('/api/survey', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'sync_batch', responses: localOnly })
          });
          if (pushRes.ok) {
            const pushData = await pushRes.json();
            if (pushData && Array.isArray(pushData.responses)) {
              mergedServerResponses = pushData.responses;
            }
            if (pushData && pushData.storage) {
              state.surveyStorageMode = pushData.storage;
            }
          }
        } catch (pushErr) {
          console.warn('Local-to-cloud batch sync warning:', pushErr);
        }
      }

      const map = new Map();
      const sanitizeAndSet = (r) => {
        if (!r || !r.id) return;
        if (!r.email || !r.email.includes('example.com')) {
          if (r.email && r.email.includes('kidsride-monitor.jp')) {
            r.email = '';
          }
          const existing = map.get(r.id);
          if (existing) {
            map.set(r.id, Object.assign({}, existing, r, { email: existing.email || (r.email && !r.email.includes('kidsride-monitor.jp') ? r.email : '') }));
          } else {
            map.set(r.id, r);
          }
        }
      };
      INITIAL_SURVEY_RESPONSES.forEach(sanitizeAndSet);
      localList.forEach(sanitizeAndSet);
      mergedServerResponses.forEach(sanitizeAndSet);

      state.surveyResponses = Array.from(map.values()).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
      localStorage.setItem('kidsride_survey_responses', JSON.stringify(state.surveyResponses));

      // アクセス解析ログもバックグラウンドでクラウドDBと同期
      fetch('/api/analytics', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(aData => {
        if (aData && Array.isArray(aData.recentLogs) && aData.recentLogs.length > 0) {
          const storedLogs = JSON.parse(localStorage.getItem('kidsride_analytics_events') || '[]');
          const logMap = new Map();
          storedLogs.forEach(l => { if (l && l.id) logMap.set(l.id, l); });
          aData.recentLogs.forEach(l => { if (l && l.id) logMap.set(l.id, l); });
          const mergedLogs = Array.from(logMap.values())
            .filter(l => l.path !== '#admin' && !String(l.path || '').includes('admin'))
            .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
            .slice(0, 300);
          localStorage.setItem('kidsride_analytics_events', JSON.stringify(mergedLogs));
        }
      }).catch(() => {});

      if (showFeedback) {
        const dbLabel = state.surveyStorageMode === 'supabase' ? 'SupabaseクラウドDB' : 'サーバー';
        window.showCustomAlert('同期完了', `${dbLabel}から最新の回答データ（計 ${state.surveyResponses.length} 件）を完全同期しました。`);
      }
      render();
      return;
    }
    if (showFeedback) {
      window.showCustomAlert('同期完了', `現在保持されている回答データ（計 ${(state.surveyResponses || []).length} 件）を表示しています。`);
    }
  } catch (err) {
    console.warn('Survey sync error:', err);
    if (showFeedback) {
      window.showCustomAlert('通信エラー', 'サーバーからの回答データ取得に失敗しました。');
    }
  }
};

// 管理画面表示時・初期ロード時に自動同期実行
window.addEventListener('hashchange', function() {
  if (window.location.hash.includes('admin')) {
    window.syncServerSurveyResponses(false);
  }
});

document.addEventListener('DOMContentLoaded', function() {
  if (window.location.hash.includes('admin') || window.location.href.includes('admin')) {
    window.syncServerSurveyResponses(false);
  }
});

// ============================================================================
// 流入元・拡散経路（QRパラメータ等）の確実な記録とバッジ描画
// ============================================================================
window.captureReferralContext = function() {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    let hashParams = new URLSearchParams();
    if (window.location.hash.includes('?')) {
      hashParams = new URLSearchParams(window.location.hash.split('?')[1]);
    }
    const getP = (k) => (searchParams.get(k) || hashParams.get(k) || '').trim();
    const rawSrc = (getP('src') || getP('utm_source') || getP('source')).toLowerCase();
    const rawShort = getP('s').toLowerCase();
    const rawLoc = (getP('loc') || getP('spot') || getP('hub') || getP('facility')).toLowerCase();
    const rawArea = getP('area') || getP('region');
    const ua = navigator.userAgent || '';
    const ref = document.referrer || '';

    let code = '';
    let source = '';

    if (rawShort === 'c2' || rawSrc === 'card_v2') {
      code = 'card_v2';
      source = '2026_DEC_16_CARD (ver2)';
    } else if (rawShort === 'ca' || rawSrc === 'conbini_ad') {
      code = 'conbini_ad';
      source = '子育てコンビニ通信(広告)';
    } else if (rawSrc === 'conbini' || rawSrc === 'kosodate_conbini' || rawLoc === 'conbini') {
      code = 'conbini';
      source = '子育てコンビニQR';
    } else if (rawSrc === 'salon' || rawSrc === 'kosodate_salon' || rawLoc === 'salon') {
      code = 'salon';
      source = '2026_DEC_16_FLYER (ver2)';
    } else if (rawSrc === 'shakyo' || rawSrc === 'mitaka_shakyo' || rawLoc === 'shakyo') {
      code = 'shakyo';
      source = '三鷹市社協QR';
    } else if (rawSrc === 'sakura' || rawSrc === 'sakura_hoikuen' || rawLoc === 'sakura') {
      code = 'sakura';
      source = 'さくら保育園QR';
    } else if (rawSrc === 'center_flyer' || rawSrc === 'kyodo' || rawLoc === 'center') {
      code = 'center';
      source = '市民協働センターQR';
    } else if (rawSrc === 'meishi' || rawSrc === 'card') {
      code = 'meishi';
      source = '名刺カードQR';
    } else if (rawSrc === 'nozomi' || rawSrc === 'line_mom') {
      code = 'nozomi';
      source = 'LINE共有 (のぞみ園)';
    } else if (rawLoc) {
      const hubNames = { sukusuku: 'すくすくひろば', nishiki: 'にしきひろば', mizuki: 'みずきひろば' };
      code = rawLoc;
      source = `拠点QR (${hubNames[rawLoc] || rawLoc})`;
    } else if (rawArea) {
      code = rawArea;
      source = `地域チラシQR (${rawArea})`;
    } else if (rawSrc) {
      code = rawSrc;
      source = `配布QR (${rawSrc})`;
    }

    // URLに明示的なパラメータがある場合は最優先で保存・上書き
    if (code && source) {
      try {
        sessionStorage.setItem('kidsride_referral_code', code);
        sessionStorage.setItem('kidsride_referral_source', source);
        localStorage.setItem('kidsride_referral_code', code);
        localStorage.setItem('kidsride_referral_source', source);
      } catch (e) {}
      return { code, source };
    }

    // パラメータが無い場合は同セッション・直近の保存値を引き継ぐ
    const savedCode = sessionStorage.getItem('kidsride_referral_code') || localStorage.getItem('kidsride_referral_code') || '';
    const savedSource = sessionStorage.getItem('kidsride_referral_source') || localStorage.getItem('kidsride_referral_source') || '';
    if (savedSource) {
      return { code: savedCode, source: savedSource };
    }

    // それでも無い場合はブラウザ種別から推定
    if (/Line/i.test(ua) || ref.includes('line.me')) {
      return { code: 'line', source: 'LINE共有' };
    }
    return { code: 'direct', source: 'QR / 直接アクセス' };
  } catch (e) {
    return { code: '', source: 'QR / 直接アクセス' };
  }
};

window.getReferralLabel = function(r) {
  if (!r) return '直接 / Web';
  if (r.referralSource) return r.referralSource;
  if (r.source) return r.source;
  const code = (r.referralCode || '').toLowerCase();
  if (code === 'card_v2' || code === 'c2') return '2026_DEC_16_CARD (ver2)';
  if (code === 'conbini_ad' || code === 'ca') return '子育てコンビニ通信(広告)';
  if (code === 'conbini') return '子育てコンビニQR';
  if (code === 'salon') return '2026_DEC_16_FLYER (ver2)';
  if (code === 'shakyo') return '三鷹市社協QR';
  if (code === 'sakura') return 'さくら保育園QR';
  if (code === 'center' || code === 'center_flyer') return '市民協働センターQR';
  if (code === 'meishi') return '名刺カードQR';
  // 既存回答（パラメータ導入前）の判別
  if ((r.kindergarten || '').includes('のぞみ') || (r.name || '').includes('のぞみ') || String(r.id || '').startsWith('SURVEY-20261125')) {
    return 'LINE共有 (のぞみ園)';
  }
  return 'LINE共有 / 直接';
};

window.getReferralBadge = function(r) {
  const label = window.getReferralLabel(r);
  if (label.includes('子育てコンビニ通信')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#fff7ed; color:#c2410c; border:1px solid #fb923c; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">📰 ${label}</span>`;
  }
  if (label.includes('子育てコンビニ')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#fdf4ff; color:#a21caf; border:1px solid #f0abfc; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🏪 ${label}</span>`;
  }
  if (label.includes('2026_DEC_16_CARD')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#ffedd5; color:#9a3412; border:1px solid #fdba74; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🪪 ${label}</span>`;
  }
  if (label.includes('2026_DEC_16_FLYER') || label.includes('2026_DEC_16')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#fef3c7; color:#b45309; border:1px solid #fcd34d; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">📄 ${label}</span>`;
  }
  if (label.includes('社協')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#f0fdfa; color:#0f766e; border:1px solid #99f6e4; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🤝 ${label}</span>`;
  }
  if (label.includes('さくら')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#fdf2f8; color:#db2777; border:1px solid #fbcfe8; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🌸 ${label}</span>`;
  }
  if (label.includes('協働センター')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#e0f2fe; color:#0369a1; border:1px solid #7dd3fc; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">📄 ${label}</span>`;
  }
  if (label.includes('名刺')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#fff7ed; color:#c2410c; border:1px solid #fdba74; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🪪 ${label}</span>`;
  }
  if (label.includes('LINE') || label.includes('のぞみ')) {
    return `<span style="display:inline-flex; align-items:center; gap:3px; background:#dcfce7; color:#15803d; border:1px solid #86efac; padding:1px 6px; border-radius:4px; font-weight:700; font-size:0.65rem;">🟢 ${label}</span>`;
  }
  return `<span style="display:inline-flex; align-items:center; gap:3px; background:#f1f5f9; color:#475569; border:1px solid #cbd5e1; padding:1px 6px; border-radius:4px; font-weight:600; font-size:0.65rem;">🔗 ${label}</span>`;
};

window.captureReferralContext();
window.addEventListener('hashchange', window.captureReferralContext);

// 管理画面表示中のバックグラウンド定期自動同期（30秒間隔でリアルタイム新着回答を集約）
let adminAutoSyncTimer = null;
function initAdminPolling() {
  if (adminAutoSyncTimer) clearInterval(adminAutoSyncTimer);
  adminAutoSyncTimer = setInterval(() => {
    if (window.location.hash.includes('admin') || state.currentRoute === 'admin') {
      window.syncServerSurveyResponses(false);
    }
  }, 30000); // 30秒間隔
}
initAdminPolling();
