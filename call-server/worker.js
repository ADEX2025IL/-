'use strict';
// בדרכו - תמלול וסיכום שיחות נהגים בשרת
// מושך הקלטות חדשות מהדרייב, מתמלל בעברית, מסכם עם מודל מקומי ושומר סיכום + רשומה ל-CRM בדרייב.
// הגדרות בקובץ .env שליד הקובץ הזה. תבנית הסיכום: prompts/call-summary.txt (אפשר לערוך בכל רגע).
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DIR = __dirname;
for (const line of (fs.existsSync(path.join(DIR, '.env')) ? fs.readFileSync(path.join(DIR, '.env'), 'utf8') : '').split('\n')) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const env = process.env;
const cfg = {
  scriptUrl: env.DRIVE_SCRIPT_URL || '',
  token: env.DRIVE_TOKEN || '',
  pollMs: Math.max(20, Number(env.CALLS_POLL_SECONDS || 60)) * 1000,
  whisper: env.WHISPER_EXE || path.join(DIR, 'whisper.cpp/build/bin/whisper-cli'),
  model: env.WHISPER_MODEL || path.join(DIR, 'models/ivrit-large-v3-turbo.bin'),
  threads: String(env.WHISPER_THREADS || 2),
  ollama: (env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, ''),
  llm: env.SUMMARY_MODEL || 'gemma3:4b',
};
const WORK = path.join(DIR, 'work');
const STATE = path.join(DIR, 'state.json');
const log = (...a) => console.log(new Date().toISOString(), ...a);

function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (_) { return { since: '1970-01-01T00:00:00Z', calls: {} }; } }
function saveState(s) { fs.writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 1)); fs.renameSync(STATE + '.tmp', STATE); }

async function callScript(action, extra) {
  const res = await fetch(cfg.scriptUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: cfg.token, action, ...extra }), redirect: 'follow' });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch (_) { throw new Error('הסקריפט בדרייב לא החזיר תשובה תקינה'); }
  if (!body.ok) throw new Error(body.error === 'unauthorized' ? 'הסיסמה (DRIVE_TOKEN) לא תואמת לסקריפט' : body.error);
  return body;
}

function run(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(file)}: ${(stderr || err.message).toString().slice(-300)}`));
      resolve(stdout);
    });
  });
}

function loadPrompt() {
  const p = path.join(DIR, 'prompts', 'call-summary.txt');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : 'סכם את שיחת הטלפון הבאה עם נהג:\n\n{{transcript}}';
}

async function summarize(call, transcript) {
  const when = new Date(call.startedAt).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const message = loadPrompt().replaceAll('{{transcript}}', transcript).replaceAll('{{phone}}', call.phone || 'לא ידוע')
    .replaceAll('{{contact}}', call.contact || 'לא ידוע').replaceAll('{{date}}', when);
  const res = await fetch(`${cfg.ollama}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: cfg.llm, stream: false, messages: [{ role: 'user', content: message }], options: { temperature: 0.2, num_ctx: 8192 } }) });
  if (!res.ok) throw new Error(`מודל הסיכום החזיר ${res.status}`);
  const body = await res.json();
  const text = String((body.message && body.message.content) || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/^[\s\S]*?<\/think(?:ing)?>/i, '').trim();
  if (!text) throw new Error('הסיכום חזר ריק');
  const topic = (text.match(/^\s*\**\s*נושא\s*\**\s*[:：]\s*(.+)$/m) || [])[1] || text.split('\n').find((l) => l.trim()) || '';
  return { text, topic: topic.replace(/\*/g, '').trim().slice(0, 140) };
}

function toMobile(raw) {
  let p = String(raw || '').replace(/\D/g, '');
  if (/^9725\d{8}$/.test(p)) p = '0' + p.slice(3);
  if (/^5\d{8}$/.test(p)) p = '0' + p;
  return /^05\d{8}$/.test(p) ? p : null;
}
function field(text, name) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.replace(/\*/g, '').trim().startsWith(name));
  if (i < 0) return '';
  const clean = lines[i].replace(/\*/g, '');
  const after = clean.slice(clean.indexOf(name) + name.length).replace(/^[^:：]*[:：]\s*/, '').trim();
  if (after) return after.slice(0, 500);
  const next = (lines[i + 1] || '').replace(/^[-•*\s]+/, '').trim();
  return /[:：]$/.test(next) ? '' : next.slice(0, 500);
}

async function processOne(st, c) {
  fs.mkdirSync(WORK, { recursive: true });
  if (!c.transcript) {
    const dl = await callScript('download', { id: c.id });
    const src = path.join(WORK, `c-${c.id}${path.extname(c.name) || '.m4a'}`);
    const wav = path.join(WORK, `c-${c.id}.wav`);
    const out = path.join(WORK, `c-${c.id}`);
    fs.writeFileSync(src, Buffer.from(dl.data, 'base64'));
    try {
      await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], 10 * 60 * 1000);
      const t0 = Date.now();
      await run(cfg.whisper, ['-m', cfg.model, '-l', 'he', '-t', cfg.threads, '-nt', '-otxt', '-of', out, '-f', wav], 3 * 60 * 60 * 1000);
      c.transcribeSec = Math.round((Date.now() - t0) / 1000);
      c.transcript = fs.readFileSync(out + '.txt', 'utf8').replace(/\s*\n\s*/g, '\n').trim() || '(לא זוהה דיבור בהקלטה)';
    } finally {
      for (const f of [src, wav, out + '.txt']) fs.rmSync(f, { force: true });
    }
    saveState(st);
  }
  const { text, topic } = await summarize(c, c.transcript);
  const when = new Date(c.startedAt).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const file = `שיחה עם ${c.contact || c.phone || 'נהג'} ${c.phone ? '(' + c.phone + ')' : ''}\n${when}\nהקלטה: ${c.url || ''}\n\n=== סיכום ===\n${text}\n\n=== תמליל ===\n${c.transcript}\n`;
  let summaryUrl = null;
  try { summaryUrl = (await callScript('saveSummary', { name: c.name, month: c.month, text: file })).url; }
  catch (e) { log('לא הצלחתי לשמור סיכום בדרייב:', e.message); }
  const mobile = toMobile(c.phone);
  if (mobile) {
    const at = Date.parse(c.startedAt) || Date.now();
    const rec = { id: 'rec-' + c.id, phone: mobile, at, outcome: 'answered',
      summary: `📞 שיחה מוקלטת (${c.durationSec ? Math.round(c.durationSec / 60) + ' דק\'' : 'אורך לא ידוע'})\n` + text +
        (summaryUrl ? `\n\nקובץ מלא בדרייב: ${summaryUrl}` : '') + `\n\n--- תמליל ---\n${c.transcript}`,
      nextStep: field(text, 'משימות להמשך'), driverSaid: field(text, 'מה הנהג ביקש או דיווח') };
    if (/^אין\.?$/.test(rec.nextStep)) rec.nextStep = '';
    // ה-CRM קורא את הקובץ דרך חיבור הדרייב, שהופך טקסט ל-Markdown ומשבש JSON. לכן הרשומה נשמרת כ-hex.
    const hex = Buffer.from(JSON.stringify(rec), 'utf8').toString('hex').replace(/(.{96})/g, '$1\n');
    await callScript('saveSummary', { name: `call-${at}-${mobile}.txt`, month: c.month, text: `BEDARKO-CALL-V2\n${hex}\nEND\n` });
  }
  Object.assign(c, { status: 'done', error: null, topic, summaryUrl, doneAt: new Date().toISOString() });
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  const st = loadState();
  try {
    const { files } = await callScript('list', { since: st.since });
    for (const f of files) {
      if (st.calls[f.id]) continue;
      const m = f.meta || {};
      st.calls[f.id] = { id: f.id, name: f.name, month: f.month, url: f.url, phone: m.phone || '', contact: m.contact || m.who || '',
        startedAt: m.startedAt ? new Date(m.startedAt).toISOString() : f.createdAt, durationSec: Number(m.durationSec) || null, status: 'new' };
      if (f.createdAt > st.since) st.since = f.createdAt;
    }
    saveState(st);
    const queue = Object.values(st.calls).filter((c) => c.status === 'new' || (c.status === 'error' && (c.tries || 0) < 5 && Date.now() - Date.parse(c.errAt) > 30 * 60 * 1000))
      .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
    for (const c of queue) {
      log('מעבד', c.name);
      try { await processOne(st, c); log('הושלם', c.name, c.transcribeSec ? `(תמלול ${c.transcribeSec} שניות)` : ''); }
      catch (e) { Object.assign(c, { status: 'error', error: e.message, errAt: new Date().toISOString(), tries: (c.tries || 0) + 1 }); log('שגיאה', c.name, e.message); }
      saveState(st);
    }
  } catch (e) {
    log('שגיאה בבדיקת הקלטות:', e.message);
  } finally {
    busy = false;
  }
}

if (!cfg.scriptUrl || !cfg.token) { console.error('חסרים DRIVE_SCRIPT_URL או DRIVE_TOKEN בקובץ .env'); process.exit(1); }
if (process.argv.includes('--once')) tick().then(() => process.exit(0));
else { log('פועל. בודק הקלטות חדשות כל', cfg.pollMs / 1000, 'שניות'); tick(); setInterval(tick, cfg.pollMs); }
