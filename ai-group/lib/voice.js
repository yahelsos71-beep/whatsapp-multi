// הודעות קוליות: הקראה (TTS) של תשובות הבוטים, ותמלול של הקלטות שנשלחות לקבוצה.
// כל קובץ קול עובר דרך ffmpeg לפורמט של הודעה קולית בווטסאפ (OGG/Opus, מונו).
import { spawn } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg';
const PCM_RATE = 16000;
const TIMEOUT_MS = 90000;

function ffmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true });
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg: ${err.slice(0, 300)}`))));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// כל אודיו → PCM 16 ביט, 16kHz, מונו (בשביל אורך + צורת גל), ואז → OGG/Opus
const toPcm = (buf, inputArgs = []) =>
  ffmpeg([...inputArgs, '-i', 'pipe:0', '-ac', '1', '-ar', String(PCM_RATE), '-f', 's16le', 'pipe:1'], buf);
const pcmToOgg = (pcm) =>
  ffmpeg(['-f', 's16le', '-ar', String(PCM_RATE), '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-application', 'voip', '-f', 'ogg', 'pipe:1'], pcm);

// 64 עמודות כמו בגל של הודעה קולית בווטסאפ
export function waveform(pcm, samples = 64) {
  const n = Math.floor(pcm.length / 2);
  const block = Math.max(1, Math.floor(n / samples));
  const vals = [];
  for (let i = 0; i < samples; i++) {
    let sum = 0;
    for (let j = 0; j < block && (i * block + j) < n; j++) sum += Math.abs(pcm.readInt16LE((i * block + j) * 2));
    vals.push(sum / block);
  }
  const max = Math.max(...vals) || 1;
  return new Uint8Array(vals.map((v) => Math.floor((100 * v) / max)));
}

export async function toVoiceNote(audio, inputArgs = []) {
  const pcm = await toPcm(audio, inputArgs);
  const ogg = await pcmToOgg(pcm);
  return { ogg, seconds: Math.max(1, Math.round(pcm.length / 2 / PCM_RATE)), waveform: waveform(pcm) };
}

// טקסט שמתאים להקראה: בלי אימוג'ים, כוכביות, קישורים
export function speakable(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
    .replace(/[*_~`#>]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, 1500);
}

async function postRaw(url, init) {
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 300)}`);
  return r;
}

// ---------- הקראה ----------
async function ttsGoogle(text, voiceName, cfg) {
  const r = await postRaw(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
    {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
        },
      }),
    },
  );
  const data = await r.json();
  const part = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
  if (!part) throw new Error('Gemini TTS לא החזיר אודיו');
  const mime = part.inlineData.mimeType || '';
  const pcm = Buffer.from(part.inlineData.data, 'base64');
  if (/L16|pcm/i.test(mime)) {
    const rate = /rate=(\d+)/.exec(mime)?.[1] || '24000';
    return toVoiceNote(pcm, ['-f', 's16le', '-ar', rate, '-ac', '1']);
  }
  return toVoiceNote(pcm);
}

async function ttsOpenAI(text, voice, cfg) {
  const r = await postRaw('https://api.openai.com/v1/audio/speech', {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, voice, input: text, response_format: 'opus' }),
  });
  return toVoiceNote(Buffer.from(await r.arrayBuffer()));
}

// מחזיר { ogg, seconds, waveform } או זורק שגיאה
export async function speak(text, bot, cfg) {
  const clean = speakable(text);
  if (!clean) throw new Error('אין טקסט להקראה');
  const voice = bot.voice?.[cfg.provider];
  if (cfg.provider === 'google') return ttsGoogle(clean, voice || 'Kore', cfg);
  if (cfg.provider === 'openai') return ttsOpenAI(clean, voice || 'alloy', cfg);
  throw new Error(`ספק הקראה לא מוכר: ${cfg.provider}`);
}

// ---------- תמלול ----------
const TRANSCRIBE_PROMPT = 'תמלל את ההקלטה מילה במילה, בשפה שבה דיברו. החזר רק את התמלול, בלי שום הקדמה. אם אין דיבור – החזר ריק.';

async function sttGoogle(audio, mime, cfg) {
  const r = await postRaw(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
    {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ inlineData: { mimeType: mime, data: audio.toString('base64') } }, { text: TRANSCRIBE_PROMPT }] }],
      }),
    },
  );
  const data = await r.json();
  return (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim();
}

async function sttOpenAI(audio, mime, cfg) {
  const form = new FormData();
  form.append('model', cfg.model);
  form.append('file', new Blob([audio], { type: mime }), 'voice.ogg');
  const r = await postRaw('https://api.openai.com/v1/audio/transcriptions', {
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form,
  });
  return String((await r.json()).text || '').trim();
}

export async function transcribe(audio, mime, cfg) {
  const m = String(mime || 'audio/ogg').split(';')[0];
  if (cfg.provider === 'google') return sttGoogle(audio, m, cfg);
  if (cfg.provider === 'openai') return sttOpenAI(audio, m, cfg);
  throw new Error(`ספק תמלול לא מוכר: ${cfg.provider}`);
}

// מפתח: אם לא הוגדר מפתח נפרד לקול – לוקחים את המפתח של הבוט מאותה חברה
export function resolveVoiceCfg(cfg, bots) {
  if (!cfg) return null;
  const provToBot = { google: 'google', openai: 'openai' };
  const key = cfg.apiKey || Object.values(bots).find((b) => b.provider === provToBot[cfg.provider] && b.apiKey)?.apiKey;
  return key ? { ...cfg, apiKey: key } : null;
}

// ---------- כמה ספקי הקראה: אם הראשון נכשל (למשל נגמרה המכסה) – עוברים לבא ----------
const cooldown = new Map(); // provider -> עד מתי לא לנסות (אחרי "נגמרה המכסה")
const isQuota = (e) => /\b429\b|quota|RESOURCE_EXHAUSTED|rate limit|credit/i.test(String(e?.message || e));

export async function speakAny(text, bot, cfgs, { now = Date.now, onFail = () => {} } = {}) {
  let lastErr = new Error('אין ספק הקראה מוגדר');
  for (const cfg of cfgs) {
    if ((cooldown.get(cfg.provider) || 0) > now()) continue;
    try {
      return await speak(text, bot, cfg);
    } catch (e) {
      lastErr = e;
      onFail(cfg, e);
      if (isQuota(e)) cooldown.set(cfg.provider, now() + 30 * 60 * 1000); // חצי שעה מנוחה
    }
  }
  throw lastErr;
}
export const _resetCooldown = () => cooldown.clear();

// הסבר קצר בעברית למה הקול לא עובד
export function explainVoiceError(e) {
  const m = String(e?.message || e);
  if (isQuota(m)) return 'נגמרה המכסה/היתרה של שירות ההקראה (בגוגל החינמי יש מעט הקראות ביום)';
  if (/\b40[13]\b|API key|PERMISSION|invalid_api_key|Unauthorized/i.test(m)) return 'בעיה במפתח של שירות ההקראה';
  if (/\b404\b|not found|model/i.test(m)) return 'שם מודל ההקראה ב-config.json לא נכון';
  if (/ffmpeg|ENOENT/i.test(m)) return 'רכיב ההמרה (ffmpeg) לא מותקן – להריץ שוב install.bat';
  return m.slice(0, 120);
}

// ספק גיבוי: אם לא הוגדר, ומפתח של החברה השנייה קיים – משתמשים בו
const DEFAULT_TTS = { google: { provider: 'google', model: 'gemini-3.8-flash-tts' }, openai: { provider: 'openai', model: 'gpt-4o-mini-tts' } };
export function ttsChain(ttsConf, bots) {
  if (!ttsConf) return [];
  const main = resolveVoiceCfg(ttsConf, bots);
  const fbConf = ttsConf.fallback === false ? null
    : ttsConf.fallback || DEFAULT_TTS[ttsConf.provider === 'google' ? 'openai' : 'google'];
  const fb = fbConf && fbConf.provider !== ttsConf.provider ? resolveVoiceCfg(fbConf, bots) : null;
  return [main, fb].filter(Boolean);
}
