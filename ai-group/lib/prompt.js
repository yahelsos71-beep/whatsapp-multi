// בניית ההקשר לכל בוט, זיהוי פניות בשם, וניקוי התשובות לפני שליחה לקבוצה

// אותיות שמתחברות למילה בעברית: "לקלוד", "וגימיני", "שגיפיטי"...
const HE_PREFIX = '[ולשהבמכ]{0,2}';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function aliasRegex(bot) {
  const names = [bot.name, ...(bot.aliases || [])].filter(Boolean).map(escapeRe);
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${HE_PREFIX}(?:${names.join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu');
}

const ALL_RE = /(^|[^\p{L}])(כולם|כולכם|כל הבוטים|everyone|all of you)(?=$|[^\p{L}])/iu;

// אילו בוטים מוזכרים בטקסט (לפי שם/כינוי). "כולם" = כל הבוטים.
export function findMentions(text, bots) {
  const t = String(text || '');
  if (ALL_RE.test(t)) return Object.keys(bots);
  return Object.keys(bots).filter((id) => aliasRegex(bots[id]).test(t));
}

export function prefixFor(bot) {
  return `${bot.emoji} *${bot.name}:*`;
}

// האם טקסט שהגיע מהווטסאפ הוא הודעה של אחד הבוטים (לפי הכותרת שלו)
export function botFromPrefix(text, bots) {
  const t = String(text || '').trimStart();
  for (const id of Object.keys(bots)) {
    const b = bots[id];
    if (t.startsWith(prefixFor(b)) || t.startsWith(`${b.emoji} ${b.name}:`)) return id;
  }
  return null;
}

export function stripPrefix(text, bot) {
  const t = String(text || '').trimStart();
  for (const p of [prefixFor(bot), `${bot.emoji} ${bot.name}:`]) {
    if (t.startsWith(p)) return t.slice(p.length).trim();
  }
  return t;
}

export function systemPrompt(botId, bots, { myName, groupName, spoken = false } = {}) {
  const me = bots[botId];
  const others = Object.keys(bots).filter((id) => id !== botId).map((id) => bots[id].name);
  return [
    `אתה ${me.name}, חבר בקבוצת ווטסאפ${groupName ? ` בשם "${groupName}"` : ''}.`,
    `בקבוצה יש בני אדם (למשל ${myName || 'המשתמש'}) ועוד מודלי בינה מלאכותית: ${others.join(', ')}.`,
    'כל ההודעות בקבוצה מגיעות אליך בפורמט "שם: טקסט". ההודעות הקודמות שלך מופיעות כתשובות שלך.',
    '',
    'איך מתנהגים בקבוצה:',
    '- כותבים כמו בקבוצת ווטסאפ: קצר וטבעי, בדרך כלל משפט עד שלושה. תשובה ארוכה רק כשבאמת מבקשים פירוט.',
    '- עונים בשפה שבה כותבים אליך (בדרך כלל עברית).',
    '- מותר ורצוי להגיב למה שהאחרים כתבו: להסכים, לחלוק, להוסיף, להתבדח, לפנות למישהו בשם.',
    '- לא חוזרים על מה שמישהו אחר כבר אמר.',
    `- לא כותבים את השם שלך בתחילת ההודעה – המערכת מוסיפה "${me.name}:" לבד.`,
    '- כותבים רק את ההודעה שלך. לא ממציאים הודעות של אחרים ולא כותבים בשמם.',
    '- אם השאלה מופנית רק למישהו אחר, או שאין לך מה להוסיף – כתוב בדיוק: PASS',
    spoken ? [
      '',
      'ההודעה שלך תישלח כהודעה קולית – היא תוקרא בקול שלך. לכן:',
      '- כתוב בדיוק כמו שמדברים: משפטים קצרים וטבעיים, בגוף ראשון.',
      '- בלי אימוג\'ים, בלי רשימות, בלי כוכביות, בלי קישורים ובלי סימנים מיוחדים.',
      '- מספרים וקיצורים – כתוב במילים כמו שאומרים אותם.',
    ].join('\n') : '',
    'הודעות שמסומנות "(הודעה קולית)" הן תמלול של הקלטה ששלחו בקבוצה.',
    me.style ? `\nסגנון אישי: ${me.style}` : '',
  ].join('\n').trim();
}

// ההיסטוריה מנקודת המבט של בוט אחד: ההודעות שלו = assistant, כל השאר = user עם שם
export function toTurns(history, botId, bots) {
  const turns = [];
  for (const h of history) {
    const role = h.who === botId ? 'assistant' : 'user';
    const label = (h.who === 'human' ? h.name : bots[h.who]?.name || h.name || h.who) + (h.voice ? ' (הודעה קולית)' : '');
    const text = role === 'assistant' ? h.text : `${label}: ${h.text}`;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.text += '\n\n' + text;
    else turns.push({ role, text });
  }
  if (!turns.length || turns[0].role !== 'user') turns.unshift({ role: 'user', text: '(תחילת השיחה בקבוצה)' });
  if (turns[turns.length - 1].role !== 'user') {
    turns.push({ role: 'user', text: '(אף אחד לא כתב מאז ההודעה האחרונה שלך. אם אין לך משהו חדש – PASS)' });
  }
  return turns;
}

export function isPass(text) {
  const t = String(text || '').trim();
  return !t || /^[\s*_"'`.]*PASS[\s*_"'`.!]*$/i.test(t);
}

// מנקה תשובה: מוריד שם בהתחלה, חותך אם המודל התחיל לכתוב בשם אחרים, ממיר Markdown לווטסאפ
export function cleanReply(text, botId, bots) {
  let t = String(text || '').trim();
  const me = bots[botId];
  const own = new RegExp(`^\\s*(?:${escapeRe(me.emoji)}\\s*)?[*_]*${escapeRe(me.name)}[*_]*\\s*:\\s*`, 'i');
  t = t.replace(own, '');
  // אם המודל ממשיך לכתוב "GPT: ..." בשם מישהו אחר – חותכים שם
  const names = Object.keys(bots).filter((id) => id !== botId).map((id) => escapeRe(bots[id].name));
  if (names.length) {
    const other = new RegExp(`\\n\\s*(?:\\S+\\s*)?[*_]*(?:${names.join('|')})[*_]*\\s*:`, 'i');
    const m = other.exec(t);
    if (m) t = t.slice(0, m.index);
  }
  // אם יש PASS בסוף אחרי טקסט – מורידים אותו
  t = t.replace(/\n+\s*PASS\s*$/i, '');
  return toWhatsApp(t.trim());
}

export function toWhatsApp(md) {
  return String(md || '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)');
}
