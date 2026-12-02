// supabase/functions/newsbot/shared.ts
// src/lib/news/keywords.ts, similarity.ts 와 같은 내용 (Deno 에서 쓰기 위해 복사)

export const BASE_KEYWORDS = ['한화투자증권', '한화증권', '한화證'] as const

export function alertConditionOf(row: { keyword?: string | null; alert_filter?: string | null }): string {
  return String(row.alert_filter ?? '').trim() || String(row.keyword ?? '').trim()
}

export const SAME_STORY_THRESHOLD = 0.3

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#039': "'" }

export function decodeEntities(s: string): string {
  return s.replace(/&(#?[a-z0-9]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
}

function normalizeTitle(title: string): string {
  return decodeEntities(title)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase()
}

export function titleBigrams(title: string): Set<string> {
  const s = normalizeTitle(title)
  const out = new Set<string>()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

export function isSameStory(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false
  let common = 0
  for (const x of a) if (b.has(x)) common++
  return common / (a.size + b.size - common) >= SAME_STORY_THRESHOLD
}

export function htmlEscape(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
