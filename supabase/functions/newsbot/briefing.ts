// supabase/functions/newsbot/briefing.ts
// src/app/api/cron/daily-briefing/route.ts 의 Deno 판.
// 사이트(Vercel)가 멈춘 동안에는 상세 링크 대신 오늘 기사 제목 몇 개를 함께 보낸다.
import { supabase } from './db.ts'
import { MAIN_MENU } from './bot.ts'
import { decodeEntities, htmlEscape } from './shared.ts'

/** 사이트가 다시 열리면 true 로 바꾸고 재배포 (또는 Vercel 판으로 복귀) */
const SITE_AVAILABLE = false
const SITE_URL = 'https://filterwise.vercel.app'
const HEADLINE_COUNT = 5

const kstYmd = (d: Date) => new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)

async function getStockInfo(code = '003530') {
  try {
    const res = await fetch(`https://m.stock.naver.com/api/stock/${code}/price?pageSize=1&page=1`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    })
    const rows = await res.json()
    const row = Array.isArray(rows) ? rows[0] : null
    if (!row) return null
    const price = parseInt(String(row.closePrice ?? '').replace(/,/g, ''), 10)
    const diff = parseInt(String(row.compareToPreviousClosePrice ?? '').replace(/,/g, ''), 10)
    const rate = Number(row.fluctuationsRatio ?? NaN).toFixed(2)
    const date = String(row.localTradedAt ?? '').replace(/-/g, '.')
    if (!Number.isFinite(price) || !Number.isFinite(diff) || rate === 'NaN' || date.length !== 10) return null
    return { price, diff, rate, date }
  } catch (e) {
    console.error('[newsbot briefing] stock fetch failed:', e)
    return null
  }
}

export async function sendBriefing(opts: { onlyChatId?: string } = {}) {
  let subscriberIds: string[]
  if (opts.onlyChatId) {
    subscriberIds = [opts.onlyChatId]
  } else {
    const { data } = await supabase.from('telegram_subscribers').select('chat_id').eq('is_active', true)
    subscriberIds = (data ?? []).map((s) => String(s.chat_id))
  }
  if (subscriberIds.length === 0) return { message: 'No subscribers' }

  const now = new Date()
  const todayLabel = kstYmd(now)
  const yesterdayLabel = kstYmd(new Date(now.getTime() - 24 * 3600 * 1000))

  const { count: todayCount } = await supabase
    .from('news_articles')
    .select('*', { count: 'exact', head: true })
    .gte('published_at', `${todayLabel}T00:00:00+09:00`)
    .lte('published_at', `${todayLabel}T23:59:59+09:00`)
  const { count: yesterdayCount } = await supabase
    .from('news_articles')
    .select('*', { count: 'exact', head: true })
    .gte('published_at', `${yesterdayLabel}T00:00:00+09:00`)
    .lte('published_at', `${yesterdayLabel}T23:59:59+09:00`)
  const newsCount = todayCount || 0
  const diffCount = newsCount - (yesterdayCount || 0)
  const diffNewsStr = `(전일비 ${diffCount > 0 ? '+' : ''}${diffCount})`

  const stock = await getStockInfo()
  let stockStr: string
  if (stock) {
    const sign = stock.diff > 0 ? '+' : ''
    stockStr = `📈 한화투자증권 주가 (${stock.date.slice(5)} 기준)\n   └ ${stock.price.toLocaleString('ko-KR')}원 ${sign}${stock.diff} (${sign}${stock.rate}%)`
  } else {
    stockStr = `📈 주가 정보\n   └ 정보 수신 실패`
  }

  if (newsCount === 0) {
    return { success: true, query_date: todayLabel, news_count: 0, send_result: { total_targets: subscriberIds.length, success: 0, failed: 0 } }
  }

  let tail: string
  if (SITE_AVAILABLE) {
    tail = `👇 아래 링크에서 상세 내용을 확인하세요.\n<a href="${SITE_URL}/news/daily-summary?date=${todayLabel}">🔗 오늘의 브리핑 보러가기</a>`
  } else {
    const { data: heads } = await supabase
      .from('news_articles')
      .select('title, source_url')
      .gte('published_at', `${todayLabel}T00:00:00+09:00`)
      .lte('published_at', `${todayLabel}T23:59:59+09:00`)
      .order('published_at', { ascending: false })
      .limit(HEADLINE_COUNT)
    const lines = (heads ?? []).map((h) => `• <a href="${h.source_url}">${htmlEscape(decodeEntities(String(h.title)))}</a>`)
    tail = `🗞 <b>최근 기사</b>\n${lines.join('\n')}\n\n※ 브리핑 웹페이지는 점검 중입니다 (12/25 재개 예정)`
  }

  const message =
    `🌅 <b>[오늘의 뉴스 브리핑]</b>\n\n` +
    `📅 기준: ${todayLabel}\n\n` +
    `📰 발행된 뉴스: 총 ${newsCount}건 ${diffNewsStr}\n\n` +
    `${stockStr}\n\n` +
    tail

  const token = Deno.env.get('TELEGRAM_BOT_TOKEN')
  const results = await Promise.all(
    subscriberIds.map(async (chat_id) => {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id, text: message, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: MAIN_MENU }),
        })
        const j = await res.json()
        return j.ok ? { success: true, chat_id } : { success: false, chat_id, reason: String(j.description) }
      } catch (e) {
        return { success: false, chat_id, reason: e instanceof Error ? e.message : 'Network Error' }
      }
    }),
  )
  const failed = results.filter((r) => !r.success)
  return {
    success: true,
    query_date: todayLabel,
    news_count: newsCount,
    send_result: { total_targets: subscriberIds.length, success: results.length - failed.length, failed: failed.length, failed_details: failed },
  }
}
