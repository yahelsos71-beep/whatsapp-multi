// המוח של הקבוצה: מי עונה, באיזה סדר, ומתי עוצרים.
// לא תלוי בווטסאפ – מקבל פונקציות ask / send / typing, כדי שאפשר יהיה לבדוק אותו.
import { findMentions, systemPrompt, toTurns, isPass, cleanReply } from './prompt.js';

const shuffle = (a) => {
  const r = [...a];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
};

// "עצור" / "עצרו" / "עצור!" – הודעה שכולה רק המילה הזו
export const isStop = (text) => /^\s*(עצור|עצרו|stop)[\s!.]*$/i.test(String(text || ''));

export class GroupChat {
  constructor(opts) {
    this.jid = opts.jid;
    this.groupName = opts.groupName || '';
    this.bots = opts.bots; // { id: botConfig } – רק בוטים פעילים
    this.ask = opts.ask; // (botId, system, turns) => Promise<string>
    this.send = opts.send; // (botId, text, { cancelled }) => Promise<false אם לא נשלח>
    this.spoken = opts.spoken || (() => false); // () => האם התשובות ייצאו כהודעות קוליות
    this.typing = opts.typing || (async () => {});
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log || (() => {});
    this.save = opts.save || (() => {});
    this.myName = opts.myName || '';
    this.maxBotMessages = opts.maxBotMessages ?? 5;
    this.extraRounds = opts.extraRounds ?? 1;
    this.historySize = opts.historySize ?? 40;
    this.debounceMs = opts.debounceMs ?? 1500;
    this.gapMs = opts.gapMs ?? [400, 1200];
    this.history = opts.history || [];
    this.seq = 0; // מונה הודעות שרק עולה (ההיסטוריה עצמה נחתכת)
    this.gen = 0;
    this.paused = false;
    this.lastHumanVoice = false;
  }

  push(entry) {
    this.seq++;
    this.history.push({ ...entry, ts: Date.now() });
    if (this.history.length > this.historySize) this.history.splice(0, this.history.length - this.historySize);
    this.save(this.history);
  }

  // "עצור" – כולם מפסיקים מיד (גם מי שכבר באמצע לכתוב). בהודעה הבאה שלך הם חוזרים לענות.
  async stop() {
    this.gen++;
    this.log('✋ עצור – כולם שותקים');
    await this.typing(false);
  }

  reset() {
    this.gen++;
    this.history = [];
    this.save(this.history);
  }

  // הודעה מבן אדם בקבוצה. מחזיר Promise שמסתיים כשהבוטים סיימו לענות (או כשהסבב בוטל)
  onHuman(name, text, quotedText = '', meta = {}) {
    if (isStop(text)) return this.stop();
    this.lastHumanVoice = !!meta.voice;
    this.push({ who: 'human', name, text, ...(meta.voice ? { voice: true } : {}) });
    const myGen = ++this.gen;
    if (this.paused) return Promise.resolve();
    const mentioned = findMentions(text, this.bots);
    const quoted = quotedText ? findMentions(quotedText.slice(0, 40), this.bots) : [];
    const targets = [...new Set([...mentioned, ...quoted])];
    return this.round(myGen, targets);
  }

  async round(myGen, targets) {
    // מחכים רגע – אם כותבים עוד הודעה מיד, מתחילים סבב חדש שרואה את שתיהן
    await this.sleep(this.debounceMs);
    if (myGen !== this.gen) return;

    const ids = Object.keys(this.bots);
    let queue = targets.length ? [...targets] : shuffle(ids);
    let budget = this.maxBotMessages;
    let pass = 0;
    const askedAt = {}; // botId -> מונה ההודעות אחרי התור האחרון שלו

    while (budget > 0) {
      if (!queue.length) {
        // סבב נוסף: מי שמישהו כתב אחריו מקבל הזדמנות להגיב (יכול גם לשתוק)
        if (pass >= this.extraRounds) break;
        pass++;
        queue = shuffle(ids.filter((id) => this.seq > (askedAt[id] ?? -1)));
        if (!queue.length) break;
      }
      const botId = queue.shift();
      if (!this.bots[botId]) continue; // הוצא מההגדרות באמצע הסבב

      await this.typing(true);
      let reply;
      try {
        const system = systemPrompt(botId, this.bots, { myName: this.myName, groupName: this.groupName, spoken: this.spoken() });
        reply = await this.ask(botId, system, toTurns(this.history, botId, this.bots));
      } catch (e) {
        this.log(`⚠️ ${this.bots[botId].name} נכשל: ${e.message}`);
        askedAt[botId] = this.seq;
        continue;
      }
      if (myGen !== this.gen) return; // בינתיים נכתבה הודעה חדשה – הסבב הזה בוטל
      askedAt[botId] = this.seq;
      if (isPass(reply)) {
        this.log(`   ${this.bots[botId].name} שותק (PASS)`);
        continue;
      }
      const text = cleanReply(reply, botId, this.bots);
      if (!text) continue;

      const ok = await this.send(botId, text, { cancelled: () => myGen !== this.gen });
      if (ok === false || myGen !== this.gen) return; // בוטל בזמן ההקלטה
      this.push({ who: botId, name: this.bots[botId].name, text });
      askedAt[botId] = this.seq;
      budget--;

      // מי שהבוט הזה פנה אליו בשם – עונה הבא בתור
      for (const other of findMentions(text, this.bots).reverse()) {
        if (other === botId) continue;
        queue = queue.filter((q) => q !== other);
        queue.unshift(other);
      }
      if (budget > 0 && queue.length) {
        const [a, b] = this.gapMs;
        await this.sleep(a + Math.random() * (b - a));
        if (myGen !== this.gen) return;
      }
    }
    await this.typing(false);
  }
}
