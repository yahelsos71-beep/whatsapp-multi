// קריאה לשלושת המודלים. turns = [{ role: 'user'|'assistant', text }]

const TIMEOUT_MS = 90000;

async function post(url, headers, body) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await r.text();
      if (r.ok) return JSON.parse(text);
      lastErr = new Error(`${r.status} ${text.slice(0, 300)}`);
      // שגיאה זמנית (עומס / הגבלת קצב) – מנסים שוב. שגיאה אחרת (מפתח/מודל לא נכון) – לא.
      if (![408, 429, 500, 502, 503, 504, 529].includes(r.status)) break;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
  }
  throw lastErr;
}

async function anthropic(bot, system, turns) {
  const data = await post(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': bot.apiKey, 'anthropic-version': '2023-06-01' },
    {
      model: bot.model,
      max_tokens: bot.maxTokens || 1024,
      system,
      messages: turns.map((t) => ({ role: t.role, content: t.text })),
    },
  );
  return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

async function openai(bot, system, turns) {
  const data = await post(
    'https://api.openai.com/v1/chat/completions',
    { Authorization: `Bearer ${bot.apiKey}` },
    {
      model: bot.model,
      messages: [{ role: 'system', content: system }, ...turns.map((t) => ({ role: t.role, content: t.text }))],
    },
  );
  return data.choices?.[0]?.message?.content || '';
}

async function google(bot, system, turns) {
  const data = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(bot.model)}:generateContent`,
    { 'x-goog-api-key': bot.apiKey },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] })),
    },
  );
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('');
}

const PROVIDERS = { anthropic, openai, google };

export async function complete(bot, system, turns) {
  const fn = PROVIDERS[bot.provider];
  if (!fn) throw new Error(`ספק לא מוכר: ${bot.provider}`);
  return fn(bot, system, turns);
}
