// بنسل الذكي: وسيط بين التطبيق و Gemini.
// المفتاح متخزن في إعدادات Cloudflare Pages باسم GEMINI_KEY، ومش بيوصل للموبايل أبداً.
// مفيش حد يقدر يستخدمه غير اللي داخل التطبيق بحساب جوجل متسجل في مشروع pensell-addcb.
const PROJECT = 'pensell-addcb';
let JWKS = null, JWKS_AT = 0, MODEL = null, MODEL_AT = 0;

const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

// التأكد من توكن Firebase (RS256) من غير أي مكتبات
async function verify(tok) {
  const [h, p, sig] = String(tok || '').split('.');
  if (!h || !p || !sig) throw new Error('no token');
  const dec = x => JSON.parse(new TextDecoder().decode(b64u(x)));
  const H = dec(h), P = dec(p), now = Date.now() / 1000;
  if (H.alg !== 'RS256' || P.aud !== PROJECT || P.iss !== 'https://securetoken.google.com/' + PROJECT || !P.sub || P.exp < now || P.iat > now + 300) throw new Error('claims');
  if (!JWKS || Date.now() - JWKS_AT > 3600e3) {
    JWKS = (await (await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')).json()).keys || [];
    JWKS_AT = Date.now();
  }
  const k = JWKS.find(x => x.kid === H.kid);
  if (!k) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p))) throw new Error('sig');
  return P;
}

// اختيار أحسن موديل Flash متاح للمفتاح (بيتحدّث كل 6 ساعات)
async function pickModel(apiKey) {
  if (MODEL && Date.now() - MODEL_AT < 6 * 3600e3) return MODEL;
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': apiKey } });
    const j = await r.json();
    const L = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace('models/', ''))
      .filter(n => /^gemini-[\d.]+-flash/.test(n) && !/lite|image|tts|live|audio|exp|thinking|8b|native/.test(n));
    const score = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0) * 10 - (/preview/.test(n) ? 1 : 0) - (/-\d{3}$/.test(n) ? .5 : 0);
    L.sort((a, b) => score(b) - score(a));
    MODEL = L[0] || 'gemini-2.5-flash';
  } catch (e) { MODEL = 'gemini-2.5-flash'; }
  MODEL_AT = Date.now();
  return MODEL;
}

export async function onRequestPost({ request, env }) {
  if (!env.GEMINI_KEY) return json({ error: 'no_key' }, 500);
  let user;
  try { user = await verify((request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')); }
  catch (e) { return json({ error: 'auth' }, 401); }
  let b;
  try { b = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
  const contents = Array.isArray(b.contents) ? b.contents.slice(-40) : [];
  if (!contents.length) return json({ error: 'empty' }, 400);
  if (JSON.stringify(contents).length > 250000) return json({ error: 'too_big' }, 413);
  const model = await pickModel(env.GEMINI_KEY);
  const body = {
    contents,
    ...(b.system ? { systemInstruction: { parts: [{ text: String(b.system).slice(0, 80000) }] } } : {}),
    ...(Array.isArray(b.tools) && b.tools.length ? { tools: [{ functionDeclarations: b.tools.slice(0, 20) }] } : {}),
    generationConfig: { temperature: 0.7, maxOutputTokens: 4096 }
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(body)
  });
  let j = {};
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) { if (r.status === 404) MODEL = null; return json({ error: 'gemini', status: r.status, msg: j?.error?.message || '' }, r.status === 429 ? 429 : 502); }
  const parts = (j.candidates?.[0]?.content?.parts || []).filter(x => !x.thought);
  return json({ model, parts, usage: j.usageMetadata || null });
}

export async function onRequestGet() { return json({ ok: true, name: 'pensell-ai' }); }
