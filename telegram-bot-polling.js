'use strict';

const crypto = require('node:crypto');

function digestPairCode(value) {
  return crypto.createHash('sha256').update(String(value || '').trim().toUpperCase()).digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function createTelegramBotPoller(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const apiBase = String(options.apiBase || 'https://api.telegram.org').replace(/\/+$/, '');
  const getBot = typeof options.getBot === 'function' ? options.getBot : () => ({});
  const getPairing = typeof options.getPairing === 'function' ? options.getPairing : () => null;
  const linkChat = typeof options.linkChat === 'function' ? options.linkChat : async () => ({ ok: false });
  const markConfirmation = typeof options.markConfirmation === 'function' ? options.markConfirmation : async () => {};
  const loadOffset = typeof options.loadOffset === 'function' ? options.loadOffset : () => 0;
  const saveOffset = typeof options.saveOffset === 'function' ? options.saveOffset : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};
  const pollTimeoutSeconds = Math.max(1, Math.min(20, Number(options.pollTimeoutSeconds) || 15));
  const requestTimeoutMs = Math.max(5000, pollTimeoutSeconds * 1000 + 7000);
  const retryMs = Math.max(500, Number(options.retryMs) || 1200);

  let started = false;
  let busy = false;
  let prepared = false;
  let preparedToken = '';
  let timer = null;
  let updateOffset = Math.max(0, Number(loadOffset()) || 0);
  let lastError = '';
  let lastUpdateAt = '';

  async function api(method, payload = {}, timeoutMs = 9000, tokenOverride = '') {
    const bot = getBot() || {};
    const token = String(tokenOverride || bot.token || '').trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return { ok: false, error: 'Bot Token غير صالح أو غير محفوظ.' };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const body = await response.text();
      let data = {};
      try { data = body ? JSON.parse(body) : {}; } catch (_) { data = { description: body }; }
      return { ok: !!(response.ok && data.ok === true), status: response.status, description: String(data.description || ''), result: data.result };
    } catch (error) {
      return { ok: false, error: error && error.name === 'AbortError' ? 'انتهت مهلة Telegram API' : String(error?.message || error) };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function sendPrivate(chatId, text, tokenOverride = '') {
    return api('sendMessage', { chat_id: String(chatId), text: String(text || '').slice(0, 3500), disable_web_page_preview: true }, 9000, tokenOverride);
  }

  async function processMessage(update, tokenOverride = '') {
    const message = update && update.message;
    const chat = message && message.chat;
    const from = message && message.from;
    if (!message || !chat || chat.type !== 'private' || !chat.id || !from?.id || String(chat.id) !== String(from.id) || from.is_bot === true) return { handled: false };
    const text = String(message.text || '').trim();
    const start = text.match(/^\/(start|help)(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]{1,64}))?\s*$/i);
    if (!start) return { handled: false };

    const bot = getBot() || {};
    const pairing = getPairing() || {};
    const pairingActive = !!(pairing.codeHash && pairing.expiresAt && Date.parse(pairing.expiresAt) > Date.now());
    const suppliedCode = String(start[2] || '').trim().toUpperCase();

    if (start[1].toLowerCase() === 'help') {
      const help = 'هذا بوت النسخ الاحتياطي لقاعدة بيانات صدى العراق. لإكمال الربط افتح لوحة الإدارة، أنشئ رمز ربط خاصاً، ثم أرسل الأمر /start مع الرمز في هذه المحادثة.';
      await sendPrivate(chat.id, help, tokenOverride);
      return { handled: true, kind: 'help' };
    }

    if (!pairingActive) {
      await sendPrivate(chat.id, 'مرحباً بك في بوت النسخ الاحتياطي لصدى العراق. البوت يعمل ويستقبل رسائلك. لربطه بحساب الإدارة، افتح لوحة الإدارة وأنشئ رمز ربط خاصاً ثم أرسل الأمر الذي يظهر لك هنا.', tokenOverride);
      return { handled: true, kind: 'start-no-pairing' };
    }

    if (!suppliedCode) {
      await sendPrivate(chat.id, '✅ وصلتنا رسالة Start والبوت يعمل. لإكمال الربط بأمان، ارجع إلى لوحة صدى العراق وانسخ أمر /start الظاهر في مربع ربط البوت، ثم أرسله هنا كما هو.', tokenOverride);
      return { handled: true, kind: 'start-needs-code' };
    }

    if (!safeEqualHex(digestPairCode(suppliedCode), pairing.codeHash)) {
      await sendPrivate(chat.id, 'رمز الربط غير صحيح أو انتهت صلاحيته. ارجع إلى لوحة الإدارة وأنشئ رمز ربط جديداً.', tokenOverride);
      return { handled: true, kind: 'start-invalid-code' };
    }

    const linked = await linkChat({
      chatId: String(chat.id),
      firstName: String(from.first_name || ''),
      username: String(from.username || ''),
      updateId: Number(update.update_id || 0),
      pairCode: suppliedCode
    });
    if (!linked || linked.ok !== true) {
      await sendPrivate(chat.id, String(linked?.error || 'تعذر إكمال الربط. أنشئ رمزاً جديداً من لوحة الإدارة.'), tokenOverride);
      return { handled: true, kind: 'link-rejected' };
    }

    const confirmation = await sendPrivate(chat.id, '✅ تم ربط بوت النسخ الاحتياطي الخاص بصدى العراق بنجاح. سيستخدم هذا الحساب هذه المحادثة الخاصة لإرسال ملفات ZIP عادية غير مشفّرة خارجياً. تحتوي الملفات بيانات حساسة؛ لا تشاركها ولا تنشر رابطها.', tokenOverride);
    if (confirmation.ok) {
      await markConfirmation({ chatId: String(chat.id), messageId: confirmation.result?.message_id || null });
    }
    return { handled: true, kind: 'linked', confirmationSent: confirmation.ok };
  }

  async function prepare() {
    const bot = getBot() || {};
    const token = String(bot.token || '').trim();
    if (!token) return { ok: false, error: 'no-token' };
    if (prepared && preparedToken === token) return { ok: true };
    // If the administrator or Railway environment replaced the token, do not carry
    // the previous bot's getUpdates offset into the new bot identity.
    if (preparedToken && preparedToken !== token) updateOffset = Math.max(0, Number(loadOffset()) || 0);
    prepared = false;
    preparedToken = '';
    const result = await api('deleteWebhook', { drop_pending_updates: false }, 9000, token);
    if (!result.ok) {
      lastError = result.description || result.error || 'تعذر تعطيل Webhook';
      log('[TELEGRAM_BOT_POLLING_PREPARE_FAILED]', lastError.slice(0, 180));
      return result;
    }
    if (String((getBot() || {}).token || '').trim() !== token) return { ok: false, staleToken: true };
    prepared = true;
    preparedToken = token;
    return result;
  }

  async function pollOnce() {
    if (busy) return { ok: false, busy: true };
    const bot = getBot() || {};
    const token = String(bot.token || '').trim();
    if (!token) return { ok: false, skipped: true, error: 'no-token' };
    busy = true;
    try {
      if (!prepared || preparedToken !== token) {
        const setup = await prepare();
        if (!setup.ok) return { ok: false, error: setup.description || setup.error || 'bot-prepare-failed', staleToken: !!setup.staleToken };
      }
      if (String((getBot() || {}).token || '').trim() !== token) return { ok: false, staleToken: true };
      const result = await api('getUpdates', {
        offset: updateOffset,
        timeout: pollTimeoutSeconds,
        allowed_updates: ['message']
      }, requestTimeoutMs, token);
      if (!result.ok) {
        lastError = result.description || result.error || 'getUpdates failed';
        return { ok: false, error: lastError };
      }
      // Discard a response from a bot token that was replaced while getUpdates was pending.
      if (String((getBot() || {}).token || '').trim() !== token) return { ok: false, staleToken: true };
      const updates = Array.isArray(result.result) ? result.result : [];
      let processed = 0;
      for (const update of updates.sort((a, b) => Number(a.update_id || 0) - Number(b.update_id || 0))) {
        if (String((getBot() || {}).token || '').trim() !== token) return { ok: false, staleToken: true };
        const id = Number(update.update_id);
        try {
          const outcome = await processMessage(update, token);
          if (outcome.handled) processed++;
        } catch (error) {
          log('[TELEGRAM_BOT_UPDATE_FAILED]', String(error?.message || error).slice(0, 180));
        }
        if (Number.isFinite(id) && id >= updateOffset) updateOffset = id + 1;
        try { await saveOffset(updateOffset); } catch (error) { log('[TELEGRAM_BOT_OFFSET_SAVE_FAILED]', String(error?.message || error).slice(0, 120)); }
      }
      lastError = '';
      if (updates.length) lastUpdateAt = new Date().toISOString();
      return { ok: true, received: updates.length, processed, offset: updateOffset };
    } finally {
      busy = false;
    }
  }

  function schedule(delay = retryMs) {
    if (!started || timer) return;
    timer = setTimeout(async () => {
      timer = null;
      if (!started) return;
      try {
        if (!prepared) await prepare();
        await pollOnce();
      } catch (error) {
        lastError = String(error?.message || error).slice(0, 180);
        log('[TELEGRAM_BOT_POLLING_ERROR]', lastError);
      }
      if (started) schedule(lastError ? Math.max(2500, retryMs) : 250);
    }, Math.max(0, Number(delay) || 0));
    timer.unref?.();
  }

  function start() {
    if (started) return false;
    started = true;
    schedule(0);
    return true;
  }

  function stop() {
    started = false;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function reset() {
    prepared = false;
    preparedToken = '';
    updateOffset = 0;
    lastError = '';
    lastUpdateAt = '';
    try { saveOffset(0); } catch (error) { log('[TELEGRAM_BOT_OFFSET_RESET_FAILED]', String(error?.message || error).slice(0, 120)); }
    if (started && !timer) schedule(0);
    return true;
  }

  function status() {
    const currentToken = String((getBot() || {}).token || '').trim();
    return { active: started, busy, prepared: prepared && preparedToken === currentToken, offset: updateOffset, lastError, lastUpdateAt };
  }

  return { start, stop, reset, prepare, pollOnce, status };
}

module.exports = { createTelegramBotPoller, digestPairCode };
