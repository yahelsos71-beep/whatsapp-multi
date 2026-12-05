// שליחת תשובות של בוטים – מהר, ובסדר הנכון.
// הטקסט יוצא מיד; ההקלטה נוצרת ברקע ונשלחת מתחתיו.
// כל מה שיוצא לקבוצה עובר בתור אחד, כדי שההקלטה של Claude לא תופיע מתחת לטקסט של GPT.
export function createOutbox({ sendText, sendVoice, speak, prefixFor, log = () => {}, presence = () => {} }) {
  const queues = new Map(); // jid -> Promise (סוף התור)

  function enqueue(jid, fn) {
    const prev = queues.get(jid) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(jid, next.catch(() => {}));
    return next;
  }

  // מחזיר true אם משהו נשלח, false אם בוטל לפני שנשלח
  return async function botSend(jid, bot, text, { cancelled = () => false, spoken = false, withText = true } = {}) {
    const full = `${prefixFor(bot)} ${text}`;
    if (!spoken) {
      return enqueue(jid, async () => {
        if (cancelled()) return false;
        await sendText(jid, full, bot);
        return true;
      });
    }

    presence(jid, 'recording');
    // ההקראה מתחילה כבר עכשיו, במקביל לשליחת הטקסט ולבוט הבא
    const notePromise = speak(text, bot).catch((e) => {
      log(`⚠️ הקראה נכשלה ל-${bot.name}: ${e.message}`);
      return null;
    });

    let textSent = false;
    if (withText) {
      textSent = await enqueue(jid, async () => {
        if (cancelled()) return false;
        await sendText(jid, full, bot);
        return true;
      });
      if (!textSent) return false;
    }

    const voiceDone = enqueue(jid, async () => {
      const note = await notePromise;
      if (cancelled()) return textSent; // "עצור" – ההקלטה לא נשלחת
      if (!note) {
        if (!withText) { await sendText(jid, full, bot); return true; } // בלי קול – לפחות בכתב
        return textSent;
      }
      if (!withText) await sendText(jid, `${prefixFor(bot)} 🎤`, bot);
      await sendVoice(jid, note);
      log(`   🎤 ${bot.name} – הודעה קולית (${note.seconds} שנ')`);
      return true;
    });

    // עם טקסט – לא מחכים להקלטה (הבוט הבא כבר מתחיל לחשוב). בלי טקסט – מחכים.
    return withText ? true : voiceDone;
  };
}
