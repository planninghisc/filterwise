// supabase/functions/newsbot/collect.ts
// src/lib/news/collect.ts + ingestNaver.ts 의 Deno 판.
// 바뀐 점 (CPU 절약): 네이버 검색 결과 중 이미 저장된 기사는 본문 페이지를 불러오지 않는다.
//   예전에는 매 5분마다 30건의 본문을 전부 내려받아 파싱한 뒤에 중복을 확인해서 CPU 대부분이 헛수고였다.
import { createHash } from 'node:crypto'
import * as cheerio from 'npm:cheerio@1.0.0'
import { supabase } from './db.ts'
import { MAIN_MENU } from './bot.ts'
import { BASE_KEYWORDS, alertConditionOf, decodeEntities, htmlEscape, isSameStory, titleBigrams } from './shared.ts'

const SAME_STORY_SUPPRESS_MS = 24 * 3600 * 1000
const DELIVERY_RETENTION_MS = 3 * 24 * 3600 * 1000
/** 발행된 지 이 시간이 지난 기사는 새로 저장돼도 알림을 보내지 않는다 (재가동 직후 밀린 기사 알림 폭주 방지) */
const ALERT_MAX_AGE_MS = 6 * 3600 * 1000
/** 한 번 실행에서 본문을 받아 저장하는 새 기사 최대 수 (평소 5분 사이 새 기사는 0~3건) */
const MAX_NEW_PER_RUN = 10

const KST_OFFSET_MS = 9 * 3600 * 1000
const NIGHT_START_HOUR = 23
const NIGHT_END_HOUR = 6
const DIGEST_SEND_MINUTES = 15

function kstClock(now: Date) {
  const kst = new Date(now.getTime() + KST_OFFSET_MS)
  return { hour: kst.getUTCHours(), minute: kst.getUTCMinutes(), kst }
}
export function isNightHours(now = new Date()) {
  const { hour } = kstClock(now)
  return hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR
}
export function isNightDigestTime(now = new Date()) {
  const { hour, minute } = kstClock(now)
  return hour === NIGHT_END_HOUR && minute < DIGEST_SEND_MINUTES
}
export function lastNightWindow(now = new Date()) {
  const { kst } = kstClock(now)
  const nightEnd = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), NIGHT_END_HOUR) - KST_OFFSET_MS
  const end = now.getTime() >= nightEnd ? nightEnd : nightEnd - 24 * 3600 * 1000
  const hours = 24 - NIGHT_START_HOUR + NIGHT_END_HOUR
  return { from: new Date(end - hours * 3600 * 1000).toISOString(), to: new Date(end).toISOString() }
}

export type SavedArticle = {
  title: string
  content: string | null
  publisher: string
  source_url: string
  published_at: string
  title_hash: string
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const stripTags = (s: string) => String(s ?? '').replace(/<[^>]*>?/gm, '')

// ---------- 네이버 검색 + 본문 추출 ----------
const CONTENT_SELECTORS = [
  '#dic_area', '#article-view-content-div', '#articleText', '#news_body_id', '.article_body', '.article-body',
  '#articleBody', '.view_txt', '.view_con', '.news_view', '#txt_area', '.cnt_view', '#textBody', '.news_content',
  '.article_view', 'div[itemprop="articleBody"]',
]

type NaverItem = { title: string; link: string; description: string; pubDate: string }

async function searchNaver(keyword: string, display = 10): Promise<NaverItem[]> {
  const res = await fetch(
    `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(keyword)}&display=${display}&start=1&sort=date`,
    {
      headers: {
        'X-Naver-Client-Id': Deno.env.get('NAVER_CLIENT_ID') ?? '',
        'X-Naver-Client-Secret': Deno.env.get('NAVER_CLIENT_SECRET') ?? '',
      },
      signal: AbortSignal.timeout(10000),
    },
  )
  if (!res.ok) throw new Error(`Naver search ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const data = await res.json()
  return (data.items ?? []) as NaverItem[]
}

async function fetchHtml(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(10000),
    })
    const buf = new Uint8Array(await res.arrayBuffer())
    const ctype = (res.headers.get('content-type') ?? '').toLowerCase()
    const head = new TextDecoder('latin1').decode(buf.slice(0, 2000)).toLowerCase()
    const isKr = /euc-kr|ks_c_5601|cp949/.test(ctype) || (!/charset=utf-8/.test(ctype) && /charset=["']?(euc-kr|ks_c_5601|cp949)/.test(head))
    return new TextDecoder(isKr ? 'euc-kr' : 'utf-8').decode(buf)
  } catch {
    console.error(`[newsbot] fetch error: ${url}`)
    return ''
  }
}

function extractBody(html: string): string {
  if (!html) return ''
  const $ = cheerio.load(html)
  $('script, style, nav, header, footer, .ad, .advertisement, iframe, .related_news, .img_desc, .caption').remove()
  for (const selector of CONTENT_SELECTORS) {
    const text = $(selector).text().trim()
    if (text.length > 50) return text
  }
  let pText = ''
  $('p').each((_, el) => {
    const t = $(el).text().trim()
    if (t.length > 20) pText += t + ' '
  })
  return pText.length > 50 ? pText.trim() : ''
}

/** 기본 키워드로 최신 기사를 검색해 새 기사만 저장하고, 저장된 기사를 반환 */
export async function collectBaseNews(opts: { dryRun?: boolean } = {}) {
  const saved: SavedArticle[] = []
  const logs: Array<{ keyword: string; fetched: number; new_saved: number; error?: string }> = []
  const seen = new Set<string>()
  let bodyCount = 0

  for (const keyword of BASE_KEYWORDS) {
    let items: NaverItem[] = []
    try {
      items = await searchNaver(keyword)
    } catch (e) {
      logs.push({ keyword, fetched: 0, new_saved: 0, error: e instanceof Error ? e.message : String(e) })
      continue
    }

    const candidates = items
      .map((item) => ({ item, title: stripTags(item.title), hash: '' }))
      .map((c) => ({ ...c, hash: md5(c.title) }))
      .filter((c) => {
        if (!c.item.link || seen.has(c.item.link) || seen.has(c.hash)) return false
        seen.add(c.item.link)
        seen.add(c.hash)
        return true
      })

    // 이미 저장된 기사 한 번에 확인 (본문을 받기 전에)
    const known = new Set<string>()
    if (candidates.length > 0) {
      const [byUrl, byHash] = await Promise.all([
        supabase.from('news_articles').select('source_url').in('source_url', candidates.map((c) => c.item.link)),
        supabase.from('news_articles').select('title_hash').in('title_hash', candidates.map((c) => c.hash)),
      ])
      if (byUrl.error) throw byUrl.error
      if (byHash.error) throw byHash.error
      for (const r of byUrl.data ?? []) known.add(r.source_url as string)
      for (const r of byHash.data ?? []) known.add(r.title_hash as string)
    }
    // 한 번에 본문을 받는 기사 수 제한 (무료 플랜 함수 CPU 한도 2초 보호). 남은 기사는 다음 실행(5분 뒤)에 저장된다
    const fresh = candidates.filter((c) => !known.has(c.item.link) && !known.has(c.hash)).slice(0, Math.max(0, MAX_NEW_PER_RUN - bodyCount))
    bodyCount += fresh.length

    const articlesToSave: SavedArticle[] = await Promise.all(
      fresh.map(async ({ item, title, hash }) => {
        const body = extractBody(await fetchHtml(item.link))
        return {
          title,
          content: body || stripTags(item.description),
          publisher: 'Naver Search',
          source_url: item.link,
          published_at: new Date(item.pubDate).toISOString(),
          title_hash: hash,
        }
      }),
    )

    if (articlesToSave.length > 0 && opts.dryRun) {
      saved.push(...articlesToSave)
    } else if (articlesToSave.length > 0) {
      const { error } = await supabase.from('news_articles').insert(articlesToSave)
      if (error) console.error(`[newsbot collect] insert failed (${keyword}):`, error)
      else saved.push(...articlesToSave)
    }
    logs.push({ keyword, fetched: items.length, new_saved: articlesToSave.length })
  }
  return { saved, logs }
}

// ---------- 알림 ----------
function normalizeForMatch(input: string): string {
  return input.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function matchesAlertFilter(article: { title?: string | null; content?: string | null }, filter: string | null): boolean {
  const raw = (filter ?? '').trim()
  if (!raw) return true
  const hayRaw = `${article.title ?? ''}\n${article.content ?? ''}`.toLowerCase()
  const hayNorm = normalizeForMatch(hayRaw)
  const hasTerm = (term: string) => {
    const t = term.trim().toLowerCase()
    if (!t) return false
    if (hayRaw.includes(t)) return true
    const tNorm = normalizeForMatch(t)
    return tNorm.length > 0 && hayNorm.includes(tNorm)
  }
  if (raw.includes('|')) {
    const anyTerms = raw.split('|').map((s) => s.trim().toLowerCase()).filter(Boolean)
    return anyTerms.length === 0 || anyTerms.some(hasTerm)
  }
  if (raw.includes(',') || raw.includes('，')) {
    const anyTerms = raw.split(/[，,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    return anyTerms.length === 0 || anyTerms.some(hasTerm)
  }
  const allTerms = raw.split(/\s+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
  return allTerms.length === 0 || allTerms.every(hasTerm)
}

type AlertArticle = { title: string; content: string | null; source_url: string; published_at?: string }

export async function sendKeywordAlerts(
  input: AlertArticle[],
  opts: { dryRun?: boolean; onlyChatId?: string; nightDigest?: boolean; ignoreAge?: boolean } = {},
) {
  const result = {
    conditions: [] as string[],
    matched: [] as Array<{ title: string; source_url: string; condition: string }>,
    personal_matched: [] as Array<{ chat_id: string; title: string; condition: string }>,
    too_old: 0,
    suppressed: 0,
    night_held: 0,
    matched_new_articles: 0,
    total_targets: 0,
    sent: 0,
    failed: 0,
    failed_details: [] as Array<{ chat_id: string; reason: string }>,
  }
  const cutoff = Date.now() - ALERT_MAX_AGE_MS
  const saved = opts.ignoreAge
    ? input
    : input.filter((a) => !a.published_at || new Date(a.published_at).getTime() >= cutoff)
  result.too_old = input.length - saved.length
  if (saved.length === 0) return result

  const { data: keywordRows, error: keywordErr } = await supabase
    .from('alert_keywords')
    .select('keyword, alert_filter')
    .order('created_at', { ascending: false })
  if (keywordErr) throw keywordErr
  const conditions = Array.from(new Set((keywordRows ?? []).map(alertConditionOf).filter(Boolean)))
  result.conditions = conditions

  let chatIds: string[]
  if (opts.onlyChatId) {
    chatIds = [opts.onlyChatId]
  } else {
    const { data: subs, error: subsErr } = await supabase
      .from('telegram_subscribers')
      .select('chat_id, night_mode')
      .eq('is_active', true)
    if (subsErr) throw subsErr
    const rows = (subs ?? []) as Array<{ chat_id: string; night_mode: boolean | null }>
    if (opts.nightDigest) {
      chatIds = rows.filter((s) => s.night_mode).map((s) => String(s.chat_id))
    } else if (isNightHours()) {
      result.night_held = rows.filter((s) => s.night_mode).length
      chatIds = rows.filter((s) => !s.night_mode).map((s) => String(s.chat_id))
    } else {
      chatIds = rows.map((s) => String(s.chat_id))
    }
  }

  const personalByChat = new Map<string, string[]>()
  if (chatIds.length > 0) {
    const { data: personalRows, error: personalErr } = await supabase
      .from('chat_alert_keywords')
      .select('chat_id, keyword')
      .in('chat_id', chatIds)
    if (personalErr) throw personalErr
    for (const r of (personalRows ?? []) as Array<{ chat_id: string; keyword: string }>) {
      const list = personalByChat.get(String(r.chat_id)) ?? []
      list.push(r.keyword)
      personalByChat.set(String(r.chat_id), list)
    }
  }

  const commonMatches: Array<{ article: AlertArticle; label: string }> = []
  for (const article of saved) {
    const condition = conditions.find((c) => matchesAlertFilter(article, c))
    if (condition) {
      commonMatches.push({ article, label: `공용: ${condition}` })
      result.matched.push({ title: article.title, source_url: article.source_url, condition })
    }
  }
  const commonUrls = new Set(commonMatches.map((m) => m.article.source_url))

  const recentByChat = new Map<string, Set<string>[]>()
  if (chatIds.length > 0) {
    const since = new Date(Date.now() - SAME_STORY_SUPPRESS_MS).toISOString()
    const { data: sentRows, error: sentErr } = await supabase
      .from('alert_deliveries')
      .select('chat_id, title')
      .in('chat_id', chatIds)
      .gte('sent_at', since)
    if (sentErr) throw sentErr
    for (const r of (sentRows ?? []) as Array<{ chat_id: string; title: string }>) {
      const list = recentByChat.get(String(r.chat_id)) ?? []
      list.push(titleBigrams(r.title))
      recentByChat.set(String(r.chat_id), list)
    }
  }

  type StoryGroup = { article: AlertArticle; label: string; bigrams: Set<string>; titles: string[] }
  const messages: Array<{ chatId: string; groups: StoryGroup[] }> = []
  for (const chatId of chatIds) {
    const items = [...commonMatches]
    for (const keyword of personalByChat.get(chatId) ?? []) {
      for (const article of saved) {
        if (commonUrls.has(article.source_url) || items.some((i) => i.article.source_url === article.source_url)) continue
        if (matchesAlertFilter(article, keyword)) {
          items.push({ article, label: `내 키워드: ${keyword}` })
          result.personal_matched.push({ chat_id: chatId, title: article.title, condition: keyword })
        }
      }
    }
    const recent = recentByChat.get(chatId) ?? []
    const groups: StoryGroup[] = []
    for (const item of items) {
      const bigrams = titleBigrams(item.article.title)
      if (recent.some((r) => isSameStory(r, bigrams))) {
        result.suppressed += 1
        continue
      }
      const same = groups.find((g) => isSameStory(g.bigrams, bigrams))
      if (same) same.titles.push(item.article.title)
      else groups.push({ ...item, bigrams, titles: [item.article.title] })
    }
    if (groups.length > 0) messages.push({ chatId, groups: groups.slice(0, 20) })
  }

  result.matched_new_articles = new Set(messages.flatMap((m) => m.groups.map((g) => g.article.source_url))).size
  result.total_targets = messages.length
  if (messages.length === 0 || opts.dryRun) return result

  const token = Deno.env.get('TELEGRAM_BOT_TOKEN')
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN missing')

  const results = await Promise.all(
    messages.map(async ({ chatId, groups }) => {
      const lines = groups.map(({ article, label, titles }) => {
        const more = titles.length > 1 ? ` (외 ${titles.length - 1}건)` : ''
        return `• <a href="${article.source_url}">${htmlEscape(decodeEntities(article.title))}</a>${more} [${htmlEscape(label)}]`
      })
      const header = opts.nightDigest ? `🌙 <b>밤사이 키워드 뉴스</b> (23시~6시)` : `🚨 <b>키워드 뉴스 알림</b>`
      const msg = `${header}\n\n${lines.join('\n')}\n\n기준 키워드 건수: ${groups.length}건`
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: msg, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: MAIN_MENU }),
        })
        const j = await res.json()
        if (res.ok && j?.ok) return { ok: true as const, chatId }
        return { ok: false as const, chatId, reason: String(j?.description ?? `HTTP ${res.status}`) }
      } catch (e) {
        return { ok: false as const, chatId, reason: e instanceof Error ? e.message : 'network error' }
      }
    }),
  )
  for (const r of results) {
    if (r.ok) result.sent += 1
    else result.failed_details.push({ chat_id: r.chatId, reason: r.reason })
  }
  result.failed = result.failed_details.length

  if (!opts.onlyChatId) {
    const sentChats = new Set(results.filter((r) => r.ok).map((r) => r.chatId))
    const rows = messages
      .filter((m) => sentChats.has(m.chatId))
      .flatMap((m) => m.groups.flatMap((g) => g.titles.map((title) => ({ chat_id: m.chatId, title }))))
    if (rows.length > 0) {
      const { error } = await supabase.from('alert_deliveries').insert(rows)
      if (error) console.error('[newsbot alert] record deliveries failed:', error)
    }
    const keepFrom = new Date(Date.now() - DELIVERY_RETENTION_MS).toISOString()
    const { error: cleanupErr } = await supabase.from('alert_deliveries').delete().lt('sent_at', keepFrom)
    if (cleanupErr) console.error('[newsbot alert] cleanup deliveries failed:', cleanupErr)
  }
  return result
}
