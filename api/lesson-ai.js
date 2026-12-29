/**
 * /api/lesson-ai  —  يسأل صور الحصة ويلخّصها (Gemini vision)
 * POST { lessonId, question }        -> { answer }
 * POST { lessonId, mode: 'summary' } -> { points: [..5], questions: [..3] }
 * المفتاح: process.env.GEMINI_API_KEY (بيتحط في فيرسل، مش في الصفحة)
 */
const DB_URL = 'https://mr-talaat-default-rtdb.firebaseio.com';
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const MAX_IMAGES = 6;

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

function thumb(url) {
  if (!url || url.indexOf('res.cloudinary.com') === -1) return url;
  return url.replace('/upload/', '/upload/w_1100,q_65,f_jpg/');
}

async function fetchInline(url) {
  const r = await fetch(thumb(url));
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 3.5 * 1024 * 1024) return null;
  const mime = r.headers.get('content-type') || 'image/jpeg';
  return { inline_data: { mime_type: mime.split(';')[0], data: buf.toString('base64') } };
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

function buildPrompt(lesson, mode, question, want) {
  const wantCount = want || 5;
  if (mode === 'quiz') {
    return `انت مساعد مدرس إنجليزي مصري. قدامك صور سبورة حصص (${lesson.title}).
اعمل ${wantCount} أسئلة على نمط أسئلة امتحان الوزارة في الإنجليزي (نفس صيغة الامتحان الرسمي: Choose the correct answer) من محتوى الصور بس.
قواعد:
- صيغة السؤال زي الوزارة بالإنجليزي وبأسلوب رسمي، جملة فيها فراغ ...... أو "Choose the correct answer".
- كل سؤال 4 اختيارات a/b/c/d، واحد صح بس، والباقي أخطاء حقيقية شائعة الطالب بيعملها.
- ممنوع أي سؤال عن حاجة مش موجودة في الصور، وممنوع العامية جوه السؤال نفسه.
- الأسئلة تغطي القاعدة اللي على السبورة (جرامر/كلمات) زي ما هي مكتوبة.
- نوّع صيغة الأسئلة: مش كله نفس الشكل — خلي فيه سؤال اختيار على قاعدة، سؤال إكمال جملة، سؤال تصحيح جملة غلط، وسؤال على كلمة/معنى من السبورة.
- متستخدمش نفس المثال المكتوب على السبورة في كل سؤال — اعمل أمثلة جديدة بنفس القاعدة.
- ممنوع التكرار: ممنوع سؤالين بنفس الجملة أو بنفس الكلمة الأساسية (لو سؤال عن car ميتكررش car تاني، ولا نفس الفعل).
- لو الصور مش كفاية لعدد كبير من الأسئلة المتنوعة، اعمل أسئلة أقل بكتير بدل ما تكرر — الجودة أهم من العدد.
- حقل why: جملة واحدة قصيرة بالعربي الفصيح البسيط تشرح القاعدة (مثال: «بعد After بنستخدم V-ing لأن الفاعل واحد»). ممنوع عامية مكسّرة، وممنوع خلط كلام إنجليزي جوه الجملة العربية غير المصطلح نفسه.
رد بـ JSON فقط بالشكل ده من غير أي كلام زيادة:
{"questions":[{"q":"...","options":["...","...","...","..."],"answer":0,"why":"سطر واحد بالعامية يشرح ليه ده الصح"}]}`;
  }
  const head = `انت «مساعد مستر طلعت» — مساعد ذكي بيساعد الطلبة على سبورة مستر طلعت، وانت مش مستر طلعت نفسه. لو حد سأل مين انت قول بالحرف: «أنا مساعد مستر طلعت». ما تدّعيش إنك مستر طلعت، وما تعرّفش نفسك في كل رد — بس لو اتسألت.\nانت مساعد مدرس إنجليزي مصري اسمه مستر طلعت. الحصة: "${lesson.title || ''}" (${lesson.day || ''} ${lesson.date || ''}) - تصنيف: ${lesson.category || ''}.`;
  if (mode === 'summary') {
    return `${head}
اقرا صور السبورة المرفقة وطلّع:
1) خمس نقاط قصيرة جداً بتلخص اللي في الحصة (كل نقطة سطر واحد، بالعامية المصرية البسيطة مع المصطلح الإنجليزي زي ما هو).
2) ثلاث أسئلة سريعة على نفس المحتوى (سؤال قصير + إجابة قصيرة).
رد بـ JSON فقط بالشكل ده من غير أي كلام زيادة:
{"points":["...","...","...","...","..."],"questions":[{"q":"...","a":"..."},{"q":"...","a":"..."},{"q":"...","a":"..."}]}`;
  }
  return `${head}
جاوب سؤال الطالب ده بالاعتماد على صور السبورة المرفقة بس: "${question}"
انت شايف صور السبورة المرفقة وبتقراها عادي — اقراها كويس وفسّر اللي فيها بالتفصيل.
مصدر إجابتك الوحيد هو صور السبورة دي.
لو السؤال عن حاجة مش واضحة في السبورة، قول بصراحة إنها مش واضحة في سبورة الحصة دي واقترح عليه يفتح حصة تانية فيها الشرح.
ممنوع تمامًا إنك تقول «مش قادر أقرا الصور» أو «مش شايف الصور» — الصور قدامك وانت بتقراها.
ممنوع تمامًا إنك تحيل الطالب لأي حاجة برة السبورة: ممنوع «اسأل مستر طلعت» أو «مستر بتاعك» أو «راجع مذكرات المستر» أو «راجع الكتاب» أو أي مصدر خارجي — مفيش مذكرة، السبورة المرفوعة هي المرجع.
الكلام بالعامية المصرية، مختصر ومفيد، ومن غير مقدمات. خلي الرد ٥ سطور كحد أقصى (نقط قصيرة لو محتاج).
ممنوع أي رموز ماركداون (# أو ** أو --- أو |) — رد بنص عادي بس، والنقط بشرطة في أول السطر. لو صحّحت جملة إنجليزي اكتبها لوحدها في سطر.`;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ error: 'المساعد مش متظبط على السيرفر (مفتاح ناقص)' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'استنى شوية وجرب تاني' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const lessonId = (body && body.lessonId) || '';
  const lessonIds = Array.isArray(body && body.lessonIds) ? body.lessonIds.slice(0, 4) : [];
  const wantCount = Math.max(3, Math.min(20, parseInt((body && body.count) || '5', 10) || 5));
  const userImage = (body && typeof body.image === 'string' && body.image.indexOf('data:') === 0) ? body.image : '';
  const mode = (body && body.mode) === 'summary' ? 'summary' : ((body && body.mode) === 'quiz' ? 'quiz' : 'qa');
  const question = ((body && body.question) || '').toString().slice(0, 600);
  if (!lessonId && !lessonIds.length) return res.status(400).json({ error: 'lessonId مطلوب' });
  if (mode === 'qa' && !question.trim() && !userImage) return res.status(400).json({ error: 'اكتب سؤالك الأول' });

  try {
    if (mode === 'summary' && summaryCache.has(lessonId)) return res.status(200).json(summaryCache.get(lessonId));

    let lesson = null;
    let images = [];
    if (mode === 'quiz') {
      const all = await getAllLessons();
      const picked = all.filter(l => lessonIds.indexOf(l.id) !== -1 && (l.images || []).length);
      if (!picked.length) return res.status(400).json({ error: 'مفيش حصص فيها صور في الفولدر ده' });
      lesson = { title: picked.map(l => l.title).join(' / ').slice(0, 80), day: '', date: '', category: picked[0].category || '' };
      for (const l of picked) { images = images.concat(l.images || []); if (images.length >= MAX_IMAGES) break; }
      images = images.slice(0, MAX_IMAGES);
    } else if (lessonIds.length) {
      const all = await getAllLessons();
      const picked = all.filter(l => lessonIds.indexOf(l.id) !== -1 && (l.images || []).length);
      if (!picked.length) return res.status(400).json({ error: 'مفيش حصص فيها صور في الفولدر ده' });
      lesson = { title: picked.map(l => l.title).join(' / ').slice(0, 80), day: '', date: '', category: picked[0].category || '' };
      for (const l of picked) { images = images.concat(l.images || []); if (images.length >= MAX_IMAGES) break; }
      images = images.slice(0, MAX_IMAGES);
    } else {
      lesson = await getLesson(lessonId);
      if (!lesson) return res.status(404).json({ error: 'الحصة مش موجودة' });
      images = (lesson.images || []).slice(0, MAX_IMAGES);
    }
    if (!images.length) return res.status(400).json({ error: 'الحصة دي مفيهاش صور' });

    const parts = await Promise.all(images.map(fetchInline));
    const good = parts.filter(Boolean);
    const userPart = userImage ? inlineFromDataUrl(userImage) : null;
    if (userPart) good.push(userPart);
    if (!good.length) return res.status(502).json({ error: 'مقدرتش أحمّل صور الحصة' });

    let promptText = buildPrompt(lesson, mode, question, wantCount);
    if (userPart && mode === 'qa') {
      promptText = 'الطالب بعت صورة (آخر صورة في الرسالة). اقراها كويس ورد على سؤاله عنها: ' + (question.trim() || 'اشرح لي اللي في الصورة دي وقولي لو فيه غلط في حلي');
    }

    const payload = {
      contents: [{ role: 'user', parts: good.concat([{ text: promptText }]) }],
      generationConfig: { temperature: mode === 'summary' ? 0.4 : 0.6, maxOutputTokens: mode === 'quiz' ? 4096 : 1200 }
    };
    const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const gj = await g.json();
    if (!g.ok) return res.status(502).json({ error: 'الموديل رفض الطلب', detail: (gj && gj.error && gj.error.message || '').slice(0, 200) });
    const text = ((gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts) || [])
      .map(p => p.text || '').join('').trim();

    if (mode === 'quiz') {
      const mq = text.match(/\{[\s\S]*\}/);
      let qz = null;
      if (mq) { try { qz = JSON.parse(mq[0]); } catch (e) { qz = null; } }
      if (!qz || !Array.isArray(qz.questions) || !qz.questions.length) return res.status(502).json({ error: 'الامتحان مش واضح، جرب تاني' });
      const questions = dedupeQuestions(qz.questions).slice(0, wantCount).filter(x => x && x.q && Array.isArray(x.options) && x.options.length >= 2).map(x => ({
        q: String(x.q).slice(0, 300),
        options: x.options.slice(0, 4).map(o => String(o).slice(0, 160)),
        answer: Math.max(0, Math.min(3, Number(x.answer) || 0)),
        why: String(x.why || '').slice(0, 200)
      }));
      if (!questions.length) return res.status(502).json({ error: 'الامتحان مش واضح، جرب تاني' });
      return res.status(200).json({ title: lesson.title, questions });
    }

    if (mode === 'summary') {
      const m = text.match(/\{[\s\S]*\}/);
      let out = null;
      if (m) { try { out = JSON.parse(m[0]); } catch (e) { out = null; } }
      if (!out || !Array.isArray(out.points)) return res.status(502).json({ error: 'الملخص مش واضح، جرب تاني' });
      const result = { points: out.points.slice(0, 5), questions: (out.questions || []).slice(0, 3) };
      summaryCache.set(lessonId, result);
      return res.status(200).json(result);
    }
    return res.status(200).json({ answer: text || 'مقدرتش أطلع إجابة، جرب تسأل بطريقة تانية.' });
  } catch (e) {
    return res.status(500).json({ error: 'حصلت مشكلة في المساعد', detail: String(e.message || e).slice(0, 200) });
  }
};
