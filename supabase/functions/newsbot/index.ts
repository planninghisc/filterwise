// supabase/functions/newsbot/index.ts
// 뉴스봇 (Supabase Edge Function 판)
// Vercel 이 무료 사용량(Fluid Active CPU) 초과로 정지된 동안(2026-11-25 ~ 12-25) 뉴스봇만 Supabase 에서 돌리기 위한 것.
// Vercel 쪽 원본: src/lib/news/collect.ts, src/lib/telegram/bot.ts, src/app/api/telegram/webhook, src/app/api/cron/*
//
// 경로 (모두 POST/GET 같은 주소, verify_jwt=false 로 배포하고 아래에서 직접 인증):
//   텔레그램 웹훅:  X-Telegram-Bot-Api-Secret-Token 헤더 = TELEGRAM_WEBHOOK_SECRET
//   ?job=collect   5분 수집·알림 (pg_cron), X-Cron-Secret = NEWSBOT_CRON_SECRET
//   ?job=briefing  오후 5시 브리핑 (pg_cron)
//   ?job=webhook-setup / webhook-info   텔레그램 웹훅을 이 함수로 연결 (사내망에서 api.telegram.org 가 막혀 있어 함수가 대신 호출)
//   테스트: ?job=collect&dry=1 | &test_chat_id=<id> | &recheck_hours=<n> | &night_digest=1
//           ?job=briefing&test_chat_id=<id>
import { supabase } from './db.ts'
import { collectBaseNews, isNightDigestTime, lastNightWindow, sendKeywordAlerts } from './collect.ts'
import { handleUpdate } from './webhook.ts'
import { sendBriefing } from './briefing.ts'
import { BOT_COMMANDS, callTelegram } from './bot.ts'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function cronAuthorized(req: Request) {
  const expected = (Deno.env.get('NEWSBOT_CRON_SECRET') ?? '').trim()
  if (!expected) return false
  const auth = (req.headers.get('authorization') ?? '').replace(/^bearer\s+/i, '').trim()
  return req.headers.get('x-cron-secret') === expected || auth === expected
}

async function loadNightArticles() {
  const { from, to } = lastNightWindow()
  const { data, error } = await supabase
    .from('news_articles')
    .select('title, content, source_url')
    .gte('fetched_at', from)
    .lt('fetched_at', to)
    .order('fetched_at', { ascending: true })
  if (error) throw error
  return data ?? []
}

async function runCollect(params: URLSearchParams) {
  const testChatId = (params.get('test_chat_id') ?? '').trim() || undefined
  const dryRun = params.get('dry') === '1' || !!testChatId
  const recheckHours = Number(params.get('recheck_hours') ?? '')

  if (params.get('night_digest') === '1') {
    if (!dryRun) return { error: 'night_digest requires dry=1 or test_chat_id' }
    const articles = await loadNightArticles()
    const telegram = await sendKeywordAlerts(articles, { dryRun: !testChatId, onlyChatId: testChatId, nightDigest: true })
    return { success: true, mode: 'night_digest', window: lastNightWindow(), checked: articles.length, telegram }
  }

  if (recheckHours > 0) {
    if (!dryRun) return { error: 'recheck_hours requires dry=1 or test_chat_id' }
    const since = new Date(Date.now() - Math.min(recheckHours, 24 * 7) * 3600 * 1000).toISOString()
    const { data, error } = await supabase
      .from('news_articles')
      .select('title, content, source_url')
      .gte('published_at', since)
      .order('published_at', { ascending: false })
    if (error) throw error
    const telegram = await sendKeywordAlerts(data ?? [], { dryRun: !testChatId, onlyChatId: testChatId, ignoreAge: true })
    return { success: true, mode: 'recheck', checked: data?.length ?? 0, telegram }
  }

  const started = Date.now()
  const { saved, logs } = await collectBaseNews({ dryRun })
  const telegram = await sendKeywordAlerts(saved, { dryRun: dryRun && !testChatId, onlyChatId: testChatId })
  let night_digest = null
  if (!dryRun && isNightDigestTime()) {
    night_digest = await sendKeywordAlerts(await loadNightArticles(), { nightDigest: true, ignoreAge: true })
  }
  return { success: true, dry_run: dryRun, ms: Date.now() - started, logs, telegram, night_digest }
}

Deno.serve(async (req) => {
  const url = new URL(req.url)
  const job = url.searchParams.get('job')

  // 1) 텔레그램 웹훅
  if (!job) {
    if (req.method !== 'POST') return json({ ok: true, service: 'newsbot' })
    const expected = (Deno.env.get('TELEGRAM_WEBHOOK_SECRET') ?? '').trim()
    if (!expected || req.headers.get('x-telegram-bot-api-secret-token') !== expected) {
      return json({ ok: false, error: 'Unauthorized' }, 401)
    }
    try {
      await handleUpdate(await req.json())
    } catch (e) {
      console.error('[newsbot webhook] error:', e)
    }
    // 텔레그램이 같은 업데이트를 계속 재전송하지 않도록 항상 200
    return json({ ok: true })
  }

  // 2) 크론/관리 작업
  if (!cronAuthorized(req)) return json({ error: 'Unauthorized' }, 401)
  try {
    const isTest = url.searchParams.has('dry') || url.searchParams.has('test_chat_id') || url.searchParams.has('recheck_hours') || url.searchParams.has('night_digest')

    if (job === 'collect') {
      // pg_cron(pg_net)은 응답을 오래 기다리지 않으므로, 실제 운영 호출은 바로 202 를 주고 뒤에서 실행한다
      if (!isTest && url.searchParams.get('wait') !== '1') {
        // @ts-ignore EdgeRuntime is provided by Supabase
        EdgeRuntime.waitUntil(
          runCollect(url.searchParams)
            .then((r) => console.log('[newsbot collect]', JSON.stringify(r)))
            .catch((e) => console.error('[newsbot collect] failed:', e)),
        )
        return json({ accepted: true }, 202)
      }
      return json(await runCollect(url.searchParams))
    }

    if (job === 'briefing') {
      const testChatId = (url.searchParams.get('test_chat_id') ?? '').trim() || undefined
      return json(await sendBriefing({ onlyChatId: testChatId }))
    }

    if (job === 'webhook-setup') {
      const hookUrl = `${Deno.env.get('SUPABASE_URL')}/functions/v1/newsbot`
      const setWebhook = await callTelegram('setWebhook', {
        url: hookUrl,
        secret_token: Deno.env.get('TELEGRAM_WEBHOOK_SECRET'),
        allowed_updates: ['message', 'callback_query'],
      })
      const setCommands = await callTelegram('setMyCommands', { commands: BOT_COMMANDS })
      return json({ hookUrl, setWebhook, setCommands })
    }

    if (job === 'webhook-info') {
      return json(await callTelegram('getWebhookInfo', {}))
    }

    return json({ error: `unknown job ${job}` }, 400)
  } catch (e) {
    console.error('[newsbot] error:', e)
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
