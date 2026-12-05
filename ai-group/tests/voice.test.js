import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { speak, transcribe, speakable, waveform, toVoiceNote, resolveVoiceCfg } from '../lib/voice.js';
import { GroupChat } from '../lib/group.js';
import { systemPrompt, toTurns } from '../lib/prompt.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// שנייה וחצי של צליל (סינוס) – PCM 16 ביט, מונו
function sine(rate = 24000, secs = 1.5) {
  const n = Math.floor(rate * secs);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / rate) * (i / n)), i * 2);
  return b;
}
const isOggOpus = (buf) => buf.subarray(0, 4).toString() === 'OggS' && buf.includes(Buffer.from('OpusHead'));

const bot = { name: 'Claude', voice: { google: 'Charon', openai: 'onyx' } };

test('ffmpeg: PCM → הודעה קולית של ווטסאפ (OGG/Opus) עם אורך וצורת גל', async () => {
  const note = await toVoiceNote(sine(), ['-f', 's16le', '-ar', '24000', '-ac', '1']);
  assert.ok(isOggOpus(note.ogg));
  assert.equal(note.seconds, 2); // 1.5 מעוגל
  assert.equal(note.waveform.length, 64);
  assert.ok(note.waveform[63] > note.waveform[0]); // הצליל מתחזק – הגל עולה
  assert.equal(Math.max(...note.waveform), 100);
});

test('Gemini TTS: שולח את הקול הנכון וממיר את ה-PCM שחוזר', async () => {
  let body;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    assert.match(url, /gemini-3\.8-flash-tts:generateContent$/);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: sine().toString('base64') } }] } }],
    }));
  };
  const note = await speak('🟣 **שלום** לכולם! https://x.com', bot, { provider: 'google', model: 'gemini-3.8-flash-tts', apiKey: 'k' });
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Charon');
  assert.equal(body.contents[0].parts[0].text, 'שלום לכולם!');
  assert.ok(isOggOpus(note.ogg));
});

test('OpenAI TTS: מבקש opus עם הקול של הבוט', async () => {
  const opus = (await toVoiceNote(sine(), ['-f', 's16le', '-ar', '24000', '-ac', '1'])).ogg;
  let body;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    assert.match(url, /audio\/speech$/);
    return new Response(opus);
  };
  const note = await speak('היי', bot, { provider: 'openai', model: 'tts-model', apiKey: 'k' });
  assert.deepEqual([body.voice, body.response_format, body.model], ['onyx', 'opus', 'tts-model']);
  assert.ok(isOggOpus(note.ogg));
});

test('תמלול עם Gemini: שולח את ההקלטה ומחזיר טקסט', async () => {
  let body;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: ' מה נשמע חבר׳ה \n' }] } }] }));
  };
  const t = await transcribe(Buffer.from('abc'), 'audio/ogg; codecs=opus', { provider: 'google', model: 'm', apiKey: 'k' });
  assert.equal(t, 'מה נשמע חבר׳ה');
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'audio/ogg');
});

test('טקסט להקראה – בלי אימוג\'ים, סימונים וקישורים', () => {
  assert.equal(speakable('👋 *היי* _לכם_ ראו https://a.b/c\n- נקודה'), 'היי לכם ראו\nנקודה');
});

test('מפתח לקול נלקח מהבוט של אותה חברה אם לא הוגדר אחר', () => {
  const bots = { gemini: { provider: 'google', apiKey: 'G' }, gpt: { provider: 'openai', apiKey: 'O' } };
  assert.equal(resolveVoiceCfg({ provider: 'google', model: 'x' }, bots).apiKey, 'G');
  assert.equal(resolveVoiceCfg({ provider: 'openai', model: 'x', apiKey: 'own' }, bots).apiKey, 'own');
  assert.equal(resolveVoiceCfg({ provider: 'google' }, { gpt: bots.gpt }), null);
});

test('waveform של שקט לא קורס', () => {
  assert.deepEqual([...waveform(Buffer.alloc(3200))], new Array(64).fill(0));
});

const bots3 = {
  claude: { name: 'Claude', emoji: '🟣', aliases: ['קלוד'] },
  gpt: { name: 'GPT', emoji: '🟢', aliases: ['גיפיטי'] },
};

test('במצב קול הבוטים מקבלים הוראה לכתוב כמו שמדברים', () => {
  assert.match(systemPrompt('claude', bots3, { spoken: true }), /תישלח כהודעה קולית/);
  assert.doesNotMatch(systemPrompt('claude', bots3, { spoken: false }), /תישלח כהודעה קולית/);
});

test('הקלטה של בן אדם מסומנת בהיסטוריה, ו-send שמחזיר false (בוטל בזמן ההקלטה) לא נכנס להיסטוריה', async () => {
  const sent = [];
  let systemSeen = '';
  const chat = new GroupChat({
    jid: 'g', bots: bots3, sleep: async () => {}, debounceMs: 0, gapMs: [0, 0], extraRounds: 0,
    spoken: () => chat.lastHumanVoice,
    ask: async (id, system) => { systemSeen = system; return id === 'claude' ? 'שלום' : 'היי'; },
    send: async (id, text) => { sent.push(id); return id !== 'gpt'; },
  });
  await chat.onHuman('יהל', 'מה קורה', '', { voice: true });
  assert.ok(chat.lastHumanVoice);
  assert.match(systemSeen, /תישלח כהודעה קולית/);
  assert.match(toTurns(chat.history, 'claude', bots3)[0].text, /יהל \(הודעה קולית\): מה קורה/);
  assert.equal(sent.length >= 1, true);
  assert.ok(!chat.history.some((h) => h.who === 'gpt'));
});

import { speakAny, ttsChain, explainVoiceError, _resetCooldown } from '../lib/voice.js';
import { createOutbox } from '../lib/outbox.js';

const pcmResponse = () => new Response(JSON.stringify({
  candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: sine().toString('base64') } }] } }],
}));

test('גוגל נגמרה המכסה (429) – עוברים אוטומטית ל-OpenAI, ובפעם הבאה לא מנסים את גוגל חצי שעה', async () => {
  _resetCooldown();
  const opus = (await toVoiceNote(sine(), ['-f', 's16le', '-ar', '24000', '-ac', '1'])).ogg;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url.includes('openai') ? 'openai' : 'google');
    if (url.includes('googleapis')) return new Response('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}', { status: 429 });
    return new Response(opus);
  };
  const cfgs = [{ provider: 'google', model: 'g', apiKey: 'G' }, { provider: 'openai', model: 'o', apiKey: 'O' }];
  const fails = [];
  let t = 1000;
  const note = await speakAny('שלום', bot, cfgs, { now: () => t, onFail: (c) => fails.push(c.provider) });
  assert.ok(isOggOpus(note.ogg));
  assert.deepEqual(fails, ['google']);
  calls.length = 0;
  await speakAny('שוב', bot, cfgs, { now: () => t + 60000 });
  assert.deepEqual(calls, ['openai']); // גוגל במנוחה
  calls.length = 0;
  globalThis.fetch = async (url) => { calls.push(url.includes('openai') ? 'openai' : 'google'); return pcmResponse(); };
  await speakAny('אחרי חצי שעה', bot, cfgs, { now: () => t + 31 * 60000 });
  assert.deepEqual(calls, ['google']); // חוזרים לגוגל
  _resetCooldown();
});

test('ספק גיבוי נבחר לבד כשיש מפתח של החברה השנייה', () => {
  const both = { gemini: { provider: 'google', apiKey: 'G' }, gpt: { provider: 'openai', apiKey: 'O' } };
  assert.deepEqual(ttsChain({ provider: 'google', model: 'g' }, both).map((c) => c.provider), ['google', 'openai']);
  assert.deepEqual(ttsChain({ provider: 'google', model: 'g' }, { gemini: both.gemini }).map((c) => c.provider), ['google']);
  assert.deepEqual(ttsChain({ provider: 'google', model: 'g', fallback: false }, both).map((c) => c.provider), ['google']);
  assert.deepEqual(ttsChain(undefined, both), []);
});

test('הסבר בעברית למה הקול לא עובד', () => {
  assert.match(explainVoiceError(new Error('429 {"status":"RESOURCE_EXHAUSTED"}')), /המכסה/);
  assert.match(explainVoiceError(new Error('400 API key not valid')), /מפתח/);
  assert.match(explainVoiceError(new Error('404 models/x is not found')), /מודל/);
});

test('שליחת הקלטה שנכשלה לא מפילה כלום, ומדווחת', async () => {
  const errors = [];
  const out = [];
  const outbox = createOutbox({
    prefixFor: (b) => b.name,
    sendText: async (j, t) => { out.push(t); },
    sendVoice: async () => { throw new Error('upload failed'); },
    speak: async () => ({ seconds: 1 }),
    onVoiceError: (j, e) => errors.push(e.message),
  });
  assert.equal(await outbox('g', { name: 'Claude' }, 'היי', { spoken: true }), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(out, ['Claude היי']);
  assert.deepEqual(errors, ['upload failed']);
});
