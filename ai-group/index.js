// קבוצת ווטסאפ עם Claude, GPT ו-Gemini – כולם כותבים מאותו מספר, כל אחד עם השם שלו בתחילת ההודעה.
// מתחבר לווטסאפ כמו WhatsApp Web (סריקת QR פעם אחת), בלי Green API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, Browsers, isJidGroup, downloadMediaMessage,
} from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { GroupChat } from './lib/group.js';
import { complete } from './lib/llm.js';
import { prefixFor, botFromPrefix } from './lib/prompt.js';
import { speak, speakAny, ttsChain, explainVoiceError, transcribe, resolveVoiceCfg } from './lib/voice.js';
import { createOutbox } from './lib/outbox.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(DIR, 'data');
const CONFIG = path.join(DIR, 'config.json');
fs.mkdirSync(path.join(DATA, 'history'), { recursive: true });

const time = () => new Date().toLocaleTimeString('he-IL', { hour12: false });
const log = (...a) => console.log(`[${time()}]`, ...a);

// ---------- הגדרות ----------
if (!fs.existsSync(CONFIG)) {
  fs.copyFileSync(path.join(DIR, 'config.example.json'), CONFIG);
  console.log('\nנוצר קובץ הגדרות: config.json');
  console.log('פתח אותו (למשל ב-Notepad), הדבק את מפתחות ה-API של Claude / GPT / Gemini, שמור והפעל שוב.\n');
  process.exit(2);
}
// ההגדרות נטענות מחדש לבד כששומרים את config.json (או עם /ai reload) – בלי להפעיל מחדש
let config = {};
const bots = {}; // אותו אובייקט לאורך כל הריצה – מעדכנים אותו במקום
let voiceConf = {};
let ttsCfg = null; // ספק ההקראה הראשי
let ttsCfgs = []; // ראשי + גיבוי
let sttCfg = null;
const chats = new Map(); // jid -> GroupChat

function loadConfig(initial = false) {
  let c;
  try {
    c = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    const msg = `⚠️ יש טעות בקובץ config.json (${e.message}). כנראה חסרים מרכאות או פסיק ליד המקום ששינית.`;
    if (initial) { console.log(msg); process.exit(2); }
    log(msg + ' ממשיך עם ההגדרות הקודמות.');
    return false;
  }
  config = c;
  for (const id of Object.keys(bots)) delete bots[id];
  const missing = [];
  for (const [id, b] of Object.entries(config.bots || {})) {
    if (b.enabled === false) continue;
    if (!b.apiKey) { missing.push(b.name); continue; }
    bots[id] = b;
  }
  if (missing.length) log(`⚠️ אין apiKey ב-config.json ל: ${missing.join(', ')} – לא ישתתפו.`);
  voiceConf = config.voice || {};
  ttsCfgs = ttsChain(voiceConf.tts, config.bots || {});
  ttsCfg = ttsCfgs[0] || null;
  sttCfg = resolveVoiceCfg(voiceConf.transcribe, config.bots || {});
  if (ttsCfgs.length > 1) log(`🎤 הקראה: ${ttsCfgs.map((c) => `${c.provider} (${c.model})`).join(' ← ואם לא עובד: ')}`);
  if (voiceConf.tts && !ttsCfg) log(`⚠️ אין מפתח להקראה (${voiceConf.tts.provider}) – הבוטים יענו רק בכתב.`);
  if (voiceConf.transcribe && !sttCfg) log(`⚠️ אין מפתח לתמלול (${voiceConf.transcribe.provider}) – הודעות קוליות שלך לא ייקראו.`);
  for (const chat of chats.values()) {
    chat.myName = config.myName;
    chat.maxBotMessages = config.maxBotMessagesPerTurn ?? 5;
    chat.extraRounds = config.extraRounds ?? 1;
    chat.historySize = config.historySize ?? 40;
  }
  if (!Object.keys(bots).length) {
    if (initial) { console.log('אין אף בוט עם מפתח API. פתח את config.json והדבק לפחות מפתח אחד.'); process.exit(2); }
    log('⚠️ אין אף בוט עם מפתח – אף אחד לא יענה עד שתוסיף מפתח.');
  }
  return true;
}
loadConfig(true);
const botList = () => Object.values(bots).map((b) => `${b.emoji} ${b.name}`).join(', ') || '(אף אחד)';

const ask = (botId, system, turns) => complete(bots[botId], system, turns);

// --test-keys : בודק שכל מפתח, מודל וקול עובדים – בלי ווטסאפ
if (process.argv.includes('--test-keys')) {
  for (const id of Object.keys(bots)) {
    let r = '';
    try {
      r = (await ask(id, 'ענה במשפט אחד קצר.', [{ role: 'user', text: 'תגיד שלום לקבוצה ותציג את עצמך' }])).trim();
      console.log(`✅ ${bots[id].name} (${bots[id].model}): ${r}`);
    } catch (e) {
      console.log(`❌ ${bots[id].name} (${bots[id].model}): ${e.message.slice(0, 300)}`);
    }
    for (const cfg of ttsCfgs) {
      try {
        const note = await speak(r || `שלום, אני ${bots[id].name}`, bots[id], cfg);
        const f = path.join(DATA, `voice-test-${id}-${cfg.provider}.ogg`);
        fs.writeFileSync(f, note.ogg);
        console.log(`   🎤 קול ${cfg.provider}: ${f}  (${note.seconds} שניות)`);
      } catch (e) {
        console.log(`   ❌ קול ${cfg.provider} (${cfg.model}): ${explainVoiceError(e)} – ${e.message.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    }
  }
  if (!ttsCfg) console.log('ℹ️ קול כבוי – אין מפתח להקראה.');
  process.exit(0);
}

// ---------- מצב: אילו קבוצות פעילות ----------
const STATE = path.join(DATA, 'state.json');
const state = { active: {}, off: {}, voice: {}, ...(fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {}) };
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
const histFile = (jid) => path.join(DATA, 'history', jid.replace(/[^\w.-]/g, '_') + '.json');

let sock = null;

function getChat(jid, subject) {
  let c = chats.get(jid);
  if (c) { if (subject) c.groupName = subject; return c; }
  let history = [];
  try { history = JSON.parse(fs.readFileSync(histFile(jid), 'utf8')); } catch {}
  c = new GroupChat({
    jid, groupName: subject, bots, ask, history, log,
    myName: config.myName,
    maxBotMessages: config.maxBotMessagesPerTurn ?? 5,
    extraRounds: config.extraRounds ?? 1,
    historySize: config.historySize ?? 40,
    save: (h) => fs.writeFile(histFile(jid), JSON.stringify(h, null, 1), () => {}),
    send: (botId, text, opts) => botSend(jid, botId, text, opts),
    spoken: () => spokenFor(jid),
    typing: (on) => sock?.sendPresenceUpdate(on ? 'composing' : 'paused', jid).catch(() => {}),
  });
  c.paused = !!state.off[jid];
  chats.set(jid, c);
  return c;
}

const groupNames = {}; // jid -> subject
function isActive(jid) {
  if (state.active[jid]) return true;
  const subj = groupNames[jid];
  return (config.groups || []).some((g) => g === jid || (subj && g.trim() === subj.trim()));
}

// ---------- שליחה ----------
const sentIds = new Set();
const sentStore = new Map(); // id -> message (ווטסאפ מבקש לפעמים לשלוח שוב)
async function sendText(jid, text, botId = '') {
  const r = await sock.sendMessage(jid, { text });
  if (r?.key?.id) {
    sentIds.add(r.key.id);
    sentStore.set(r.key.id, r.message);
    if (sentStore.size > 500) sentStore.delete(sentStore.keys().next().value);
  }
  if (botId) log(`${bots[botId].emoji} ${bots[botId].name}: ${text.slice(prefixFor(bots[botId]).length + 1, 200)}`);
  return r;
}

// always = תמיד בקול, reply = בקול רק כשאתה שולח הקלטה, off = רק כתב
const voiceMode = (jid) => state.voice[jid] || voiceConf.mode || 'off';
function spokenFor(jid) {
  if (!ttsCfgs.length) return false;
  const mode = voiceMode(jid);
  return mode === 'always' || (mode === 'reply' && !!chats.get(jid)?.lastHumanVoice);
}

async function sendVoice(jid, note) {
  const r = await sock.sendMessage(jid, {
    audio: note.ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: note.seconds, waveform: note.waveform,
  });
  if (r?.key?.id) { sentIds.add(r.key.id); sentStore.set(r.key.id, r.message); }
  return r;
}

const voiceErrorNotified = new Map();
const outbox = createOutbox({
  sendText: (jid, text, bot) => sendText(jid, text, Object.keys(bots).find((id) => bots[id] === bot)),
  sendVoice,
  speak: (text, bot) => speakAny(text, bot, ttsCfgs, {
    onFail: (cfg, e) => log(`⚠️ הקראה ב-${cfg.provider} נכשלה: ${explainVoiceError(e)}${ttsCfgs.length > 1 ? ' – מנסה את הספק הבא' : ''}`),
  }),
  prefixFor,
  log,
  onVoiceError: (jid, e) => {
    // הודעה אחת בקבוצה לכל היותר פעם בשעה, כדי שתדע למה אין קול
    const last = voiceErrorNotified.get(jid) || 0;
    if (Date.now() - last < 60 * 60 * 1000) return;
    voiceErrorNotified.set(jid, Date.now());
    sendText(jid, `🎤 הקול לא עובד כרגע – ${explainVoiceError(e)}. בינתיים עונים בכתב.`).catch(() => {});
  },
  presence: (jid, p) => sock?.sendPresenceUpdate(p, jid).catch(() => {}),
});
const botSend = (jid, botId, text, { cancelled } = {}) =>
  outbox(jid, bots[botId], text, { cancelled, spoken: spokenFor(jid), withText: voiceConf.withText !== false });

// ---------- פקודות בקבוצה ----------
const HELP = [
  '🤖 *קבוצת AI – פקודות*',
  '/ai on – להפעיל את הבוטים בקבוצה הזו',
  '/ai off – להשתיק אותם (עד /ai on)',
  '/ai reset – לשכוח את השיחה ולהתחיל מחדש',
  '/ai who – מי בקבוצה ואיזה מודל',
  '/ai reload – לטעון מחדש את config.json (אחרי שהוספת מפתח)',
  '/ai voice on – עונים בהודעות קוליות',
  '/ai voice auto – בקול רק כשאתה שולח הקלטה',
  '/ai voice off – רק בכתב',
  'עצור – כולם שותקים מיד (בהודעה הבאה שלך הם חוזרים)',
  '',
  'פנייה בשם (קלוד / גיפיטי / גימיני) – רק הוא עונה קודם. בלי שם – כולם יכולים לענות.',
].join('\n');

async function command(jid, text) {
  const m = /^\/ai(?:\s+(\w+))?(?:\s+(\w+))?\s*$/i.exec(text.trim());
  if (!m) return false;
  const cmd = (m[1] || 'help').toLowerCase();
  const arg = (m[2] || '').toLowerCase();
  const chat = getChat(jid, groupNames[jid]);
  if (cmd === 'on') {
    state.active[jid] = true; delete state.off[jid]; chat.paused = false; saveState();
    await sendText(jid, '🤖 הבוטים פעילים בקבוצה: ' + Object.values(bots).map((b) => `${b.emoji} ${b.name}`).join(', '));
  } else if (cmd === 'off') {
    state.off[jid] = true; chat.paused = true; chat.gen++; saveState();
    await sendText(jid, '🤫 הבוטים בשקט. /ai on כדי להחזיר אותם.');
  } else if (cmd === 'reset') {
    chat.reset();
    await sendText(jid, '🧹 השיחה נמחקה מהזיכרון של הבוטים.');
  } else if (cmd === 'voice') {
    if (!ttsCfg) {
      await sendText(jid, '🎤 אין מפתח להקראה ב-config.json (בחלק voice), אז אי אפשר לענות בקול.');
      return true;
    }
    const map = { on: 'always', always: 'always', auto: 'reply', reply: 'reply', off: 'off' };
    if (map[arg]) { state.voice[jid] = map[arg]; saveState(); }
    const now = voiceMode(jid);
    const desc = { always: 'עונים בהודעות קוליות 🎤', reply: 'עונים בקול רק כשאתה שולח הקלטה 🎤', off: 'עונים רק בכתב ✍️' }[now];
    await sendText(jid, `🎤 ${desc}`);
  } else if (cmd === 'reload') {
    const ok = loadConfig();
    await sendText(jid, ok ? `🔄 ההגדרות נטענו מחדש. בקבוצה: ${botList()}` : '⚠️ יש טעות בקובץ config.json – לא נטען. תבדוק מרכאות ופסיקים.');
  } else if (cmd === 'who') {
    await sendText(jid, Object.values(bots).map((b) => `${b.emoji} ${b.name} – ${b.model}`).join('\n') || '🤷 אין אף בוט עם מפתח ב-config.json');
  } else {
    await sendText(jid, HELP);
  }
  return true;
}

// ---------- הודעות נכנסות ----------
const seen = new Set();
const startedAt = Math.floor(Date.now() / 1000);

function textOf(msg) {
  const m = msg?.ephemeralMessage?.message || msg?.viewOnceMessage?.message || msg;
  if (!m) return { text: '', quoted: '', audio: null };
  const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
  const q = m.extendedTextMessage?.contextInfo?.quotedMessage;
  const quoted = q ? q.conversation || q.extendedTextMessage?.text || '' : '';
  return { text, quoted, audio: m.audioMessage || null };
}

async function onMessage(m) {
  const jid = m.key?.remoteJid;
  if (!jid || !isJidGroup(jid) || !m.message) return;
  const id = m.key.id;
  if (seen.has(id)) return;
  seen.add(id);
  if (seen.size > 2000) seen.delete(seen.values().next().value);
  if (Number(m.messageTimestamp || 0) < startedAt - 30) return; // הודעות ישנות מסנכרון
  if (sentIds.has(id)) return; // הודעה שהבוטים עצמם שלחו

  let { text, quoted, audio } = textOf(m.message);
  if (botFromPrefix(text, bots)) return; // הודעת בוט (למשל אחרי הפעלה מחדש)
  if (text.trim() && await command(jid, text)) return;
  if (!isActive(jid)) return;

  const name = m.key.fromMe ? config.myName || m.pushName || 'אני' : m.pushName || (m.key.participant || '').split('@')[0];
  let voice = false;
  if (!text.trim() && audio) {
    if (!sttCfg) { log(`🎤 ${name} שלח הקלטה – אין מפתח לתמלול, מדלג`); return; }
    try {
      const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
      text = await transcribe(buf, audio.mimetype, sttCfg);
      voice = true;
    } catch (e) {
      log(`⚠️ תמלול נכשל: ${e.message}`);
      return;
    }
    if (!text) { log(`🎤 ${name} שלח הקלטה בלי דיבור`); return; }
  }
  if (!text.trim()) return; // תמונות בלי כיתוב וכו' – בינתיים לא
  log(`${voice ? '🎤' : '💬'} ${name}: ${text.slice(0, 200)}`);
  const chat = getChat(jid, groupNames[jid]);
  chat.onHuman(name, text, quoted, { voice }).catch((e) => log('שגיאה בסבב:', e.message));
}

// ---------- חיבור לווטסאפ ----------
async function loadGroups() {
  try {
    const all = await sock.groupFetchAllParticipating();
    for (const [jid, g] of Object.entries(all)) groupNames[jid] = g.subject;
    const active = Object.keys(groupNames).filter(isActive);
    if (active.length) log('✅ קבוצות פעילות: ' + active.map((j) => `"${groupNames[j]}"`).join(', '));
    else {
      log(`ℹ️ לא נמצאה קבוצה בשם ${(config.groups || []).map((g) => `"${g}"`).join(' / ') || '(לא הוגדר)'}.`);
      log('   צור קבוצה בשם הזה, או כתוב /ai on בכל קבוצה שתרצה.');
    }
  } catch (e) {
    log('לא הצלחתי לקרוא את רשימת הקבוצות:', e.message);
  }
}

let pairingAsked = false;
async function connect() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(path.join(DATA, 'auth'));
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  sock = makeWASocket({
    auth,
    version,
    logger: pino({ level: process.env.DEBUG ? 'debug' : 'silent' }),
    browser: Browsers.windows('AI Group'),
    markOnlineOnConnect: false, // כדי שהטלפון ימשיך לקבל התראות
    syncFullHistory: false,
    shouldIgnoreJid: (jid) => jid.endsWith('@broadcast') || jid.endsWith('@newsletter'),
    getMessage: async (key) => sentStore.get(key.id),
  });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      if (config.pairingPhone && !pairingAsked) {
        pairingAsked = true;
        try {
          const code = await sock.requestPairingCode(String(config.pairingPhone).replace(/\D/g, ''));
          console.log(`\n🔑 קוד חיבור: ${code}`);
          console.log('בטלפון: ווטסאפ ← מכשירים מקושרים ← קישור מכשיר ← "קישור עם מספר טלפון", והקלד את הקוד.\n');
        } catch (e) { log('קוד חיבור נכשל, משתמשים ב-QR:', e.message); }
      }
      if (!config.pairingPhone) {
        console.log('\n📱 סרוק את הקוד: בטלפון ← ווטסאפ ← מכשירים מקושרים ← קישור מכשיר\n');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      log(`✅ מחובר לווטסאפ. משתתפים: ${botList()}`);
      log(`🎤 קול: ${ttsCfg ? { always: 'עונים בהודעות קוליות', reply: 'בקול רק כשאתה שולח הקלטה', off: 'כבוי (/ai voice on להפעלה)' }[voiceConf.mode || 'off'] : 'כבוי – אין מפתח להקראה'}`
        + `, תמלול הקלטות: ${sttCfg ? 'פעיל' : 'כבוי'}`);
      await loadGroups();
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('❌ החיבור נותק מהטלפון (Logged out). מוחק את החיבור – הפעל שוב וסרוק QR מחדש.');
        fs.rmSync(path.join(DATA, 'auth'), { recursive: true, force: true });
        process.exit(1);
      }
      log(`החיבור נסגר (${code || '?'}) – מתחבר מחדש...`);
      setTimeout(() => connect().catch((e) => log('שגיאת חיבור:', e.message)), 3000);
    }
  });

  sock.ev.on('groups.update', (ups) => { for (const g of ups) if (g.id && g.subject) groupNames[g.id] = g.subject; });
  sock.ev.on('groups.upsert', (gs) => { for (const g of gs) groupNames[g.id] = g.subject; });
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages) onMessage(m).catch((e) => log('שגיאה:', e.message));
  });
}

// שמרת את config.json? נטען לבד תוך כמה שניות
let reloadTimer = null;
fs.watchFile(CONFIG, { interval: 2000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (loadConfig()) log(`🔄 config.json השתנה – נטען מחדש. משתתפים: ${botList()}`);
  }, 1000);
});

process.on('unhandledRejection', (e) => log('⚠️ שגיאה:', e?.message || e));

console.log('🤖 קבוצת AI – מתחבר לווטסאפ...');
connect().catch((e) => { console.error(e); process.exit(1); });
