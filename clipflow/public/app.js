const $ = (s, r = document) => r.querySelector(s);
const feed = $('#feed'), chipsEl = $('#chips'), emptyEl = $('#empty'), jobsEl = $('#jobs'), drawer = $('#drawer');
const seed = Math.floor(Math.random() * 1e6);
const likedKey = 'clipflow:liked';
const liked = new Set(JSON.parse(localStorage.getItem(likedKey) || '[]'));
const store = (k, d) => { try { return JSON.parse(localStorage.getItem('clipflow:' + k)) ?? d; } catch { return d; } };
const put = (k, v) => localStorage.setItem('clipflow:' + k, JSON.stringify(v));
const saved = new Set(store('saved', []));
const SPEEDS = [1, 1.25, 1.5, 2];
let tab = 'mix', speed = store('speed', 1), autoNext = store('autonext', false), uploadStyle = 'mid';
const viewed = new Set();
let clips = [], filter = '', soundOn = false, current = null, observer;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1).replace('.0', '') + 'K' : n);
const dur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const toast = (msg) => { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200); };
const arNum = (n) => n.toLocaleString('ar-EG');

// ---------- الفيد ----------
async function loadFeed(keepScroll) {
  const q = new URLSearchParams({ seed });
  if (filter) q.set('video', filter);
  if (tab === 'top') q.set('sort', 'top');
  clips = await (await fetch('/api/clips?' + q)).json();
  if (tab === 'saved') clips = clips.filter((c) => saved.has(c.id));
  renderChips();
  const none = clips.length === 0;
  emptyEl.hidden = !none;
  if (none) {
    const isSaved = tab === 'saved';
    $('#emptyTitle').textContent = isSaved ? 'ما حفظت شي لسا' : 'ما في فيديوهات لسا';
    $('#emptyText').textContent = isSaved ? 'اضغط ⭐ على أي مقطع عجبك وراح تلاقيه هون.' : 'ارفع فيديو طويل وراح يتقطّع تلقائيًا لمقاطع قصيرة جاهزة للتصفّح.';
  }
  if (!keepScroll) feed.scrollTop = 0;
  feed.replaceChildren(...clips.map(buildItem));
  observer?.disconnect();
  observer = new IntersectionObserver(onVisible, { root: feed, threshold: 0.65 });
  feed.querySelectorAll('.item').forEach((el) => observer.observe(el));
  const target = /#c=(\w+)/.exec(location.hash)?.[1];
  const ti = target ? clips.findIndex((c) => c.id === target) : -1;
  if (ti >= 0 && !keepScroll) feed.children[ti].scrollIntoView();
}

function buildItem(c, i) {
  const el = document.createElement('article');
  el.className = 'item';
  el.dataset.i = i;
  el.style.backgroundImage = `url(${c.thumb})`;
  el.innerHTML = `
    <video playsinline loop preload="none" muted poster="${c.thumb}" data-src="${c.url}"></video>
    <div class="shade"></div><div class="spinner"></div>
    <div class="center-icon">▶</div>
    <div class="rail">
      <button class="act like ${liked.has(c.id) ? 'liked' : ''}" aria-label="إعجاب"><i>♥</i><b>${fmt(c.likes)}</b></button>
      <button class="act snd" aria-label="الصوت"><i>🔇</i><b>الصوت</b></button>
      <button class="act sv ${saved.has(c.id) ? 'saved' : ''}" aria-label="حفظ"><i>⭐</i><b>حفظ</b></button>
      <button class="act sh" aria-label="مشاركة"><i>🔗</i><b>مشاركة</b></button>
      <button class="act sp" aria-label="السرعة"><i><span class="speed">${speed}x</span></i><b>السرعة</b></button>
    </div>
    <div class="info">
      <span class="src">📼 ${esc(c.source)}</span>
      <div class="title">${esc(c.title)}</div>
      <div class="tags">${c.hot ? '<span class="badge">🔥 الأفضل</span>' : ''}<span>⏱ ${dur(c.duration)}</span><span>جزء ${arNum(c.index)}/${arNum(c.total)}</span><span class="vw">👁 ${fmt(c.views)}</span><a href="${c.url}?download=1" download>⬇ تحميل</a></div>
    </div>
    <div class="bar" aria-label="شريط التقدّم"><div><span></span></div></div>`;
  const v = $('video', el);
  v.addEventListener('timeupdate', () => {
    $('.bar span', el).style.width = (v.currentTime / v.duration) * 100 + '%';
    if (v.currentTime > 3 && !viewed.has(c.id)) {
      viewed.add(c.id); c.views++; $('.vw', el).textContent = '👁 ' + fmt(c.views);
      fetch(`/api/clips/${c.id}/view`, { method: 'POST' }).catch(() => {});
    }
  });
  v.addEventListener('ended', () => { if (autoNext) go(1); });
  v.addEventListener('waiting', () => el.classList.add('loading'));
  v.addEventListener('playing', () => el.classList.remove('loading'));
  v.addEventListener('canplay', () => el.classList.remove('loading'));

  // نقرة = إيقاف/تشغيل، نقرتين = إعجاب
  let tapTimer;
  el.addEventListener('click', (e) => {
    if (e.target.closest('.rail,.bar')) return;
    if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; return like(c, el, e); }
    tapTimer = setTimeout(() => { tapTimer = null; togglePlay(v, el); }, 230);
  });
  $('.like', el).onclick = (e) => { e.stopPropagation(); like(c, el, null, true); };
  $('.snd', el).onclick = (e) => { e.stopPropagation(); setSound(!soundOn); };
  $('.sv', el).onclick = (e) => { e.stopPropagation(); toggleSave(c, el); };
  $('.sh', el).onclick = (e) => { e.stopPropagation(); share(c); };
  $('.sp', el).onclick = (e) => { e.stopPropagation(); setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]); };
  $('.bar', el).onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = document.dir === 'rtl' || getComputedStyle(document.body).direction === 'rtl' ? r.right - e.clientX : e.clientX - r.left;
    if (v.duration) v.currentTime = (x / r.width) * v.duration;
  };
  return el;
}

function toggleSave(c, el) {
  const was = saved.has(c.id);
  was ? saved.delete(c.id) : saved.add(c.id);
  put('saved', [...saved]);
  $('.sv', el).classList.toggle('saved', !was);
  toast(was ? 'انشال من المحفوظات' : 'انحفظ ⭐');
  if (was && tab === 'saved') loadFeed(true);
}
async function share(c) {
  const link = `${location.origin}/#c=${c.id}`;
  try { if (navigator.share) return await navigator.share({ title: c.title, url: link }); } catch { return; }
  try { await navigator.clipboard.writeText(link); toast('اننسخ الرابط 🔗'); } catch { prompt('انسخ الرابط:', link); }
}
function setSpeed(x) {
  speed = x; put('speed', x);
  feed.querySelectorAll('video').forEach((v) => (v.playbackRate = x));
  feed.querySelectorAll('.speed').forEach((e) => (e.textContent = x + 'x'));
}
function togglePlay(v, el) {
  if (v.paused) { v.play().catch(() => {}); el.classList.remove('paused'); }
  else { v.pause(); el.classList.add('paused'); }
}

async function like(c, el, evt, toggleOff) {
  const btn = $('.like', el);
  const already = liked.has(c.id);
  if (already && !toggleOff) { if (evt) burst(el, evt); return; }
  if (!already && evt) burst(el, evt);
  already ? liked.delete(c.id) : liked.add(c.id);
  localStorage.setItem(likedKey, JSON.stringify([...liked]));
  btn.classList.toggle('liked', !already);
  c.likes += already ? -1 : 1;
  $('b', btn).textContent = fmt(Math.max(0, c.likes));
  fetch(`/api/clips/${c.id}/like${already ? '?undo=1' : ''}`, { method: 'POST' }).catch(() => {});
}
function burst(el, e) {
  const r = el.getBoundingClientRect(), h = document.createElement('div');
  h.className = 'heart'; h.textContent = '❤️';
  h.style.left = e.clientX - r.left + 'px'; h.style.top = e.clientY - r.top + 'px';
  el.append(h); setTimeout(() => h.remove(), 800);
}

function setSound(on) {
  soundOn = on;
  feed.querySelectorAll('video').forEach((v) => (v.muted = !on));
  feed.querySelectorAll('.snd i').forEach((i) => (i.textContent = on ? '🔊' : '🔇'));
}

// تشغيل المقطع الظاهر فقط، وتحميل الجيران مسبقًا
function onVisible(entries) {
  for (const en of entries) {
    const el = en.target, v = $('video', el);
    if (en.isIntersecting) {
      current = el;
      for (const k of [-1, 0, 1]) {
        const n = feed.children[Number(el.dataset.i) + k], nv = n && $('video', n);
        if (nv && !nv.src) { nv.src = nv.dataset.src; nv.preload = k === 0 ? 'auto' : 'metadata'; }
      }
      v.muted = !soundOn; v.playbackRate = speed; v.loop = !autoNext; el.classList.remove('paused');
      v.play().catch(() => {});
    } else {
      v.pause(); if (v.currentTime > 0.1) v.currentTime = 0; el.classList.remove('paused', 'loading');
      const far = Math.abs(Number(el.dataset.i) - Number(current?.dataset.i ?? 0)) > 2;
      if (far && v.src) { v.removeAttribute('src'); v.load(); }
    }
  }
}

const go = (d) => {
  if (!feed.children[Number(current?.dataset.i ?? 0) + d]) return; const i = Number(current?.dataset.i ?? 0) + d; feed.children[i]?.scrollIntoView({ behavior: 'smooth' }); };
$('#next').onclick = () => go(1); $('#prev').onclick = () => go(-1);
addEventListener('keydown', (e) => {
  if (drawer.classList.contains('open')) { if (e.key === 'Escape') setDrawer(false); return; }
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); go(1); }
  else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); go(-1); }
  else if (e.key === ' ') { e.preventDefault(); current && togglePlay($('video', current), current); }
  else if (e.key === 'm') setSound(!soundOn);
  else if (e.key === 's' && current) toggleSave(clips[current.dataset.i], current);
  else if (e.key === 'l' && current) like(clips[current.dataset.i], current, null, true);
});
// أول لمسة من المستخدم تفتح الصوت تلقائيًا (المتصفح يمنع الصوت قبلها)
addEventListener('pointerdown', () => { if (!soundOn && !sessionStorage.getItem('muted')) setSound(true); }, { once: true });

// ---------- التصفية حسب الفيديو الأصلي ----------
async function renderChips() {
  const videos = (await (await fetch('/api/videos')).json()).filter((v) => v.status === 'done');
  chipsEl.replaceChildren();
  if (videos.length < 1) return;
  const mk = (id, label) => {
    const b = document.createElement('button');
    b.className = 'chip' + (filter === id ? ' on' : ''); b.textContent = label;
    b.onclick = () => { filter = id; loadFeed(); };
    chipsEl.append(b);
  };
  mk('', 'الكل');
  videos.forEach((v) => mk(v.id, v.name));
}

// ---------- التبويبات والإعدادات ----------
$('#tabs').onclick = (e) => {
  const b = e.target.closest('[data-tab]'); if (!b || b.dataset.tab === tab) return;
  tab = b.dataset.tab;
  $('#tabs').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  loadFeed();
};
$('#styles').onclick = (e) => {
  const b = e.target.closest('[data-style]'); if (!b) return;
  uploadStyle = b.dataset.style;
  $('#styles').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
};
const autoBox = $('#autonext'); autoBox.checked = autoNext;
autoBox.onchange = () => { autoNext = autoBox.checked; put('autonext', autoNext); feed.querySelectorAll('video').forEach((v) => (v.loop = !autoNext)); };

// ---------- الرفع ----------
const setDrawer = (open) => { drawer.classList.toggle('open', open); drawer.setAttribute('aria-hidden', !open); if (open) refreshJobs(); };
$('#openUpload').onclick = () => setDrawer(true);
document.querySelectorAll('[data-open-upload]').forEach((b) => (b.onclick = () => setDrawer(true)));
drawer.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => setDrawer(false)));

const drop = $('#drop'), fileInput = $('#file');
fileInput.onchange = () => { [...fileInput.files].forEach(upload); fileInput.value = ''; };
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => [...e.dataTransfer.files].filter((f) => f.type.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(f.name)).forEach(upload));

const uploading = new Map(); // id مؤقت -> {name, pct}
function upload(file) {
  const tmp = 'u' + Math.random().toString(36).slice(2);
  uploading.set(tmp, { name: file.name, pct: 0 });
  renderJobs([]);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
  xhr.setRequestHeader('x-style', uploadStyle);
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) { uploading.get(tmp).pct = (e.loaded / e.total) * 100; refreshJobs(true); } };
  xhr.onload = () => { uploading.delete(tmp); xhr.status === 201 ? toast('انرفع الفيديو، جاري التقطيع ✂️') : toast('فشل الرفع'); refreshJobs(); };
  xhr.onerror = () => { uploading.delete(tmp); toast('فشل الرفع'); refreshJobs(); };
  xhr.send(file);
}

async function refreshJobs(skipFetch) {
  const videos = skipFetch ? lastVideos : (lastVideos = await (await fetch('/api/videos')).json());
  renderJobs(videos);
  const active = videos.some((v) => v.status === 'queued' || v.status === 'processing');
  if (wasActive && !active) { toast('خلص التقطيع! 🎉'); loadFeed(true); }
  wasActive = active;
}
let lastVideos = [], wasActive = false;

function renderJobs(videos) {
  const rows = [...uploading.values()].map((u) => jobRow(u.name, 'جاري الرفع… ' + Math.round(u.pct) + '%', u.pct));
  for (const v of videos) {
    const state = v.status === 'done' ? `✓ ${arNum(v.clipCount)} مقطع جاهز` : v.status === 'error' ? '⚠ ' + (v.error || 'فشلت المعالجة') : `${v.stage} · ${v.progress}%`;
    rows.push(jobRow(v.name, state, v.status === 'done' ? 100 : v.progress, v.status === 'error' ? 'err' : '', v));
  }
  jobsEl.innerHTML = rows.join('') || '<li class="jobs-empty">ما رفعت أي فيديو بعد</li>';
  jobsEl.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('تحذف الفيديو وكل مقاطعه؟')) return;
    const r = await fetch('/api/videos/' + b.dataset.del, { method: 'DELETE' });
    if (r.ok) { if (filter === b.dataset.del) filter = ''; refreshJobs(); loadFeed(); } else toast('ما قدرت أحذف الآن');
  }));
}
function jobRow(name, state, pct, cls = '', v) {
  const del = v && v.status !== 'processing' ? `<button class="del" data-del="${v.id}">حذف</button>` : '';
  return `<li class="job ${cls}"><div class="job-head"><span class="job-name">${esc(name)}</span>${del}</div>
    <div class="meter"><i style="width:${pct}%"></i></div><div class="job-state"><span>${esc(state)}</span></div></li>`;
}

setInterval(() => { if (drawer.classList.contains('open') || wasActive) refreshJobs(); }, 2000);
(async () => { await loadFeed(); await refreshJobs(); })();
