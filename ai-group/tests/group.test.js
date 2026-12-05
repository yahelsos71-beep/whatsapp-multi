import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupChat, isStop } from '../lib/group.js';
import { findMentions, toTurns, cleanReply, isPass, botFromPrefix, prefixFor } from '../lib/prompt.js';

const bots = {
  claude: { name: 'Claude', emoji: '🟣', aliases: ['claude', 'קלוד'] },
  gpt: { name: 'GPT', emoji: '🟢', aliases: ['gpt', 'גיפיטי'] },
  gemini: { name: 'Gemini', emoji: '🔵', aliases: ['gemini', 'גימיני', "ג'מיני"] },
};

function make(replies, opts = {}) {
  const sent = [];
  const asked = [];
  const chat = new GroupChat({
    jid: 'g', bots, sleep: async () => {}, debounceMs: 0, gapMs: [0, 0], myName: 'יהל',
    ask: async (id, system, turns) => {
      asked.push({ id, turns });
      const r = replies[id];
      return typeof r === 'function' ? r(turns) : r?.shift?.() ?? 'PASS';
    },
    send: async (id, text) => { sent.push({ id, text }); },
    ...opts,
  });
  return { chat, sent, asked };
}

test('זיהוי פנייה בשם, כולל אותיות שימוש בעברית', () => {
  assert.deepEqual(findMentions('מה דעתך קלוד?', bots), ['claude']);
  assert.deepEqual(findMentions('ולגימיני יש מה להגיד?', bots), ['gemini']);
  assert.deepEqual(findMentions('@GPT תסכם', bots), ['gpt']);
  assert.deepEqual(findMentions('מה קורה כולם', bots).sort(), ['claude', 'gemini', 'gpt']);
  assert.deepEqual(findMentions('קלודיה זה שם', bots), []);
});

test('הודעה בלי שם – כל השלושה נשאלים, וכל אחד רואה את מי שענה לפניו', async () => {
  const { chat, sent, asked } = make({
    claude: ['שלום מקלוד'], gpt: ['שלום מגיפיטי'], gemini: ['שלום מגימיני'],
  }, { extraRounds: 0 });
  await chat.onHuman('יהל', 'היי לכולם');
  assert.equal(sent.length, 3);
  assert.deepEqual(new Set(sent.map((s) => s.id)), new Set(['claude', 'gpt', 'gemini']));
  const last = asked[2];
  const lastUser = last.turns[last.turns.length - 1].text;
  assert.match(lastUser, /יהל: היי לכולם/);
  assert.equal((lastUser.match(/שלום מ/g) || []).length, 2); // רואה את שני הקודמים
});

test('פנייה לבוט אחד – הוא עונה ראשון; כשהוא פונה לאחר בשם, האחר עונה אחריו', async () => {
  const { chat, sent } = make({
    claude: ['אני חושב שכן. GPT, מה אתה אומר?'],
    gpt: ['מסכים עם Claude'],
    gemini: [],
  }, { extraRounds: 0 });
  await chat.onHuman('יהל', 'קלוד, זה רעיון טוב?');
  assert.deepEqual(sent.map((s) => s.id), ['claude', 'gpt']);
});

test('PASS לא נשלח לקבוצה', async () => {
  const { chat, sent } = make({ claude: ['PASS'], gpt: ['תשובה'], gemini: ['*PASS*'] }, { extraRounds: 0 });
  await chat.onHuman('יהל', 'שאלה');
  assert.deepEqual(sent.map((s) => s.id), ['gpt']);
});

test('מגבלת הודעות בוטים לסבב – לא נכנסים ללולאה אינסופית', async () => {
  const always = () => 'עוד משהו, Claude GPT Gemini?';
  const { chat, sent } = make({ claude: always, gpt: always, gemini: always }, { maxBotMessages: 4, extraRounds: 5 });
  await chat.onHuman('יהל', 'נושא');
  assert.equal(sent.length, 4);
});

test('סבב נוסף: מי שמישהו כתב אחריו מקבל הזדמנות להגיב, ומי שדיבר אחרון – לא', async () => {
  for (let i = 0; i < 20; i++) {
    const { chat, sent } = make({
      claude: ['א', 'תגובה'], gpt: ['ב', 'תגובה'], gemini: ['ג', 'תגובה'],
    }, { maxBotMessages: 10, extraRounds: 1 });
    await chat.onHuman('יהל', 'נושא');
    assert.equal(sent.length, 5);
    const lastOfFirstPass = sent[2].id;
    assert.ok(!sent.slice(3).some((s) => s.id === lastOfFirstPass));
  }
});

test('הודעה חדשה באמצע סבב מבטלת את הסבב הישן', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const { chat, sent } = make({
    claude: async () => { if (first) { first = false; await gate; return 'תשובה ישנה'; } return 'תשובה חדשה'; },
    gpt: [], gemini: [],
  }, { extraRounds: 0 });
  const p1 = chat.onHuman('יהל', 'קלוד שאלה 1');
  await new Promise((r) => setImmediate(r));
  const p2 = chat.onHuman('יהל', 'קלוד שאלה 2');
  release();
  await Promise.all([p1, p2]);
  assert.deepEqual(sent.map((s) => s.text), ['תשובה חדשה']);
});

test('שגיאה אצל בוט אחד לא עוצרת את האחרים', async () => {
  const { chat, sent } = make({
    claude: () => { throw new Error('401'); }, gpt: ['עובד'], gemini: ['גם אני'],
  }, { extraRounds: 0 });
  await chat.onHuman('יהל', 'בדיקה');
  assert.deepEqual(sent.map((s) => s.id).sort(), ['gemini', 'gpt']);
});

test('ההיסטוריה מנקודת מבט של בוט: שלו = assistant, אחרים = user עם שם, מתחיל ונגמר ב-user', () => {
  const h = [
    { who: 'claude', text: 'אני ראשון' },
    { who: 'human', name: 'יהל', text: 'היי' },
    { who: 'gpt', text: 'שלום' },
  ];
  const t = toTurns(h, 'claude', bots);
  assert.deepEqual(t.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(t[2].text, 'יהל: היי\n\nGPT: שלום');
  const t2 = toTurns(h.slice(0, 1), 'claude', bots);
  assert.equal(t2[t2.length - 1].role, 'user');
});

test('ניקוי תשובה: שם בהתחלה, כתיבה בשם אחרים, Markdown', () => {
  assert.equal(cleanReply('Claude: **מעולה**', 'claude', bots), '*מעולה*');
  assert.equal(cleanReply('נכון.\nGPT: אני מסכים', 'claude', bots), 'נכון.');
  assert.equal(cleanReply('## כותרת\nטקסט', 'gpt', bots), '*כותרת*\nטקסט');
  assert.ok(isPass(' PASS. '));
  assert.ok(!isPass('PASSWORD זה לא'));
});

test('זיהוי הודעת בוט לפי הכותרת שלה', () => {
  assert.equal(botFromPrefix(`${prefixFor(bots.gpt)} היי`, bots), 'gpt');
  assert.equal(botFromPrefix('GPT אמר משהו', bots), null);
});

test('"עצור" – כולם שותקים מיד, גם מי שכבר באמצע לכתוב, ו"עצור" לא נכנס להיסטוריה', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { chat, sent, asked } = make({
    claude: async () => { await gate; return 'הייתי באמצע'; }, gpt: ['אני'], gemini: ['גם אני'],
  }, { extraRounds: 0 });
  const p = chat.onHuman('יהל', 'קלוד, ספר סיפור ארוך');
  await new Promise((r) => setImmediate(r));
  await chat.onHuman('יהל', 'עצור');
  release();
  await p;
  assert.equal(sent.length, 0);
  assert.equal(asked.length, 1);
  assert.ok(!chat.history.some((h) => h.text === 'עצור'));

  // ההודעה הבאה – חוזרים לענות כרגיל
  await chat.onHuman('יהל', 'גיפיטי, היי');
  assert.deepEqual(sent.map((s) => s.id), ['gpt']);
});

test('מה נחשב "עצור"', () => {
  for (const t of ['עצור', ' עצור! ', 'עצרו', 'עצור.', 'STOP']) assert.ok(isStop(t), t);
  for (const t of ['עצור רגע ותסביר', 'אל תעצור', 'עוצר']) assert.ok(!isStop(t), t);
});
