// ClipFlow — يقطّع الفيديوهات الطويلة لمقاطع قصيرة عمودية (9:16). بدون مكتبات خارجية، يحتاج ffmpeg فقط.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA = path.join(ROOT, 'data');
const DIRS = { uploads: path.join(DATA, 'uploads'), clips: path.join(DATA, 'clips'), thumbs: path.join(DATA, 'thumbs') };
const DB_FILE = path.join(DATA, 'library.json');
const PUBLIC = path.join(ROOT, 'public');

// إعدادات التقطيع (بالثواني)
const STYLES = { short: [8, 25], mid: [Number(process.env.CLIP_MIN || 15), Number(process.env.CLIP_MAX || 60)], long: [45, 120] };
const SCENE_THRESHOLD = Number(process.env.SCENE_THRESHOLD || 0.3);

for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

// ---------- قاعدة بيانات بسيطة (ملف JSON) ----------
let db = { videos: [], clips: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
let saveTimer;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 1)), 150);
};
// أي معالجة كانت شغّالة وقت إيقاف السيرفر تنعلّم فاشلة
for (const v of db.videos) if (v.status === 'processing') { v.status = 'error'; v.error = 'انقطعت المعالجة، ارفع الفيديو من جديد'; }

const uid = () => crypto.randomBytes(6).toString('hex');

// ---------- ffmpeg ----------
const run = (cmd, args, { onStderr } = {}) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => { err += d; onStderr?.(d.toString()); if (err.length > 2e6) err = err.slice(-1e6); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} خرج بالكود ${code}: ${err.slice(-400)}`))));
  });

const probe = async (file) => {
  const { out } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = j.streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('الملف ما فيه فيديو');
  return { duration: Number(j.format.duration), width: v.width, height: v.height };
};

// كشف تغيّر المشاهد (اللقطات) لنقطّع عند أماكن طبيعية بدل قص عشوائي
const detectScenes = async (file, onProgress) => {
  const cuts = [];
  await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-an', '-vf',
    `fps=4,scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`, '-f', 'null', '-'], {
    onStderr: (s) => {
      for (const m of s.matchAll(/pts_time:([\d.]+)/g)) { cuts.push(Number(m[1])); onProgress?.(Number(m[1])); }
    },
  });
  return cuts;
};

// سكتات الكلام: القص عندها ما بيقطع الجملة بالنص (نقطة القص = منتصف السكتة)
const detectSilences = async (file) => {
  const pts = [];
  let start = null;
  await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'silencedetect=noise=-35dB:d=0.4', '-f', 'null', '-'], {
    onStderr: (s) => {
      for (const m of s.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
        if (m[1] === 'start') start = Number(m[2]);
        else if (start !== null) { pts.push((start + Number(m[2])) / 2); start = null; }
      }
    },
  });
  return pts;
};

// تقسيم الفيديو لمقاطع بأطوال متنوعة. السكتات أفضل من تغيّر المشهد، وتغيّر المشهد أفضل من قص عشوائي
const planSegments = (duration, cuts, [minLen, maxLen]) => {
  const segs = [];
  let pos = 0;
  while (duration - pos > 0.5) {
    if (duration - pos <= maxLen) { segs.push([pos, duration]); break; }
    const target = minLen + Math.random() * (Math.min(maxLen, minLen * 3.3) - minLen);
    const pool = cuts.filter((c) => c.t >= pos + minLen && c.t <= pos + maxLen);
    let end = pos + target;
    if (pool.length) {
      const cost = (c) => Math.abs(c.t - (pos + target)) - (c.w === 2 ? 6 : 0);
      end = pool.reduce((x, y) => (cost(y) < cost(x) ? y : x)).t;
    }
    if (duration - end < minLen * 0.7) end = duration; // لا تخلّي ذيل قصير
    segs.push([pos, end]);
    pos = end;
  }
  return segs.filter(([s, e]) => e - s >= 3);
};

// درجة "حيوية" المقطع: صوت أعلى وقصّات أكثر = أحلى
const loudness = async (file) => {
  const { err } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
  const m = /mean_volume: (-?[\d.]+) dB/.exec(err);
  return m ? Number(m[1]) : -91;
};

// مقطع عمودي 720x1280: الفيديو بالنص وخلفية مموّهة من نفس الفيديو
const renderClip = (src, start, len, out) => {
  const f = Math.min(0.15, len / 4), fo = (len - f).toFixed(2);
  return run('ffmpeg', ['-hide_banner', '-y', '-ss', start.toFixed(2), '-i', src, '-t', len.toFixed(2),
    '-filter_complex',
    '[0:v]split=2[a][b];' +
    '[a]scale=180:320:force_original_aspect_ratio=increase,crop=180:320,gblur=sigma=5,scale=720:1280,eq=brightness=-0.08[bg];' +
    '[b]scale=720:1280:force_original_aspect_ratio=decrease[fg];' +
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,fade=t=in:d=${f},fade=t=out:st=${fo}:d=${f}[v]`,
    '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
    '-af', `loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:d=0.1,afade=t=out:st=${fo}:d=${f}`,
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-movflags', '+faststart', out]);
};

const makeThumb = (clip, out, at) =>
  run('ffmpeg', ['-hide_banner', '-y', '-ss', at.toFixed(2), '-i', clip, '-frames:v', '1', '-vf', 'scale=360:-2', out]);

// ---------- طابور المعالجة (فيديو واحد بالمرة) ----------
const queue = [];
let working = false;
const enqueue = (id) => { queue.push(id); pump(); };
const pump = async () => {
  if (working) return;
  working = true;
  while (queue.length) {
    const id = queue.shift();
    const video = db.videos.find((v) => v.id === id);
    if (video) await processVideo(video).catch((e) => { video.status = 'error'; video.error = e.message; save(); console.error(e); });
  }
  working = false;
};

const processVideo = async (video) => {
  const src = path.join(DIRS.uploads, video.file);
  video.status = 'processing'; video.stage = 'تحليل الفيديو'; video.progress = 2; save();
  const info = await probe(src);
  Object.assign(video, info);

  video.stage = 'البحث عن أفضل نقاط القص'; video.progress = 5; save();
  const scenes = await detectScenes(src, (t) => { video.progress = 5 + Math.min(20, (t / info.duration) * 20); });
  video.stage = 'تحليل الصوت والسكتات'; video.progress = 26; save();
  const silences = await detectSilences(src).catch(() => []);
  const cuts = [...scenes.map((t) => ({ t, w: 1 })), ...silences.map((t) => ({ t, w: 2 }))].sort((a, b) => a.t - b.t);
  const segs = planSegments(info.duration, cuts, STYLES[video.style] || STYLES.mid);
  if (!segs.length) throw new Error('الفيديو قصير جدًا');

  for (let i = 0; i < segs.length; i++) {
    const [s, e] = segs[i];
    const id = uid();
    video.stage = `تجهيز المقطع ${i + 1} من ${segs.length}`;
    video.progress = 30 + (i / segs.length) * 68; save();
    const clipFile = `${id}.mp4`, thumbFile = `${id}.jpg`;
    await renderClip(src, s, e - s, path.join(DIRS.clips, clipFile));
    if (!fs.existsSync(path.join(DIRS.clips, clipFile)) || fs.statSync(path.join(DIRS.clips, clipFile)).size < 1000) throw new Error('ffmpeg ما أنتج مقطع ' + (i + 1));
    await makeThumb(path.join(DIRS.clips, clipFile), path.join(DIRS.thumbs, thumbFile), Math.min(1, (e - s) / 2)).catch(() => {});
    const vol = await loudness(path.join(DIRS.clips, clipFile)).catch(() => -91);
    const sceneRate = scenes.filter((t) => t >= s && t < e).length / ((e - s) / 10);
    db.clips.push({
      id, videoId: video.id, source: video.name, index: i + 1, total: segs.length,
      title: `${video.name} — الجزء ${i + 1}`, file: clipFile, thumb: thumbFile,
      start: s, duration: e - s, likes: 0, views: 0, raw: Math.max(0, (vol + 60) / 60) * 60 + Math.min(sceneRate, 4) * 10, createdAt: Date.now(),
    });
    save();
  }
  // نحوّل الدرجات الخام لسلّم 0–100 داخل الفيديو الواحد، والأعلى 25% يأخذ وسام 🔥
  const mine = db.clips.filter((c) => c.videoId === video.id);
  const raws = mine.map((c) => c.raw), lo = Math.min(...raws), hi = Math.max(...raws);
  for (const c of mine) c.score = hi > lo ? Math.round(((c.raw - lo) / (hi - lo)) * 100) : 50;
  const hotCut = [...mine].sort((a, b) => b.score - a.score)[Math.max(0, Math.ceil(mine.length * 0.25) - 1)]?.score ?? 101;
  for (const c of mine) c.hot = mine.length > 1 && c.score >= hotCut && c.score > 0;
  video.status = 'done'; video.stage = 'جاهز'; video.progress = 100; video.clipCount = segs.length;
  if (process.env.KEEP_ORIGINAL !== '1') { fs.rm(src, () => {}); }
  save();
};

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };

const sendFile = (req, res, file, { download } = {}) => {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': file.startsWith(DATA) ? 'public, max-age=3600' : 'no-cache' };
    if (download) headers['content-disposition'] = `attachment; filename="${download}"`;
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      let start = range[1] ? Number(range[1]) : 0;
      let end = range[2] ? Number(range[2]) : st.size - 1;
      if (!range[1] && range[2]) { start = st.size - Number(range[2]); end = st.size - 1; }
      if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
};

const safeJoin = (base, rel) => {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) || p === base ? p : null;
};

const publicVideo = (v) => ({ id: v.id, name: v.name, status: v.status, stage: v.stage, progress: Math.round(v.progress || 0), error: v.error, clipCount: v.clipCount, duration: v.duration });
const publicClip = (c) => ({ id: c.id, videoId: c.videoId, source: c.source, index: c.index, total: c.total, title: c.title,
  url: `/media/clips/${c.file}`, thumb: `/media/thumbs/${c.thumb}`, duration: c.duration, likes: c.likes, views: c.views || 0, score: c.score ?? 0, hot: !!c.hot });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  try {
    // رفع فيديو: الجسم هو الملف نفسه (بدون multipart)
    if (req.method === 'POST' && p === '/api/upload') {
      const name = decodeURIComponent(req.headers['x-filename'] || 'video').slice(0, 120);
      const ext = (path.extname(name) || '.mp4').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp4';
      const id = uid();
      const file = `${id}${ext}`;
      const ws = fs.createWriteStream(path.join(DIRS.uploads, file));
      req.pipe(ws);
      req.on('aborted', () => { ws.destroy(); fs.rm(path.join(DIRS.uploads, file), () => {}); });
      ws.on('finish', () => {
        const video = { id, name: name.replace(/\.[^.]+$/, ''), file, style: STYLES[req.headers['x-style']] ? req.headers['x-style'] : 'mid', status: 'queued', stage: 'بالانتظار', progress: 0, createdAt: Date.now() };
        db.videos.push(video); save(); enqueue(id);
        json(res, 201, publicVideo(video));
      });
      ws.on('error', (e) => json(res, 500, { error: e.message }));
      return;
    }
    if (req.method === 'GET' && p === '/api/videos') return json(res, 200, db.videos.slice().reverse().map(publicVideo));
    if (req.method === 'GET' && p === '/api/clips') {
      // خلط المقاطع من مصادر مختلفة عشان الفيد يطلع منوّع، مع بقاء الترتيب ثابت لنفس الجلسة
      const seed = Number(url.searchParams.get('seed') || 1);
      let list = db.clips.slice();
      const only = url.searchParams.get('video');
      if (only) list = list.filter((c) => c.videoId === only).sort((a, b) => a.index - b.index);
      else if (url.searchParams.get('sort') === 'top') list.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.likes - a.likes);
      else {
        let s = seed;
        const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
        list = list.map((c) => [rnd(), c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      }
      return json(res, 200, list.map(publicClip));
    }
    let m;
    if (req.method === 'POST' && (m = /^\/api\/clips\/(\w+)\/like$/.exec(p))) {
      const c = db.clips.find((x) => x.id === m[1]);
      if (!c) return json(res, 404, { error: 'not found' });
      c.likes = Math.max(0, c.likes + (url.searchParams.get('undo') ? -1 : 1)); save();
      return json(res, 200, { likes: c.likes });
    }
    if (req.method === 'POST' && (m = /^\/api\/clips\/(\w+)\/view$/.exec(p))) {
      const c = db.clips.find((x) => x.id === m[1]);
      if (c) { c.views = (c.views || 0) + 1; save(); }
      return json(res, 200, { views: c?.views || 0 });
    }
    if (req.method === 'DELETE' && (m = /^\/api\/videos\/(\w+)$/.exec(p))) {
      const v = db.videos.find((x) => x.id === m[1]);
      if (!v) return json(res, 404, { error: 'not found' });
      if (v.status === 'processing') return json(res, 409, { error: 'الفيديو قيد المعالجة' });
      for (const c of db.clips.filter((c) => c.videoId === v.id)) {
        fs.rm(path.join(DIRS.clips, c.file), () => {}); fs.rm(path.join(DIRS.thumbs, c.thumb), () => {});
      }
      db.clips = db.clips.filter((c) => c.videoId !== v.id);
      db.videos = db.videos.filter((x) => x.id !== v.id);
      fs.rm(path.join(DIRS.uploads, v.file), () => {}); save();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && (m = /^\/media\/(clips|thumbs)\/([\w.]+)$/.exec(p))) {
      const f = safeJoin(DIRS[m[1]], m[2]);
      const dl = url.searchParams.get('download') ? m[2] : undefined;
      return f ? sendFile(req, res, f, { download: dl }) : (res.writeHead(400), res.end());
    }
    if (req.method === 'GET') {
      const f = safeJoin(PUBLIC, p === '/' ? 'index.html' : p);
      return f ? sendFile(req, res, f) : (res.writeHead(400), res.end());
    }
    res.writeHead(405); res.end();
  } catch (e) { console.error(e); if (!res.headersSent) json(res, 500, { error: e.message }); }
});

// أعد تشغيل أي فيديو كان بالانتظار
for (const v of db.videos) if (v.status === 'queued') queue.push(v.id);
pump();
server.requestTimeout = 0; // الملفات الكبيرة تاخد وقت
server.listen(PORT, () => console.log(`ClipFlow شغّال على http://localhost:${PORT}`));
