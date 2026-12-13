// Optional Gemini intent mapper. Only used when GEMINI_API_KEY is set and keywords found nothing.
// Any error/timeout returns null so the bot falls back to its keyword flow. The key is never logged.
// Spec said gemini-2.5-flash-lite, but Google returns 404 for it on new keys (Dec 2026).
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const TIMEOUT_MS = 6000;
// Each intent is a bot action id (see act() in bot.js).
const INTENTS = ['home', 'menu', 'cart', 'checkout', 'book', 'track', 'offers', 'talk', 'reorder', 'points', 'payinfo', 'qr', 'eta', 'hours', 'location', 'cancel', 'thanks',
  'pref:delivery', 'pref:pickup', 'pref:dinein', 'none'];
const LANG = { hi: 'Hindi in Devanagari script', hinglish: 'Hinglish (Hindi written in Roman letters, e.g. "Aapka order taiyaar hai")', en: 'English' };

let client = null;
function getClient() {
  if (client) return client;
  const { GoogleGenAI } = require('@google/genai'); // optional dependency; throws if not installed
  client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

const enabled = () => Boolean(process.env.GEMINI_API_KEY);

async function parse(text, lang, items) {
  if (!enabled()) return null;
  const ids = new Set(items.map((i) => i.id));
  const prompt = `You map WhatsApp messages for a pure-veg Indian restaurant demo to JSON.
Menu item ids: ${items.map((i) => `${i.id} (${i.name})`).join(', ')}.
Intents: ${INTENTS.join(', ')} (payinfo = how to pay, qr = wants a payment QR, eta = how long food takes, hours = opening time,
location = restaurant address, pref:* = wants delivery / pickup / dine-in, thanks = says thank you).
The message may be English, Hindi (Devanagari) or Hinglish (Roman-script Hindi).
Return ONLY JSON: {"intent": one of the intents, "items": [{"id": menu id, "qty": 1-20}], "reply": short friendly reply in ${LANG[lang] || LANG.en}, max 25 words}.
If the user wants dishes, fill items. Never invent ids. Message: ${JSON.stringify(text)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await getClient().models.generateContent({
      model: MODEL,
      contents: prompt,
      config: { responseMimeType: 'application/json', maxOutputTokens: 300, temperature: 0, abortSignal: ac.signal },
    });
    const j = JSON.parse(res.text);
    return {
      intent: INTENTS.includes(j.intent) ? j.intent : 'none',
      items: Array.isArray(j.items) ? j.items.filter((x) => x && ids.has(x.id)).slice(0, 10).map((x) => ({ id: x.id, qty: Math.max(1, Math.min(20, Math.floor(Number(x.qty)) || 1)) })) : [],
      reply: typeof j.reply === 'string' ? j.reply.slice(0, 200) : '',
    };
  } catch (e) {
    console.warn(`[ai] fallback to keywords: ${e.name}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { parse, enabled, MODEL };
