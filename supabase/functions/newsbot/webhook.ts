// supabase/functions/newsbot/webhook.ts
// src/app/api/telegram/webhook/route.ts 의 Deno 판 (처리 순서·문구 동일)
import { supabase } from './db.ts'
import {
  MAIN_MENU,
  REMOVE_MENU,
  clearPending,
  handleCallbackQuery,
  handleKeywordCommand,
  handleKeywordText,
  parseCommand,
  sendMessage,
} from './bot.ts'

const DEFAULT_START_MESSAGE = `
🎉 <b>환영합니다! 뉴스 알림 구독이 완료되었습니다.</b>

뉴스 알림봇은 두 가지 기능을 제공합니다.

<b>📌 ① 매일 오후 5시 오늘의 뉴스 브리핑</b>
당일 기준 "한화투자증권" 관련 모든 뉴스 및 주가

<b>📌 ② 등록 키워드를 통한 실시간 알림</b>
등록된 뉴스 키워드에 맞춰 ⏰5분마다 최신 소식을 전해드립니다.

💡 현재 등록 키워드
전산장애,전산오류,장애,오류,민원,소송,금융감독원,금감원

💡 나만의 키워드도 등록할 수 있습니다.
채팅창 아래 <b>➕ 키워드 추가</b> 버튼을 눌러보세요.

알림을 끄고 싶으시면 <code>/stop</code>을 입력해주세요.
`.trim()

function toText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

async function getStartMessageTemplate() {
  const { data, error } = await supabase
    .from('telegram_bot_settings')
    .select('start_message_template')
    .eq('id', 'default')
    .maybeSingle()
  if (error) {
    console.error('[newsbot webhook] read start message template failed:', error)
    return DEFAULT_START_MESSAGE
  }
  const text = String(data?.start_message_template ?? '').trim()
  return text || DEFAULT_START_MESSAGE
}

// deno-lint-ignore no-explicit-any
export async function handleUpdate(update: any) {
  if (update?.callback_query) {
    await handleCallbackQuery(update.callback_query)
    return
  }
  if (!update?.message) return

  const { chat, text, caption, from } = update.message
  const chatId = String(chat.id)
  const textValue = toText(text) ?? toText(caption)
  const parsed = textValue ? parseCommand(textValue) : null
  const command = parsed?.cmd ?? null

  if (command === '/start') {
    const { error } = await supabase
      .from('telegram_subscribers')
      .upsert({ chat_id: chatId, first_name: from?.first_name, username: from?.username, is_active: true })
    if (error) {
      console.error('[newsbot webhook] subscribe upsert failed:', error)
      await sendMessage(chatId, '⚠️ 구독 처리 중 오류가 발생했습니다. 관리자에게 문의해주세요.')
    } else {
      await sendMessage(chatId, await getStartMessageTemplate(), MAIN_MENU)
    }
  } else if (command === '/stop') {
    const { error } = await supabase.from('telegram_subscribers').update({ is_active: false }).eq('chat_id', chatId)
    if (error) {
      console.error('[newsbot webhook] unsubscribe update failed:', error)
      await sendMessage(chatId, '⚠️ 알림 중지 처리 중 오류가 발생했습니다. 관리자에게 문의해주세요.')
    } else {
      await clearPending(chatId)
      await sendMessage(chatId, '🔕 <b>알림이 중지되었습니다.</b>\n다시 받으려면 <code>/start</code>를 입력하세요.', REMOVE_MENU)
    }
  } else if (parsed && (await handleKeywordCommand(chatId, parsed.cmd, parsed.args))) {
    // handled
  } else if (!parsed && textValue && (await handleKeywordText(chatId, textValue))) {
    // handled
  } else if (textValue) {
    const { error } = await supabase.from('telegram_inbox').insert({
      chat_id: chatId,
      first_name: from?.first_name ?? null,
      username: from?.username ?? null,
      text: textValue,
      is_read: false,
    })
    if (error) {
      console.error('[newsbot webhook] inbox insert failed:', error)
      await sendMessage(chatId, '⚠️ 관리자 전달 저장에 실패했습니다. 잠시 후 다시 시도해주세요.')
    } else {
      await sendMessage(chatId, '📩 메시지 확인했습니다. 관리자에게 전달할게요.')
    }
  }
}
