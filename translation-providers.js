'use strict';

const DEFAULT_TIMEOUT_MS = 10000;

function decodeGoogleEntities(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    const key = String(entity).toLowerCase();
    if (key[0] === '#') {
      const hex = key[1] === 'x';
      const number = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(number) && number >= 0 && number <= 0x10ffff) {
        try { return String.fromCodePoint(number); } catch {}
      }
      return match;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' })[key] || match;
  });
}

function validTranslation(value, source) {
  const text = String(value || '').trim();
  if (!text || text.length > Math.max(6000, String(source || '').length * 8)) return '';
  return text;
}

async function fetchJson(url, init, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, Math.min(30000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)));
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error('translation_http_' + response.status);
      error.statusCode = response.status;
      error.providerResponse = String(data?.error?.message || data?.error?.message?.value || data?.message || '').slice(0, 180);
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithAzure(text, sourceLanguage, targetLanguage, env, fetchImpl, timeoutMs) {
  const key = String(env.SADA_AZURE_TRANSLATOR_KEY || '').trim();
  const region = String(env.SADA_AZURE_TRANSLATOR_REGION || '').trim();
  if (!key || !region) return null;
  const endpoint = new URL('https://api.cognitive.microsofttranslator.com/translate');
  endpoint.searchParams.set('api-version', '3.0');
  endpoint.searchParams.set('from', sourceLanguage);
  endpoint.searchParams.set('to', targetLanguage);
  const data = await fetchJson(endpoint.href, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Ocp-Apim-Subscription-Region': region,
      'Content-Type': 'application/json; charset=UTF-8',
      'Accept': 'application/json'
    },
    body: JSON.stringify([{ Text: text }])
  }, timeoutMs, fetchImpl);
  const translated = validTranslation(data?.[0]?.translations?.[0]?.text, text);
  if (!translated) throw new Error('azure_translation_empty');
  return { text: translated, provider: 'azure-translator' };
}

async function translateWithGoogle(text, sourceLanguage, targetLanguage, env, fetchImpl, timeoutMs) {
  const key = String(env.SADA_GOOGLE_TRANSLATE_API_KEY || '').trim();
  if (!key) return null;
  const endpoint = new URL('https://translation.googleapis.com/language/translate/v2');
  endpoint.searchParams.set('key', key);
  const body = new URLSearchParams({ q: text, source: sourceLanguage, target: targetLanguage, format: 'text' });
  const data = await fetchJson(endpoint.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json' },
    body: body.toString()
  }, timeoutMs, fetchImpl);
  const translated = validTranslation(decodeGoogleEntities(data?.data?.translations?.[0]?.translatedText), text);
  if (!translated) throw new Error('google_translation_empty');
  return { text: translated, provider: 'google-cloud-translation' };
}

async function translateWithMyMemory(text, sourceLanguage, targetLanguage, env, fetchImpl, timeoutMs) {
  const endpoint = new URL('https://api.mymemory.translated.net/get');
  endpoint.searchParams.set('q', text);
  endpoint.searchParams.set('langpair', sourceLanguage + '|' + targetLanguage);
  endpoint.searchParams.set('mt', '1');
  const contact = String(env.SADA_TRANSLATION_CONTACT_EMAIL || '').trim();
  if (contact && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) endpoint.searchParams.set('de', contact);
  let data;
  try {
    data = await fetchJson(endpoint.href, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs, fetchImpl);
  } catch (error) {
    if (Number(error?.statusCode) === 429) {
      const quotaError = new Error('translation_quota');
      quotaError.quotaLimited = true;
      throw quotaError;
    }
    throw error;
  }
  const detail = String(data?.responseDetails || '');
  if (data?.quotaFinished === true || /MYMEMORY WARNING|QUOTA|LIMIT EXCEEDED/i.test(detail)) {
    const error = new Error('translation_quota');
    error.quotaLimited = true;
    throw error;
  }
  if (Number(data?.responseStatus || 0) !== 200) throw new Error('mymemory_translation_unavailable');
  const translated = validTranslation(data?.responseData?.translatedText, text);
  if (!translated) throw new Error('mymemory_translation_empty');
  return { text: translated, provider: 'mymemory' };
}

async function translateTextSegment(text, sourceLanguage, targetLanguage, options = {}) {
  const source = String(text || '').trim();
  const from = String(sourceLanguage || '').toLowerCase();
  const to = String(targetLanguage || '').toLowerCase();
  if (!source || !['ar', 'en'].includes(from) || !['ar', 'en'].includes(to) || from === to) {
    throw new Error('invalid_translation_request');
  }
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('translation_fetch_unavailable');
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const attempts = [
    () => translateWithAzure(source, from, to, env, fetchImpl, timeoutMs),
    () => translateWithGoogle(source, from, to, env, fetchImpl, timeoutMs),
    () => translateWithMyMemory(source, from, to, env, fetchImpl, timeoutMs)
  ];
  const failures = [];
  let quotaLimited = false;
  for (const attempt of attempts) {
    try {
      const result = await attempt();
      if (result) return result;
    } catch (error) {
      quotaLimited = quotaLimited || error?.quotaLimited === true;
      failures.push(error);
    }
  }
  const last = failures[failures.length - 1];
  const error = new Error(quotaLimited ? 'translation_quota' : 'translation_unavailable');
  error.quotaLimited = quotaLimited;
  error.providersTried = failures.length;
  error.cause = last;
  throw error;
}

module.exports = { translateTextSegment, decodeGoogleEntities };
