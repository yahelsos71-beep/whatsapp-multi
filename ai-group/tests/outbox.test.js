import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOutbox } from '../lib/outbox.js';

const claude = { name: 'Claude', emoji: '🟣' };
const gpt = { name: 'GPT', emoji: '🟢' };
const prefixFor = (b) => `${b.emoji} *${b.name}:*`;
const tick = () => new Promise((r) => setTimeout(r, 5));

function setup({ ttsDelay = {}, ttsFail = [] } = {}) {
  const out = [];
  const releases = {};
  const outbox = createOutbox({
    prefixFor,
    sendText: async (jid, text) => { out.push(`T ${text}`); },
    sendVoice: async (jid, note) => { out.push(`V ${note.who}`); },
    speak: async (text, bot) => {
      if (ttsFail.includes(bot.name)) throw new Error('tts down');
      if (ttsDelay[bot.name]) await new Promise((r) => { releases[bot.name] = r; });
      return { who: bot.name, seconds: 1 };
    },
  });
  return { out, outbox, releases };
}

test('הטקסט יוצא מיד, בלי לחכות להקלטה', async () => {
  const { out, outbox, releases } = setup({ ttsDelay: { Claude: true } });
  const ok = await outbox('g', claude, 'שלום', { spoken: true });
  assert.equal(ok, true);
  assert.deepEqual(out, ['T 🟣 *Claude:* שלום']); // ההקלטה עוד בהכנה
  releases.Claude();
  await tick();
  assert.deepEqual(out, ['T 🟣 *Claude:* שלום', 'V Claude']);
});

test('הסדר נשמר: ההקלטה של Claude לפני הטקסט של GPT, גם אם GPT מוכן קודם', async () => {
  const { out, outbox, releases } = setup({ ttsDelay: { Claude: true } });
  await outbox('g', claude, 'א', { spoken: true });
  const p = outbox('g', gpt, 'ב', { spoken: true });
  await tick();
  assert.deepEqual(out, ['T 🟣 *Claude:* א']); // GPT מחכה בתור
  releases.Claude();
  await p;
  await tick();
  assert.deepEqual(out, ['T 🟣 *Claude:* א', 'V Claude', 'T 🟢 *GPT:* ב', 'V GPT']);
});

test('"עצור" בזמן ההקראה – ההקלטה לא נשלחת', async () => {
  const { out, outbox, releases } = setup({ ttsDelay: { Claude: true } });
  let stopped = false;
  await outbox('g', claude, 'סיפור ארוך', { spoken: true, cancelled: () => stopped });
  stopped = true;
  releases.Claude();
  await tick();
  assert.deepEqual(out, ['T 🟣 *Claude:* סיפור ארוך']);
});

test('בוטל לפני שהטקסט יצא – לא נשלח כלום ומחזיר false', async () => {
  const { out, outbox } = setup();
  assert.equal(await outbox('g', claude, 'x', { spoken: true, cancelled: () => true }), false);
  assert.equal(await outbox('g', claude, 'x', { spoken: false, cancelled: () => true }), false);
  await tick();
  assert.deepEqual(out, []);
});

test('ההקראה נכשלה – עם טקסט: רק הטקסט; בלי טקסט: נשלח בכתב במקום', async () => {
  const a = setup({ ttsFail: ['Claude'] });
  await a.outbox('g', claude, 'היי', { spoken: true });
  await tick();
  assert.deepEqual(a.out, ['T 🟣 *Claude:* היי']);
  const b = setup({ ttsFail: ['Claude'] });
  assert.equal(await b.outbox('g', claude, 'היי', { spoken: true, withText: false }), true);
  assert.deepEqual(b.out, ['T 🟣 *Claude:* היי']);
});

test('רק קול (withText: false) – שם קצר ואז ההקלטה', async () => {
  const { out, outbox } = setup();
  await outbox('g', claude, 'היי', { spoken: true, withText: false });
  assert.deepEqual(out, ['T 🟣 *Claude:* 🎤', 'V Claude']);
});

test('בלי קול – רק טקסט', async () => {
  const { out, outbox } = setup();
  await outbox('g', gpt, 'היי', { spoken: false });
  assert.deepEqual(out, ['T 🟢 *GPT:* היי']);
});
