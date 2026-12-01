-- ============================================================================
-- KidsRide 永続データベース構築SQL（Supabase SQL Editor 実行用）
-- 対象: アンケート回答(survey_responses) / アクセス解析(analytics_events) / 自動停止防止ヘルスチェック(health_checks)
-- ============================================================================

-- 1. アンケート回答テーブル（PC・Mobile完全リアルタイム同期用）
CREATE TABLE IF NOT EXISTS public.survey_responses (
  id TEXT PRIMARY KEY,
  submitted_at TEXT,
  name TEXT DEFAULT '',
  area TEXT DEFAULT '',
  living_area TEXT DEFAULT '',
  kindergarten TEXT DEFAULT '',
  email TEXT DEFAULT '',
  visitor_id TEXT DEFAULT '',
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 検索・ソート高速化インデックス
CREATE INDEX IF NOT EXISTS idx_survey_responses_created_at
  ON public.survey_responses (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_survey_responses_visitor_id
  ON public.survey_responses (visitor_id);

-- 2. アクセス解析イベントテーブル（拠点・園別QRコード解析の永続化）
CREATE TABLE IF NOT EXISTS public.analytics_events (
  id TEXT PRIMARY KEY,
  timestamp TEXT,
  path TEXT DEFAULT '/',
  source TEXT DEFAULT 'direct',
  referrer TEXT DEFAULT 'direct',
  device TEXT DEFAULT '',
  city TEXT DEFAULT '東京都三鷹市',
  visitor_id TEXT DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_analytics_events_created_at
  ON public.analytics_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_events_visitor_id
  ON public.analytics_events (visitor_id);

-- 3. 自動停止（Pause）防止用ヘルスチェックテーブル
CREATE TABLE IF NOT EXISTS public.health_checks (
  id INTEGER PRIMARY KEY DEFAULT 1,
  last_ping_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL DEFAULT 'ok',
  survey_count INTEGER NOT NULL DEFAULT 0,
  note TEXT DEFAULT 'Vercel Cron Keep-Alive'
);

-- 初期レコード投入
INSERT INTO public.health_checks (id, last_ping_at, status, survey_count, note)
VALUES (1, NOW(), 'ok', 0, 'Initial setup')
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- セキュリティ設定（Row Level Security: RLS）
-- ブラウザ（anonキー）からの直接読み書きをブロックし、
-- VercelサーバーレスAPI（service_roleキー）経由のみ安全にアクセスさせる
-- ============================================================================
ALTER TABLE public.survey_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analytics_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.health_checks ENABLE ROW LEVEL SECURITY;

-- 既存ポリシーがあれば一旦クリア（再実行時のエラー防止）
DROP POLICY IF EXISTS "Deny anon direct access survey_responses" ON public.survey_responses;
DROP POLICY IF EXISTS "Deny anon direct access analytics_events" ON public.analytics_events;
DROP POLICY IF EXISTS "Deny anon direct access health_checks" ON public.health_checks;

-- service_role は RLS を自動的にバイパスするため、anon に対する全拒否（ポリシー未付与）で安全に保護される
-- 確認用コメント: テーブル作成完了
SELECT 'KidsRide Supabase schema setup completed successfully!' AS result;
