/**
 * /api/lesson-ai  —  يسأل صور الحصة ويلخّصها (Gemini vision)
 * POST { lessonId, question }        -> { answer }
 * POST { lessonId, mode: 'summary' } -> { points: [..5], questions: [..3] }
 * المفتاح: process.env.GEMINI_API_KEY (بيتحط في فيرسل، مش في الصفحة)
 */
const DB_URL = 'https://mr-talaat-default-rtdb.firebaseio.com';
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const MAX_IMAGES = 10;
const SUMMARY_TTL = 15 * 60 * 1000;
const QUIZ_BUILD = 'single-answer-1';

const rate = new Map();               // ip -> {count, ts}  (best effort, per instance)
const summaryCache = new Map();       // lessonId -> summary object

function limited(ip) {
  const now = Date.now();
  const rec = rate.get(ip) || { count: 0, ts: now };
  if (now - rec.ts > 60 * 60 * 1000) { rec.count = 0; rec.ts = now; }
  rec.count += 1;
  rate.set(ip, rec);
  return rec.count > 40;               // 40 requests / hour / IP
}

async function getAllLessons() {
  const r = await fetch(`${DB_URL}/lessons.json?shallow=false`);
  if (!r.ok) throw new Error('db ' + r.status);
  const data = await r.json() || {};
  const list = Array.isArray(data) ? data.filter(Boolean) : Object.values(data);
  return list.filter(Boolean);
}

async function getLesson(lessonId) {
  const r = await fetch(`${DB_URL}/lessons.json?shallow=false`);
  if (!r.ok) throw new Error('db ' + r.status);
  const data = await r.json() || {};
  const list = Array.isArray(data) ? data.filter(Boolean) : Object.values(data);
  return list.find(l => l && l.id === lessonId) || null;
}

function thumb(url, w) {
  if (!url || url.indexOf('res.cloudinary.com') === -1) return url;
  return url.replace('/upload/', '/upload/w_' + (w || 1100) + ',q_65,f_jpg/');
}

async function fetchInline(url) {
  // لو الصورة كبيرة على الموديل، نجرب نسخة أصغر قبل ما نستسلم
  const tries = [thumb(url, 1100), thumb(url, 800)];
  for (let i = 0; i < tries.length; i++) {
    const u = tries[i];
    if (i && u === tries[0]) break;
    let r;
    try { r = await fetch(u); } catch (e) { continue; }
    if (!r.ok) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3.5 * 1024 * 1024) continue;
    const mime = r.headers.get('content-type') || 'image/jpeg';
    return { inline_data: { mime_type: mime.split(';')[0], data: buf.toString('base64') } };
  }
  return null;
}

function inlineFromDataUrl(u) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(u || '');
  if (!m) return null;
  return { inlineData: { mimeType: m[1], data: m[2] } };
}

const QUIZ_STOP = new Set(('choose the correct answer after before having and to a an of in on at it was were is are be been being he she they i we you my his her our their that this which with for from had has have do does did not as by so but if when while').split(' '));

function dedupeQuestions(list) {
  const seen = new Set();
  const out = [];
  for (const q of (list || [])) {
    if (!q || !q.q || !Array.isArray(q.options)) continue;
    const words = String(q.q).toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(function (w) { return w && !QUIZ_STOP.has(w) && w.length > 2; });
    const answer = (q.options[q.answer] || '').toLowerCase().replace(/[^a-z\s]/g, '').trim();
    const sig = words.sort().join('|') + '::' + answer;
    const loose = words.sort().join('|');
    if (seen.has(sig) || seen.has(loose)) continue;
    seen.add(sig);
    seen.add(loose);
    out.push(q);
  }
  return out;
}

function stemOf(word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  if (/^(having|have|has|had|being|been|is|are|was|were|be|to)$/.test(w)) return '';
  if (w.length > 4 && /ing$/.test(w)) w = w.slice(0, -3);
  else if (w.length > 3 && /ied$/.test(w)) w = w.slice(0, -3) + 'y';
  else if (w.length > 3 && /ed$/.test(w)) w = w.slice(0, -2);
  if (w.length > 3 && /e$/.test(w)) w = w.slice(0, -1);
  if (w.length > 3 && /([a-z])\1$/.test(w)) w = w.slice(0, -1);
  return w;
}

function formKind(opt) {
  const t = String(opt || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^having\s+[a-z]/.test(t)) return 'having';
  if (/^(had|has|have)\s+[a-z]/.test(t)) return 'perf';
  if (/^to\s+[a-z]/.test(t)) return 'to';
  if (/^[a-z]+ing$/.test(t) && t.length >= 5) return 'ing';
  if (/^[a-z]{3,}(ed|d)$/.test(t)) return 'past';
  return 'other';
}

// أفعال شاذة: كل الأشكال بترجع لنفس الفعل
const IRREG_GROUPS = ('go went gone|do did done|be was were been|see saw seen|eat ate eaten|write wrote written|take took taken|make made|have had|come came|run ran|give gave given|get got gotten|speak spoke spoken|break broke broken|drink drank drunk|begin began begun|drive drove driven|ride rode ridden|sing sang sung|swim swam swum|choose chose chosen|forget forgot forgotten|find found|buy bought|bring brought|think thought|teach taught|catch caught|leave left|sleep slept|keep kept|feel felt|meet met|say said|tell told|sell sold|win won|lose lost|pay paid|build built|send sent|spend spent|sit sat|stand stood|understand understood|wear wore worn|fly flew flown|grow grew grown|know knew known|throw threw thrown|fall fell fallen|wake woke woken|steal stole stolen|hide hid hidden|bite bit bitten|blow blew blown|draw drew drawn|show shown').split('|');
const IRREG = (() => {
  const m = {};
  IRREG_GROUPS.forEach(g => { const w = g.split(' '); w.forEach(x => { m[x] = w[0]; }); });
  return m;
})();

function verbId(word) {
  const w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  if (IRREG[w]) return IRREG[w];
  return stemOf(w);
}

function normOpt(o) {
  return String(o || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
}

// سؤال فيه أكتر من إجابة صح = خطر على الطالب. نصلّح أو نرمي السؤال.
function sanitizeSingle(q) {
  if (!q || !q.q || !Array.isArray(q.options) || q.options.length < 2) return null;
  const opts = q.options.slice(0, 4).map(o => String(o == null ? '' : o).trim());
  while (opts.length < 4) opts.push('');
  const ans = Math.max(0, Math.min(opts.length - 1, Number(q.answer) || 0));
  const seen = {};
  for (let i = 0; i < opts.length; i++) {
    const k = normOpt(opts[i]);
    if (!k) return null;
    if (seen[k] !== undefined) return null;      // اختيارين متطابقين
    seen[k] = i;
  }
  const pre = String(q.q).toLowerCase().split(/\.{3,}|_{3,}|…/)[0] || '';
  const subjectAfterPrep = /\b(after|before)\s+(he|she|it|they|we|i|you)\s*$/.test(pre);
  // أسئلة الروابط: لو الإجابة رابط وفيه رابط تاني، الاتنين بينفعوا -> نستبدل التاني بشكل غلط
  const CONNECTORS = ['after', 'before', 'while', 'when', 'as', 'since', 'until', 'till', 'because', 'although', 'though', 'if', 'unless', 'so', 'but', 'and', 'or', 'whereas'];
  const isConn = (o) => CONNECTORS.indexOf(String(o).trim().toLowerCase()) !== -1;
  if (isConn(opts[ans])) {
    const fillers = ['Having', 'Have', 'Has', 'Had', 'To have', 'Being'];
    for (let i = 0; i < opts.length; i++) {
      if (i === ans || !isConn(opts[i])) continue;
      const f = fillers.find(c => opts.every((o, j) => j === i || normOpt(o) !== normOpt(c)));
      if (!f) return null;
      opts[i] = f;
    }
  }
  const ansKind = formKind(opts[ans]);
  const ansVerb = verbId(String(opts[ans]).replace(/^(having|had|has|have|to)\s+/i, ''));
  for (let i = 0; i < opts.length; i++) {
    if (i === ans) continue;
    const k = formKind(opts[i]);
    const v = verbId(String(opts[i]).replace(/^(having|had|has|have|to)\s+/i, ''));
    if (!ansVerb || !v || v !== ansVerb) continue;
    // After/Before + V-ing و After/Before + having + PP الاتنين صح -> نشيل التاني
    const pair = [ansKind, k].sort().join('+');
    const bad = pair === 'having+ing' || (subjectAfterPrep && pair === 'past+perf');
    if (!bad) continue;
    const cands = (k === 'ing')
      ? [opts[i].replace(/ing$/i, 'ed'), 'was ' + opts[i], 'has ' + opts[i].replace(/ing$/i, 'ed')]
      : (k === 'perf')
        ? ['was ' + opts[i].replace(/^(had|has|have)\s+/i, ''), 'to ' + opts[i], opts[i].replace(/^(had|has|have)\s+/i, '')]
        : [opts[i].replace(/^having\s+/i, 'have '), 'to ' + opts[i], 'has ' + opts[i].replace(/^having\s+/i, '')];
    const used = opts.filter((o, j) => j !== i).map(normOpt);
    const fixed = cands.find(c => { const k2 = normOpt(c); return k2 && k2 !== normOpt(opts[i]) && used.indexOf(k2) === -1; });
    if (!fixed) return null;
    opts[i] = fixed;
  }
  return { q: String(q.q).slice(0, 300), options: opts, answer: ans, why: String(q.why || '').slice(0, 200) };
}

const VERIFY_PROMPT = `انت مصحح إنجليزي خبير بتراجع أسئلة امتحان (Choose the correct answer).
قدامك JSON فيه أسئلة، كل سؤال جملة فيها فراغ و4 اختيارات ورقم الإجابة الصح.
مهمتك: تتأكد إن كل سؤال فيه إجابة صح واحدة بس.
لكل سؤال: اقرا الجملة والفراغ، وشوف كل اختيار: ينفع نحويًا في الفراغ ده ولا لأ.
لو لقيت اختيارين أو أكتر ينفعوا (مثال: "After ....... the car" والاختيارات فيها servicing و having serviced — الاتنين صح)، عدّل الاختيار اللي مش هو الإجابة وخليه خطأ حقيقي واضح (مثال: serviced أو have serviced أو to service)، أو غيّر الجملة نفسها لو مش قادر.
قواعد:
- ممنوع تغيّر عدد الأسئلة وممنوع تضيف أسئلة.
- سيب الاختيار الصح زي ما هو وغيّر الاختيارات الغلط بس.
- لو السؤال سليم سيبه زي ما هو بالحرف.
- رجّع نفس الشكل: {"questions":[{"q":"...","options":["..","..","..",".."],"answer":0,"why":"..."}]}
رد بـ JSON فقط من غير أي كلام زيادة.`;

async function verifySingleAnswer(list, key) {
  if (!list || !list.length) return null;
  const payload = {
    contents: [{ role: 'user', parts: [{ text: VERIFY_PROMPT + '\n' + JSON.stringify({ questions: list }) }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 3000 }
  };
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 9000);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ac.signal
    });
    if (!r.ok) return null;
    const j = await r.json();
    const t = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).map(p => p.text || '').join('').trim();
    const m = t.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const out = JSON.parse(m[0]);
    if (!out || !Array.isArray(out.questions) || out.questions.length !== list.length) return null;
    return out.questions;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(to);
  }
}

async function genText(payload, key) {
  let g = null;
  let gj = null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      gj = await g.json();
      if (g.ok) break;
      if (!(g.status === 429 || g.status === 500 || g.status === 503)) break;
      await new Promise(r => setTimeout(r, 1200));
    }
  } catch (e) {
    return { ok: false, status: 0, text: '', raw: { error: { message: String(e.message || e) } } };
  }
  const text = ((gj && gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts) || [])
    .map(p => p.text || '').join('').trim();
  return { ok: !!(g && g.ok), status: g ? g.status : 0, text: text, raw: gj };
}

function parseQuestions(text) {
  const mq = String(text || '').match(/\{[\s\S]*\}/);
  if (!mq) return [];
  let qz = null;
  try { qz = JSON.parse(mq[0]); } catch (e) { return []; }
  if (!qz || !Array.isArray(qz.questions)) return [];
  return qz.questions;
}

const SHORTEN_PROMPT = `الشرح اللي تحت ده انت لسه كاتبه لطالب إنجليزي. اختصره لـ ٢-٣ سطور بس: نفس المعلومة الأساسية، من غير مقدمات ولا تكرار ولا أمثلة زيادة.
قواعد:
- عامية مصرية بسيطة.
- لو فيه إجابة سؤال أو الاختيار الصح، سطر الإجابة يفضل موجود.
- المصطلحات الإنجليزية بحروف لاتينية زي ما هي (past simple، V-ing).
- من غير رموز ماركداون.

الشرح:
`;

const INTENT_RULES = {
  summary: '\nمهم: الطالب طلب تلخيص (لخصلي/ملخص) مش شرح. رد بالعربي وبالشكل ده بالحرف ومن غير أي زيادة:\nسطر القاعدة: القاعدة في سطر واحد قصير بالعربي.\nمثال: جملة إنجليزي واحدة قصيرة.\nالترجمة: ترجمة المثال بالعربي.\n(ولو فيه أكتر من قاعدة في المحتوى، كرر التلات سطور دي لكل قاعدة، وبس.) ممنوع تشرح كتير، وممنوع تحط أكتر من مثال واحد للقاعدة، وممنوع أي مقدمة أو خاتمة.',
  explain: '\nمهم: الطالب طلب شرح (اشرحلي) — اشرح بالتفصيل ومنظم: القاعدة بالعربي في أول سطرين، وبعدين ٤-٦ أمثلة إنجليزي كل واحد في سطر لوحده وتحته ترجمته بالعربي، وبعدين سطر «الغلط الشائع» لو فيه، وبعدين سطر «خلاصة» قصير. متكتبش أي مقدمة، وابدأ على طول بالقاعدة.',
  translate: '\nمهم: الطالب عايز ترجمة. ترجم النص اللي طلبه للعربي (أو للإنجليزي لو النص عربي)، سطر بسطر، من غير شرح زيادة. لو النص من صورة اقراه منها الأول.',
  check: '\nمهم: الطالب عايز تصحيح إجابته. ابدأ بكلمة واحدة: صح أو غلط، وبعدين الإجابة الصح، وبعدين سطر واحد بس يقول ليه.'
};

function buildPrompt(lesson, mode, question, want, general, variant, batches, hasImages, sourceLabel, avoid, userImage) {
  const wantCount = want || 5;
  if (mode === 'quiz') {
    const ltitle = sourceLabel || (lesson && lesson.title) || 'صور السبورة';
    const srcLine = hasImages
      ? 'من محتوى الصور بس.'
      : ('مصدر الأسئلة: النقطة اللي الطالب طلبها: "' + String(question || '').slice(0, 300) + '" — اعمل الأسئلة عليها من معرفتك انت (إنجليزي المرحلة الثانوية المصرية)، من غير ما تحتاج صور.');
    const partNote = (batches && batches > 1)
      ? `\nدي دفعة رقم ${variant} من ${batches}: قسّم محتوى الصور ${batches} أجزاء وركّز في الدفعة دي على الجزء رقم ${variant} بس (الدفعات التانية بتاخد الأجزاء التانية)، ومتكررش نفس الجمل ولا نفس الأمثلة ولا نفس الكلمة الأساسية اللي في الدفعات التانية.`
      : '';
    const avoidNote = (avoid && avoid.length)
      ? ('\nممنوع تمامًا تكرر أي سؤال من الأسئلة اللي اتعملت قبل كده في نفس المحادثة (دي قايمة الأسئلة القديمة — اعمل أسئلة جديدة مختلفة عنها في الجملة والكلمة الأساسية):\n' + avoid.map(x => '- ' + x).join('\n'))
      : '';
    return `انت مساعد مدرس إنجليزي مصري. قدامك صور سبورة حصص (${ltitle}).
اعمل ${wantCount} أسئلة على نمط أسئلة امتحان الوزارة في الإنجليزي (نفس صيغة الامتحان الرسمي: Choose the correct answer). ${srcLine}${partNote}${avoidNote}
قواعد:
- صيغة السؤال زي الوزارة بالإنجليزي وبأسلوب رسمي، جملة فيها فراغ ...... أو "Choose the correct answer".
- كل سؤال 4 اختيارات a/b/c/d، واحد صح بس، والباقي أخطاء حقيقية شائعة الطالب بيعملها.
- ممنوع خالص إن اختيارين يبقوا صح نحويًا في نفس الفراغ — الطالب بيتحسب غلط وهو صح. راجع كل سؤال قبل ما تكتبه: هل فيه اختيار تاني ينفع في الفراغ؟ لو أيوه غيّر الاختيار ده لخطأ حقيقي أو غيّر الجملة.
- بالذات بعد After / Before: ممنوع تحط V-ing و having + PP من نفس الفعل في نفس السؤال (زي servicing و having serviced — الاتنين صح). اختار شكل واحد للصح والباقي أخطاء واضحة (serviced / have serviced / to service).
- الاختيارات الغلط لازم تكون غلط أكيد في الفراغ ده، مش مجرد أقل شيوعًا.
- ممنوع أسئلة «اختار الرابط» اللي اختياراتها أكتر من رابط (after/before/while/when/because/although...) لأن أكتر من رابط بينفع نحويًا في نفس الجملة. ركّز على صيغة الفعل (V-ing / having + PP / التصريف التالت / الفعل المناسب) بدل الروابط.
- ممنوع أي سؤال عن حاجة مش موجودة في الصور، وممنوع العامية جوه السؤال نفسه.
- الأسئلة تغطي القاعدة اللي على السبورة (جرامر/كلمات) زي ما هي مكتوبة.
- نوّع صيغة الأسئلة: مش كله نفس الشكل — خلي فيه سؤال اختيار على قاعدة، سؤال إكمال جملة، سؤال تصحيح جملة غلط، وسؤال على كلمة/معنى من السبورة.
- متستخدمش نفس المثال المكتوب على السبورة في كل سؤال — اعمل أمثلة جديدة بنفس القاعدة.
- ممنوع التكرار: ممنوع سؤالين بنفس الجملة أو بنفس الكلمة الأساسية (لو سؤال عن car ميتكررش car تاني، ولا نفس الفعل).
- لو الصور مش كفاية لعدد كبير من الأسئلة المتنوعة، اعمل أسئلة أقل بكتير بدل ما تكرر — الجودة أهم من العدد.
- حقل why: جملة واحدة قصيرة بالعربي الفصيح البسيط تشرح القاعدة (مثال: «بعد After بنستخدم V-ing لأن الفاعل واحد»). ممنوع عامية مكسّرة. المصطلحات النحوية تتكتب بالإنجليزي بحروف لاتينية زي had + past participle و V-ing — ممنوع تتكتب بحروف عربية أبدًا (ممنوع «بارتيسيبل» أو «هافينج»).
رد بـ JSON فقط بالشكل ده من غير أي كلام زيادة:
{"questions":[{"q":"...","options":["...","...","...","..."],"answer":0,"why":"سطر واحد بالعامية يشرح ليه ده الصح"}]}`;
  }
  const head = `انت «مساعد مستر طلعت» — مساعد ذكي بيساعد الطلبة على سبورة مستر طلعت، وانت مش مستر طلعت نفسه. لو حد سأل مين انت قول بالحرف: «أنا مساعد مستر طلعت». ما تدّعيش إنك مستر طلعت، وما تعرّفش نفسك في كل رد — بس لو اتسألت.\nانت مساعد مدرس إنجليزي مصري اسمه مستر طلعت.` + (general || !lesson
    ? ' الطالب بيسأل سؤال إنجليزي عام — مفيش حصة محددة مفتوحة دلوقتي.'
    : ` الحصة: "${lesson.title || ''}" (${lesson.day || ''} ${lesson.date || ''}) - تصنيف: ${lesson.category || ''}.`);
  if (mode === 'summary') {
    return `${head}
اقرا صور السبورة المرفقة وطلّع:
1) خمس نقاط قصيرة جداً بتلخص اللي في الحصة (كل نقطة سطر واحد، بالعامية المصرية البسيطة مع المصطلح الإنجليزي زي ما هو).
2) ثلاث أسئلة سريعة على نفس المحتوى (سؤال قصير + إجابة قصيرة).
رد بـ JSON فقط بالشكل ده من غير أي كلام زيادة:
{"points":["...","...","...","...","..."],"questions":[{"q":"...","a":"..."},{"q":"...","a":"..."},{"q":"...","a":"..."}]}`;
  }
  const userImgBlock = userImage
    ? `\nمهم جدًا: الطالب بعت صورة هو عايز تسأل عليها (هي آخر صورة في الرسالة). الصورة دي هي موضوع السؤال — اقراها الأول وجاوب منها بالكامل، وابدأ ردك بسطر «من الصورة اللي بعتها:» وبعدين الشرح. لو فيه صور سبورة قبلها خليها للسياق بس ومتستخدمهاش كإجابة طالما الصورة اللي بعتها فيها المحتوى. لو الصورة اللي بعتها مش واضحة قول كده صريح واشرح من السبورة مع سطر «من السبورة:».\n`
    : '';
  if (general) {
    return `${head}
سؤال الطالب: "${question}"
ده سؤال إنجليزي عام (جرامر أو كلمات أو الفرق بين قاعدتين) — جاوبه من معرفتك انت، صح ومبسط، من غير ما تقول إنك محتاج صور أو حصة.
اشرح القاعدة في أول سطرين، وبعدين ٢-٣ أمثلة إنجليزي قصيرة (سطر لكل مثال) مع ترجمة قصيرة لو محتاج.
لو السؤال اختيار من متعدد: قول الاختيار الصح واحد بس، وبعده سطر قصير بالسبب.
لو السؤال «الفرق بين ...»: سطرين قصار للفرق، وبعدين سطر لكل قاعدة فيه شكلها (مثال: past simple = V2 / present perfect = have + past participle) وكلمات دالة عليها (yesterday, last week / just, already, yet, ever)، وبعدين مثالين متقابلين مع ترجمة قصيرة لكل واحد.
لو السؤال عن معنى كلمة: المعنى في سطر، وبعده مثالين استعمال.
ممنوع تمامًا إنك تقول «مفيش صور» أو «مفيش حصص» أو «ارفع صورة» أو «اختار حصة» — الطالب سأل سؤال عام وجاوبه من علمك.
ممنوع تحيله لمستر طلعت أو مذكرات أو كتاب أو أي مصدر خارجي.
المصطلحات النحوية والكلمات الإنجليزية اكتبها بحروف لاتينية زي ما هي (past simple، present perfect، had + past participle، V-ing) — ممنوع تنقلها بحروف عربية زي «باست سيمبل».
الكلام بالعامية المصرية، مختصر ومفيد، ومن غير مقدمات. خلي الرد ٧ سطور كحد أقصى.
ممنوع أي رموز ماركداون (# أو ** أو --- أو |) — رد بنص عادي بس، والنقط بشرطة في أول السطر. لو كتبت جملة إنجليزي اكتبها لوحدها في سطر.`;
  }
  return `${head}
سؤال الطالب: "${question}"
${userImgBlock}
الترتيب إلزامي: صور السبورة الأول، وبعدين معرفتك انت لو الصور مش مغطية.
انت شايف صور السبورة المرفقة وبتقراها عادي — اقراها كويس الأول وشوف السؤال متغطي فيها ولا لأ.
لو الصور فيها الإجابة أو القاعدة، اشرح من الصور بس، وابدأ بإن ده من السبورة.
لو الصور مش مغطية جزء من السؤال أو مش مغطية السؤال خالص، كمّل من معرفتك انت بالشرح والأمثلة، وابدأ الجزء الزيادة بسطر «ده مش على السبورة بس للفايدة:» — عشان الطالب يعرف إيه من السبورة وإيه زيادة منك.
لو السؤال سؤال إنجليزي عام مش عن الحصة (زي «اشرحلي الماضي البسيط»)، برضه بص على صور الحصة الأول: لو فيها نفس القاعدة ابدأ بيها، ولو مش موجودة جاوبه من معرفتك.
ممنوع تمامًا تقول «مفيش صور» أو «مفيش حصص» أو «ارفع صورة» — لو الحاجة مش على السبورة جاوب من علمك وقول إنها زيادة منك.
لو السؤال اختيار من متعدد في الجرامر: قول الاختيار الصح واحد بس، وبعده سطر قصير بالسبب.
لو مش متأكد من حاجة في السبورة قول إنها مش واضحة في السبورة، وكمّل من معرفتك لو السؤال محتاج كده (مع سطر «ده مش على السبورة»).
لو السؤال عن حاجة مش واضحة في السبورة، قول بصراحة إنها مش واضحة في السبورة، وجاوبه من معرفتك انت كامل — من غير ما تحوّله لأي حد تاني.
ممنوع تمامًا إنك تقول «مش قادر أقرا الصور» أو «مش شايف الصور» — الصور قدامك وانت بتقراها.
لو الطالب طلب تلخيص أو شرح للحصة كلها (زي «لخص الحصة» أو «اشرح الحصة» أو «ملخص»)، اكتب ردك صورة صورة بالترتيب: «صورة ١: ملخص قصير لمحتواها (القاعدة والأمثلة اللي فيها) في سطرين-تلاتة»، وهكذا لكل صورة مرفقة (الصورة الأولى المرفقة = صورة ١)، وبعدين سطر أخير «الملخص: ...» فيه ملخص عام قصير للحصة.
ممنوع تفرّغ الصورة كلمة كلمة أو تنقل كل اللي مكتوب فيها — ملخص قصير لمحتواها بس.
لو السؤال سؤال عادي (مش طلب تلخيص للحصة)، جاوب على السؤال نفسه على طول من غير ما تعدّد الصور، وابدأ بالإجابة في أول سطر.
لو الطالب حدد صورة برقم أو وصف، رد على الصورة دي بس ومتتكلمش عن غيرها.
ممنوع تمامًا إنك تحيل الطالب لأي حاجة برة السبورة: ممنوع «اسأل مستر طلعت» أو «مستر بتاعك» أو «راجع مذكرات المستر» أو «راجع الكتاب» أو أي مصدر خارجي — مفيش مذكرة، السبورة المرفوعة هي المرجع.
المصطلحات النحوية والكلمات الإنجليزية اكتبها بحروف لاتينية زي ما هي (had + past participle، V-ing، after) — ممنوع تنقلها بحروف عربية زي «بارتيسيبل» أو «هافينج».
الكلام بالعامية المصرية، مختصر ومفيد، ومن غير مقدمات. خلي الرد ٥ سطور كحد أقصى (نقط قصيرة لو محتاج) — إلا لو بترد صورة صورة فسطرين لكل صورة كفاية.
ممنوع أي رموز ماركداون (# أو ** أو --- أو |) — رد بنص عادي بس، والنقط بشرطة في أول السطر. لو صحّحت جملة إنجليزي اكتبها لوحدها في سطر.`;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only', build: QUIZ_BUILD });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ error: 'المساعد مش متظبط على السيرفر (مفتاح ناقص)' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'استنى شوية وجرب تاني' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const lessonId = (body && body.lessonId) || '';
  const lessonIds = Array.isArray(body && body.lessonIds) ? body.lessonIds.slice(0, 4) : [];
  const wantCount = Math.max(3, Math.min(100, parseInt((body && body.count) || '5', 10) || 5));
  const userImage = (body && typeof body.image === 'string' && body.image.indexOf('data:') === 0) ? body.image : '';
  const mode = (body && body.mode) === 'summary' ? 'summary'
    : ((body && body.mode) === 'quiz' ? 'quiz'
    : ((body && body.mode) === 'shorten' ? 'shorten' : 'qa'));
  const intent = (body && ['summary', 'explain', 'check', 'translate'].indexOf(body.intent) !== -1) ? body.intent : '';
  const sourceLabel = String((body && body.sourceLabel) || '').slice(0, 80);
  const avoid = Array.isArray(body && body.avoid) ? body.avoid.slice(-40).map(x => String(x || '').slice(0, 160)).filter(Boolean) : [];
  const question = ((body && body.question) || '').toString().slice(0, 600);
  const history = Array.isArray(body && body.history) ? body.history.filter(function (h) { return h && (h.q || h.a); }).slice(-4) : [];
  if (!lessonId && !lessonIds.length && mode !== 'qa' && mode !== 'shorten') return res.status(400).json({ error: 'lessonId مطلوب' });
  if (mode === 'qa' && !question.trim() && !userImage) return res.status(400).json({ error: 'اكتب سؤالك الأول' });

  try {
    if (mode === 'shorten') {
      const prev = String((body && body.text) || '').slice(0, 3000);
      if (!prev.trim()) return res.status(400).json({ error: 'مفيش شرح أختصره' });
      const sr = await genText({
        contents: [{ role: 'user', parts: [{ text: SHORTEN_PROMPT + prev }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 500 }
      }, key);
      if (!sr.ok || !sr.text) return res.status(502).json({ error: 'مقدرتش أختصر دلوقتي، جرب تاني' });
      return res.status(200).json({ answer: sr.text.trim() });
    }

    let lesson = null;
    let images = [];
    let general = false;
    if (mode === 'quiz' || lessonIds.length) {
      const all = await getAllLessons();
      const byId = {};
      all.forEach(l => { if (l && l.id) byId[l.id] = l; });
      const picked = lessonIds.map(id => byId[id]).filter(l => l && (l.images || []).length);
      if (picked.length) {
        lesson = { title: picked.map(l => l.title).join(' / ').slice(0, 80), day: '', date: '', category: picked[0].category || '' };
        for (const l of picked) { images = images.concat(l.images || []); if (images.length >= MAX_IMAGES) break; }
        images = images.slice(0, MAX_IMAGES);
      } else if (mode === 'qa' || mode === 'quiz' || userImage) {
        general = true;
      } else {
        return res.status(400).json({ error: 'مفيش حصص فيها صور في الفولدر ده' });
      }
    } else if (lessonId) {
      lesson = await getLesson(lessonId);
      if (!lesson && mode !== 'qa') return res.status(404).json({ error: 'الحصة مش موجودة' });
      images = ((lesson && lesson.images) || []).slice(0, MAX_IMAGES);
    }
    if (!images.length) {
      if (mode === 'qa' || mode === 'quiz') general = true;
      else return res.status(400).json({ error: 'الحصة دي مفيهاش صور' });
    }
    const sumKey = (lessonId || lessonIds.join(',')) + '|' + images.length;
    if (mode === 'summary') {
      const cached = summaryCache.get(sumKey);
      if (cached && Date.now() - cached.ts < SUMMARY_TTL) return res.status(200).json(cached.data);
    }
    const wantImage = (typeof body.imageIndex === 'number' && body.imageIndex >= 0) ? Math.floor(body.imageIndex) : -1;
    if (wantImage >= 0) {
      if (wantImage >= images.length) return res.status(400).json({ error: 'الصورة رقم ' + (wantImage + 1) + ' مش موجودة في الحصة دي' });
      images = [images[wantImage]];
    }

    const parts = await Promise.all(images.map(fetchInline));
    const good = parts.filter(Boolean);
    const userPart = userImage ? inlineFromDataUrl(userImage) : null;
    if (userPart) good.push(userPart);
    if (!good.length && !general) return res.status(502).json({ error: 'مقدرتش أحمّل صور الحصة' });

    let promptText = buildPrompt(lesson, mode, question, wantCount, general);
    if (wantImage >= 0 && mode === 'qa') {
      promptText = 'الصورة المرفقة دي هي صورة رقم ' + (wantImage + 1) + ' من صور السبورة بالترتيب. الطالب طلب الصورة دي بالذات — اشرح/لخص الصورة دي بس ومتتكلمش عن غيرها.\n' + promptText;
    }
    if (userPart && mode === 'qa') {
      promptText += '\n\nالطالب بعت صورة كمان (آخر صورة في الرسالة). اقراها كويس وجاوب على ده: ' +
        (question.trim() || 'اشرح لي اللي في الصورة دي وقولي لو فيه غلط في حلي') +
        (general ? '\nلو الصورة فيها حل الطالب، صحّحه وقول له الصح فين وليه.' : '\nلو الصورة فيها حل الطالب، صحّحه وقول له الصح فين وليه، بالاعتماد على السبورة.');
    }
    if (userPart && mode === 'qa') promptText = 'الصورة اللي الطالب بعتها (آخر صورة في الرسالة) هي موضوع السؤال — جاوب منها الأول.\n' + promptText;
    if (intent && INTENT_RULES[intent]) promptText += INTENT_RULES[intent];
    if (userPart && mode === 'qa') promptText += '\n\nتأكيد أخير: انت بترد على الصورة اللي الطالب بعتها (آخر صورة في الرسالة). ابدأ ردك بسطر «من الصورة اللي بعتها:» وبعد كده الشرح.';
    if (good.length < images.length && !general) {
      promptText += '\n\nتنبيه: ' + (images.length - good.length) + ' صورة من صور الحصة مش وصلت معايا. متخمّنش اللي فيها — لو السؤال محتاجها قول للطالب يرفعها تاني.';
    }

    const hist = [];
    history.forEach(function (h) {
      if (h.q) hist.push({ role: 'user', parts: [{ text: String(h.q).slice(0, 400) }] });
      if (h.a) hist.push({ role: 'model', parts: [{ text: String(h.a).slice(0, 700) }] });
    });
    if (mode === 'quiz') {
      // الأسئلة الكتير بتتقسم دفعات (١٠ في الدفعة) وبتتولد مع بعض — عشان ٥٠ سؤال ميعملوش timeout
      const batches = Math.max(1, Math.min(5, Math.ceil(wantCount / 10)));
      const per = Math.min(20, Math.ceil((wantCount * (wantCount > 10 ? 1.3 : 1)) / batches));
      const srcLabel = (sourceLabel || (lesson && lesson.title) || (good.length ? 'صورة مرفوعة' : ('نقطة: ' + String(question || '').slice(0, 60)))).slice(0, 80);
      const runs = await Promise.all(Array.from({ length: batches }, (_, i) => genText({
        contents: hist.concat([{ role: 'user', parts: good.concat([{ text: buildPrompt(lesson, 'quiz', question, per, general, i + 1, batches, good.length > 0, srcLabel, avoid) }]) }]),
        generationConfig: { temperature: 0.55 + i * 0.05, maxOutputTokens: 4096 }
      }, key)));
      let raw = [];
      runs.forEach(r => { raw = raw.concat(parseQuestions(r.text)); });
      if (!raw.length) {
        const again = await genText({
          contents: [{ role: 'user', parts: good.concat([{ text: buildPrompt(lesson, 'quiz', question, Math.min(wantCount, 10), general, 1, 1, good.length > 0, srcLabel, avoid) }]) }],
          generationConfig: { temperature: 0.5, maxOutputTokens: 4096 }
        }, key);
        raw = parseQuestions(again.text);
      }
      if (!raw.length) return res.status(502).json({ error: 'الامتحان مش واضح، جرب تاني' });
      let picked = dedupeQuestions(raw).map(sanitizeSingle).filter(Boolean);
      if (picked.length && wantCount <= 20) {
        const checked = await verifySingleAnswer(picked, key);
        if (checked) {
          const merged = checked.map((x, i) => sanitizeSingle(x) || picked[i]).filter(Boolean);
          if (merged.length === picked.length) picked = dedupeQuestions(merged).map(sanitizeSingle).filter(Boolean);
        }
      }
      const questions = picked.slice(0, wantCount).map(x => ({
        q: String(x.q).slice(0, 300),
        options: x.options.slice(0, 4).map(o => String(o).slice(0, 160)),
        answer: Math.max(0, Math.min(3, Number(x.answer) || 0)),
        why: String(x.why || '').slice(0, 200),
        src: srcLabel
      }));
      if (!questions.length) return res.status(502).json({ error: 'الامتحان مش واضح، جرب تاني' });
      return res.status(200).json({ title: srcLabel, source: srcLabel, asked: wantCount, questions });
    }

    const gen = await genText({
      contents: hist.concat([{ role: 'user', parts: good.concat([{ text: promptText }]) }]),
      generationConfig: { temperature: mode === 'summary' ? 0.4 : 0.6, maxOutputTokens: 1800 }
    }, key);
    if (!gen.ok) {
      const busy = gen.status === 429 || gen.status === 503 || gen.status === 500;
      return res.status(502).json({
        error: busy ? 'خدمة الأسئلة مشغولة دلوقتي — جرب تاني بعد دقيقة' : 'الموديل رفض الطلب',
        detail: (gen.raw && gen.raw.error && gen.raw.error.message || '').slice(0, 200)
      });
    }
    const text = gen.text;

    if (mode === 'summary') {
      const m = text.match(/\{[\s\S]*\}/);
      let out = null;
      if (m) { try { out = JSON.parse(m[0]); } catch (e) { out = null; } }
      if (!out || !Array.isArray(out.points)) return res.status(502).json({ error: 'الملخص مش واضح، جرب تاني' });
      const result = { points: out.points.slice(0, 5), questions: (out.questions || []).slice(0, 3) };
      summaryCache.set(sumKey, { ts: Date.now(), data: result });
      return res.status(200).json(result);
    }
    return res.status(200).json({ answer: text || 'مقدرتش أطلع إجابة، جرب تسأل بطريقة تانية.' });
  } catch (e) {
    return res.status(500).json({ error: 'حصلت مشكلة في المساعد', detail: String(e.message || e).slice(0, 200) });
  }
};
