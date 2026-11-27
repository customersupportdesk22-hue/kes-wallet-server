// Shared AI helper: text chat + image (vision) calls.
// Uses ANTHROPIC_API_KEY if set, otherwise GEMINI_API_KEY. Returns '' / null when no key is configured.
const ANTHROPIC_KEY = () => process.env.ANTHROPIC_API_KEY || '';
const GEMINI_KEY = () => process.env.GEMINI_API_KEY || '';

const aiConfigured = () => !!(ANTHROPIC_KEY() || GEMINI_KEY());

// "data:image/jpeg;base64,AAAA" -> { mime, data }
function parseDataUrl(s) {
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/s.exec(String(s || ''));
  if (!m) return null;
  return { mime: m[1] === 'image/jpg' ? 'image/jpeg' : m[1], data: m[2] };
}

/**
 * aiGenerate({ system, messages, images, json, maxTokens, model })
 *  messages: [{ role: 'user'|'assistant', content: 'text' }]   (last one should be 'user')
 *  images:   [{ mime, data(base64) }]  attached to the last user message
 *  returns the model's text, or throws.
 */
async function aiGenerate({ system, messages, images = [], json = false, maxTokens = 500, vision = false, timeoutMs = 25000 }) {
  if (ANTHROPIC_KEY()) {
    const model = vision
      ? (process.env.ANTHROPIC_VISION_MODEL || 'claude-haiku-5-5')
      : (process.env.ANTHROPIC_CHAT_MODEL || process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5');
    const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
    if (images.length) {
      const last = msgs[msgs.length - 1];
      last.content = [
        ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } })),
        { type: 'text', text: last.content }
      ];
    }
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_KEY(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: msgs }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Anthropic ' + r.status + ': ' + String(data && data.error && data.error.message || '').slice(0, 120));
    return (data.content || []).map((c) => c.text || '').join('').replace(/```json|```/g, '').trim();
  }

  if (GEMINI_KEY()) {
    const models = [process.env.GEMINI_MODEL || 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']
      .filter((m, i, a) => a.indexOf(m) === i);
    const contents = messages.map((m, i) => {
      const parts = [{ text: m.content }];
      if (images.length && i === messages.length - 1) {
        images.forEach((im) => parts.unshift({ inlineData: { mimeType: im.mime, data: im.data } }));
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts };
    });
    let lastErr = 'Gemini unavailable';
    for (const model of models) {
      // Attempt 1 turns Gemini's hidden "thinking" off (it otherwise uses up the reply budget and cuts answers off).
      // Attempt 2 is for models that do not accept that setting.
      for (const withThinking of [true, false]) {
        try {
          const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY() },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents,
              generationConfig: { ...(json ? { responseMimeType: 'application/json' } : {}), maxOutputTokens: maxTokens, temperature: 0.4, ...(withThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}) }
            }),
            signal: AbortSignal.timeout(timeoutMs)
          });
          const data = await r.json().catch(() => ({}));
          if (r.ok) {
            const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
            const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('').replace(/```json|```/g, '').trim();
            if (text) return text;
            lastErr = 'Gemini empty reply'; break;
          }
          lastErr = 'Gemini ' + r.status;
          if (r.status === 400 && withThinking) continue;           // retry this model without the thinking setting
          if (![429, 500, 503, 504, 404].includes(r.status)) throw new Error(lastErr);
          break;
        } catch (e) { lastErr = 'Gemini ' + (e && (e.message || e.name)); break; }
      }
    }
    throw new Error(lastErr);
  }
  throw new Error('AI not configured');
}

module.exports = { aiGenerate, aiConfigured, parseDataUrl };
