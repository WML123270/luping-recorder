/**
 * 录屏工坊 · 本地录制服务
 * 纯本地运行（127.0.0.1），零外部依赖，所有数据只写本机磁盘。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = Number(process.env.REC_PORT || 17832);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOME = os.homedir();
/** 输出目录可配置：环境变量 > config.json > 自动挑非系统盘 > 用户视频目录 */
const CONFIG_FILE = path.join(ROOT, 'config.json');
let appCfg = {};
try { appCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch (_) { appCfg = {}; }

function saveCfg() {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(appCfg, null, 2), 'utf8'); } catch (_) {}
}

function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const t = path.join(dir, '.wtest');
    fs.writeFileSync(t, 'ok');
    fs.unlinkSync(t);
    return true;
  } catch (_) { return false; }
}

function pickOutDir() {
  const cands = [];
  if (process.env.REC_OUT) cands.push(process.env.REC_OUT);
  if (appCfg.outDir) cands.push(appCfg.outDir);
  // 录制文件体积大，优先放数据盘，避免撑爆系统盘
  for (const dl of ['D', 'E', 'F', 'G']) {
    if (fs.existsSync(dl + ':\\')) cands.push(path.join(dl + ':\\', '录屏工坊'));
  }
  cands.push(path.join(HOME, 'Videos', '录屏工坊'));
  for (const c of cands) {
    const abs = path.resolve(String(c).replace(/\//g, path.sep));
    if (dirWritable(abs)) return abs;
  }
  return path.join(HOME, 'Videos', '录屏工坊');
}

let OUT_DIR = pickOutDir();
let TRASH_DIR = path.join(OUT_DIR, '.回收站');
if (!appCfg.outDir) { appCfg.outDir = OUT_DIR; saveCfg(); }

const CACHE_DIR = path.join(ROOT, '.cache');
const LOG_DIR = path.join(ROOT, 'logs');
const META_FILE = path.join(CACHE_DIR, 'meta.json');

const isWin = process.platform === 'win32';
/** 本进程对应的 server.js 版本，启动器据此判断是否需要换新进程 */
const SRV_BUILD = (() => { try { return String(Math.round(fs.statSync(__filename).mtimeMs)); } catch (_) { return '0'; } })();
const FFMPEG = path.join(ROOT, 'bin', isWin ? 'ffmpeg.exe' : 'ffmpeg');
const FFPROBE = path.join(ROOT, 'bin', isWin ? 'ffprobe.exe' : 'ffprobe');

const MAX_CHUNK = 512 * 1024 * 1024;          // 单次分片上限
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov']);

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}

ensureDir(OUT_DIR);
ensureDir(TRASH_DIR);
ensureDir(CACHE_DIR);
ensureDir(LOG_DIR);
ensureDir(path.join(CACHE_DIR, 'thumbs'));

let meta = {};
try { meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8')) || {}; } catch (_) { meta = {}; }

let metaTimer = null;
function saveMeta() {
  if (metaTimer) return;
  metaTimer = setTimeout(() => {
    metaTimer = null;
    try { fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8'); } catch (_) {}
  }, 400);
}

function pad(n) { return n < 10 ? '0' + n : '' + n; }

function stampName(ext) {
  const d = new Date();
  return `录屏_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}${ext}`;
}

function json(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function fail(res, code, msg, extra) {
  json(res, code, Object.assign({ ok: false, error: msg }, extra || {}));
}

/** 把用户传来的文件名收敛到 OUT_DIR 内，阻断目录穿越 */
function safePath(name, dir) {
  const base = path.basename(String(name || ''));
  if (!base || base === '.' || base === '..') return null;
  const full = path.resolve(dir || OUT_DIR, base);
  const guard = path.resolve(dir || OUT_DIR) + path.sep;
  if (!full.startsWith(guard) && full !== path.resolve(dir || OUT_DIR)) return null;
  return full;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (limit && size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit || 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { return {}; }
}

/* ------------------------------------------------------------------ *
 * ffmpeg 封装
 * ------------------------------------------------------------------ */

let ffmpegReady = null;
function hasFfmpeg() {
  if (ffmpegReady !== null) return ffmpegReady;
  ffmpegReady = fs.existsSync(FFMPEG);
  return ffmpegReady;
}

/** 启动时真跑一次 ffmpeg，避免“文件在但进程起不来”却报就绪 */
let ffmpegOk = null;
(async () => {
  if (!hasFfmpeg()) { ffmpegOk = false; return; }
  const r = await run(FFMPEG, ['-version']);
  ffmpegOk = r.code === 0;
  if (!ffmpegOk) console.error('[ffmpeg] 自检失败 code=' + r.code + ' err=' + (r.err || '').slice(0, 200));
})();

function run(cmd, args, onLine) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e && e.message), spawnError: true });
    }
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (onLine) onLine(d.toString(), false);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (onLine) onLine(d.toString(), true);
    });
    child.on('error', () => resolve({ code: -1, out, err, spawnError: true }));
    child.on('close', (code) => resolve({ code, out, err }));
    if (err.length > 200000) err = err.slice(-100000);
    if (out.length > 200000) out = out.slice(-100000);
  });
}

async function probeMedia(file) {
  // 用 ffmpeg -i 的 stderr 拿时长与视频编码，省掉 ffprobe 依赖
  if (!hasFfmpeg()) return { duration: 0, codec: '' };
  const r = await run(FFMPEG, ['-hide_banner', '-i', file]);
  const text = r.err || '';
  let duration = 0, codec = '';
  const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (dm) duration = (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]);
  const cm = /Video:\s*([A-Za-z0-9_]+)/.exec(text);
  if (cm) codec = cm[1].toLowerCase();
  return { duration: isFinite(duration) ? duration : 0, codec };
}

async function probeDuration(file) {
  return (await probeMedia(file)).duration;
}

async function probeVideoCodec(file) {
  return (await probeMedia(file)).codec;
}

const jobs = new Map();   // jobId -> { percent, done, ok, out, error }

function makeJob() {
  const id = 'job_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const job = { percent: 0, done: false, ok: false, out: null, error: null, startedAt: Date.now() };
  jobs.set(id, job);
  setTimeout(() => jobs.delete(id), 30 * 60 * 1000);
  return { id, job };
}

/**
 * 把录制原始文件导出为通用可播放的 MP4。
 * H.264 源 → 无损秒级封装；其它编码 → 重新编码为 H.264（crf 18，视觉无损）。
 */
async function toMp4(srcFile, opts) {
  const { id, job } = makeJob();
  const dir = path.dirname(srcFile);
  const base = path.basename(srcFile, path.extname(srcFile));
  const dst = path.join(dir, base + '.mp4');
  const fast = !!(opts && opts.fast);

  if (!hasFfmpeg()) {
    job.done = true; job.error = 'ffmpeg 缺失'; job.percent = 0;
    return { id, ok: false, error: 'ffmpeg 缺失，已保留原始录制文件', file: srcFile };
  }

  const codec = await probeVideoCodec(srcFile);
  const total = await probeDuration(srcFile);

  const argsBase = ['-hide_banner', '-y', '-i', srcFile];

  if (fast && codec && codec !== 'h264') {
    // 快速封装：只换容器，几乎瞬时完成
    const mkv = path.join(dir, base + '.mkv');
    const r = await run(FFMPEG, argsBase.concat(['-c', 'copy', mkv]));
    job.done = true;
    if (r.code === 0) { job.ok = true; job.out = mkv; job.percent = 100; return { id, ok: true, file: mkv, container: 'mkv' }; }
  }

  const copyable = codec === 'h264';
  const args = argsBase.concat(copyable
    ? ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', dst]
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
       '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', dst]);

  const r = await run(FFMPEG, args, (text) => {
    const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
    if (m && total > 0) {
      const sec = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
      job.percent = Math.max(0, Math.min(99, Math.round((sec / total) * 100)));
    }
  });

  job.done = true;
  if (r.code === 0 && fs.existsSync(dst)) {
    job.ok = true; job.out = dst; job.percent = 100;
    return { id, ok: true, file: dst, container: 'mp4', reencoded: !copyable };
  }
  // 兜底：重编码失败也尝试一次纯复制
  const fallback = await run(FFMPEG, argsBase.concat(['-c', 'copy', '-movflags', '+faststart', dst]));
  if (fallback.code === 0 && fs.existsSync(dst)) {
    job.ok = true; job.out = dst; job.percent = 100;
    return { id, ok: true, file: dst, container: 'mp4' };
  }
  job.error = '转码失败';
  return { id, ok: false, error: '转为 MP4 失败，原始文件已保留', file: srcFile };
}

async function makeThumb(videoFile) {
  if (!hasFfmpeg()) return null;
  const base = path.basename(videoFile, path.extname(videoFile));
  const thumb = path.join(CACHE_DIR, 'thumbs', base + '.jpg');
  try {
    if (fs.existsSync(thumb) && fs.statSync(thumb).mtimeMs > fs.statSync(videoFile).mtimeMs) return thumb;
  } catch (_) { return null; }

  // 刚收尾的文件可能还被句柄占用，失败重试几次
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 400));
    const r = await run(FFMPEG, ['-hide_banner', '-y', '-ss', '1.2', '-i', videoFile,
      '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-update', '1', thumb]);
    if (r.code === 0 && fs.existsSync(thumb)) return thumb;
    if (attempt === 2) {
      console.error('[thumb] 失败 code=' + r.code + ' file=' + videoFile + ' err=' + (r.err || '').slice(-400));
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 分片录制会话
 * ------------------------------------------------------------------ */

const sessions = new Map(); // id -> {file,stream,bytes,ext,seq}

function startSession(ext) {
  const clean = VIDEO_EXT.has(String(ext || '').toLowerCase()) ? String(ext).toLowerCase() : '.webm';
  let name = stampName(clean);
  let n = 1;
  while (fs.existsSync(path.join(OUT_DIR, name))) name = stampName(clean).replace(clean, `_${++n}${clean}`);
  const file = path.join(OUT_DIR, name);
  const id = 'rec_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const stream = fs.createWriteStream(file, { flags: 'a' });
  const sess = { id, file, stream, bytes: 0, ext: clean, seq: 0, createdAt: Date.now() };
  sessions.set(id, sess);
  return sess;
}

function closeSession(sess) {
  return new Promise((resolve) => {
    sess.stream.end(() => resolve());
  });
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function serveStatic(res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'not found');
    const ext = path.extname(filePath).toLowerCase();
    const noCache = ext === '.html' || ext === '.js' || ext === '.css';
    if (ext === '.html') {
      // 注入当前版本号：页面可据此发现自己是旧缓存并自动刷新
      let html = '';
      try { html = fs.readFileSync(filePath, 'utf8').replace(/<!--BUILD-->/g, buildId()); } catch (_) {
        return fail(res, 500, 'read failed');
      }
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store'
      });
      return res.end(buf);
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': noCache ? 'no-store' : 'public, max-age=3600'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/** 前端版本号：取前端资源的最新修改时间，改了代码就会变 */
function buildId() {
  try {
    const files = ['app.js', 'index.html', 'style.css'].map((f) => path.join(PUBLIC_DIR, f));
    const m = Math.max.apply(null, files.map((f) => {
      try { return fs.statSync(f).mtimeMs; } catch (_) { return 0; }
    }));
    return String(Math.round(m));
  } catch (_) { return '0'; }
}

function serveMedia(req, res, filePath, forceType) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'recording not found');
    const ext = path.extname(filePath).toLowerCase();
    const type = forceType || (ext === '.mp4' ? 'video/mp4' : ext === '.webm' ? 'video/webm'
      : ext === '.mkv' ? 'video/x-matroska' : ext === '.jpg' ? 'image/jpeg' : 'application/octet-stream');
    const range = req.headers.range;
    if (range && type.startsWith('video')) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Accept-Ranges': 'bytes'
      });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function listRecordings() {
  let names = [];
  try { names = await fsp.readdir(OUT_DIR); } catch (_) { return []; }
  const items = [];
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!VIDEO_EXT.has(ext)) continue;
    const full = path.join(OUT_DIR, name);
    let st;
    try { st = await fsp.stat(full); } catch (_) { continue; }
    if (!st.isFile()) continue;
    const m = meta[name] || {};
    items.push({
      name, ext: ext.slice(1), size: st.size, mtime: st.mtimeMs,
      duration: m.duration || 0, width: m.width || 0, height: m.height || 0, fps: m.fps || 0,
      hasThumb: fs.existsSync(path.join(CACHE_DIR, 'thumbs', path.basename(name, ext) + '.jpg'))
    });
  }
  items.sort((a, b) => b.mtime - a.mtime);
  return items;
}

/** 磁盘剩余空间（用于在界面上提前预警录满） */
function diskInfo(dir) {
  try {
    const s = fs.statfsSync(dir);
    return {
      drive: path.parse(dir).root.replace(/\\$/, ''),
      total: s.blocks * s.bsize,
      free: s.bavail * s.bsize
    };
  } catch (_) { return null; }
}

/* ---- 窗口最小化：常驻一个 powershell 助手，动作走 stdin，避免反复拉进程 ---- */
const WMIN = { child: null, ready: false, buf: '', waiting: null };

function wminSpawn() {
  if (WMIN.child || !isWin) return;
  const script = path.join(ROOT, 'winmin.ps1');
  if (!fs.existsSync(script)) return;
  try {
    const c = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    WMIN.child = c;
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
      WMIN.buf += d;
      let k;
      while ((k = WMIN.buf.indexOf('\n')) >= 0) {
        const line = WMIN.buf.slice(0, k).trim();
        WMIN.buf = WMIN.buf.slice(k + 1);
        if (!line) continue;
        if (line === 'ready') { WMIN.ready = true; console.log('[winmin] 助手就绪'); continue; }
        const w = WMIN.waiting;
        if (w) { WMIN.waiting = null; w(line); }
      }
    });
    c.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (s) console.error('[winmin] ' + s.slice(0, 200));
    });
    c.on('error', (e) => { console.error('[winmin] 启动失败 ' + e.message); wminReset(); });
    c.on('exit', () => {
      const w = WMIN.waiting;
      WMIN.child = null; WMIN.ready = false; WMIN.waiting = null;
      if (w) w('exited');
    });
  } catch (e) { console.error('[winmin] ' + e.message); }
}

function wminReset() {
  try { if (WMIN.child) { WMIN.child.stdin.write('quit\n'); WMIN.child.kill(); } } catch (_) {}
  WMIN.child = null; WMIN.ready = false; WMIN.buf = ''; WMIN.waiting = null;
}

function wminSend(action, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + (timeoutMs || 3000);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const tick = () => {
      if (done) return;
      if (Date.now() > deadline) return finish('timeout');
      if (!WMIN.child) wminSpawn();
      if (!WMIN.child) return setTimeout(tick, 150);
      if (!WMIN.ready) return setTimeout(tick, 80);
      WMIN.waiting = finish;
      try { WMIN.child.stdin.write(action + '\n'); } catch (_) { WMIN.waiting = null; return finish('write-failed'); }
    };
    tick();
  });
}

async function handleApi(req, res, pathname, query) {
  /* ---- 运行环境信息 ---- */
  if (pathname === '/api/config') {
    return json(res, 200, {
      ok: true, fmt: 'screen-studio', pid: process.pid, srvBuild: SRV_BUILD,
      active: sessions.size,
      outDir: OUT_DIR, ffmpeg: hasFfmpeg(), ffmpegOk, platform: process.platform,
      version: process.versions.node, videosDir: path.join(HOME, 'Videos'),
      build: buildId(), disk: diskInfo(OUT_DIR)
    });
  }

  /* ---- 开始一次分片录制 ---- */
  if (pathname === '/api/rec/start' && req.method === 'POST') {
    const body = await readJson(req);
    const sess = startSession(body.ext || '.webm');
    return json(res, 200, { ok: true, id: sess.id, file: path.basename(sess.file), dir: OUT_DIR });
  }

  /* ---- 上传分片（顺序追加） ---- */
  if (pathname === '/api/rec/chunk' && req.method === 'POST') {
    const sess = sessions.get(query.id);
    if (!sess) return fail(res, 404, 'session not found');
    const len = parseInt(req.headers['content-length'] || '0', 10);
    if (!len || len > MAX_CHUNK) return fail(res, 413, 'invalid chunk size');
    await new Promise((resolve, reject) => {
      const ws = sess.stream;
      let done = false;
      const finish = (e) => { if (done) return; done = true; e ? reject(e) : resolve(); };
      req.on('data', (c) => { sess.bytes += c.length; if (!ws.write(c)) req.pause(), ws.once('drain', () => req.resume()); });
      req.on('end', () => finish());
      req.on('error', (e) => finish(e));
      ws.on('error', (e) => finish(e));
    });
    sess.seq++;
    return json(res, 200, { ok: true, bytes: sess.bytes, chunks: sess.seq });
  }

  /* ---- 结束录制：可选立即导出 MP4 ---- */
  if (pathname === '/api/rec/finish' && req.method === 'POST') {
    const body = await readJson(req);
    const sess = sessions.get(body.id);
    if (!sess) return fail(res, 404, 'session not found');
    await closeSession(sess);
    sessions.delete(sess.id);
    const name = path.basename(sess.file);
    if (!sess.bytes) {
      try { await fsp.unlink(sess.file); } catch (_) {}
      return fail(res, 400, '录制内容为空');
    }
    meta[name] = {
      duration: Math.round(body.duration || 0), width: body.width || 0,
      height: body.height || 0, fps: body.fps || 0, createdAt: Date.now()
    };
    saveMeta();

    const info = { ok: true, file: name, size: sess.bytes, dir: OUT_DIR, exported: null, jobId: null };

    if (body.export !== false && /\.(webm|mkv|mov)$/i.test(name)) {
      const r = await toMp4(sess.file, { fast: !!body.fast });
      info.jobId = r.id;
      if (r.ok) {
        info.exported = path.basename(r.file);
        if (r.file !== sess.file && !body.keepOriginal) {
          try { await fsp.unlink(sess.file); delete meta[name]; saveMeta(); } catch (_) {}
        }
        await makeThumb(r.file).catch(() => {});
      } else {
        info.exportError = r.error;
      }
    } else {
      await makeThumb(sess.file).catch(() => {});
    }
    const finalName = info.exported || name;
    const full = path.join(OUT_DIR, finalName);
    if (!meta[finalName]) {
      const d = await probeDuration(full).catch(() => 0);
      if (d) { meta[finalName] = Object.assign({}, meta[name] || {}, { duration: Math.round(d) }); saveMeta(); }
    }
    info.duration = meta[finalName] ? meta[finalName].duration : 0;
    return json(res, 200, info);
  }

  if (pathname === '/api/rec/abort' && req.method === 'POST') {
    const body = await readJson(req);
    const sess = sessions.get(body.id);
    if (sess) {
      await closeSession(sess);
      sessions.delete(sess.id);
      try { await fsp.unlink(sess.file); } catch (_) {}
    }
    return json(res, 200, { ok: true });
  }

  /* ---- 整块保存（分片失败时的兜底通道） ---- */
  if (pathname === '/api/save' && req.method === 'POST') {
    const ext = (query.ext || '.webm').toLowerCase();
    if (!VIDEO_EXT.has(ext)) return fail(res, 400, 'bad ext');
    let name = stampName(ext);
    let n = 1;
    while (fs.existsSync(path.join(OUT_DIR, name))) name = stampName(ext).replace(ext, `_${++n}${ext}`);
    const full = path.join(OUT_DIR, name);
    const ws = fs.createWriteStream(full);
    await new Promise((resolve, reject) => {
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      req.on('error', reject);
    });
    const st = await fsp.stat(full);
    await makeThumb(full).catch(() => {});
    return json(res, 200, { ok: true, file: name, size: st.size, dir: OUT_DIR });
  }

  /* ---- 列表 / 详情 ---- */
  if (pathname === '/api/list') {
    const items = await listRecordings();
    return json(res, 200, { ok: true, dir: OUT_DIR, items });
  }

  if (pathname === '/api/job') {
    const job = jobs.get(query.id);
    if (!job) return json(res, 200, { ok: true, done: true, percent: 100 });
    return json(res, 200, { ok: true, done: job.done, percent: job.percent, error: job.error, out: job.out ? path.basename(job.out) : null });
  }

  /* ---- 文件操作 ---- */
  if (pathname === '/api/reveal' && req.method === 'POST') {
    const body = await readJson(req);
    const full = safePath(body.file);
    if (!full || !fs.existsSync(full)) return fail(res, 404, 'not found');
    if (isWin) spawn('explorer.exe', ['/select,' + full.replace(/\//g, '\\')], { detached: true, windowsHide: true }).unref();
    return json(res, 200, { ok: true });
  }

  /* ---- 最小化 / 还原应用窗口（录制时别挡屏幕） ---- */
  if (pathname === '/api/winmin' && req.method === 'POST') {
    if (!isWin) return json(res, 200, { ok: false, reason: 'unsupported' });
    const body = await readJson(req);
    const action = (body.action === 'restore' || body.action === 'dump') ? body.action : 'minimize';
    let out = await wminSend(action, 3000);
    // 找不到窗口是最常见的偶发情况：不重建助手，直接重试几次
    for (let i = 0; i < 2 && out === 'no-window'; i++) {
      await new Promise((r) => setTimeout(r, 400));
      out = await wminSend(action, 3000);
    }
    if (out === 'timeout' || out === 'exited' || out === 'spawn-failed' || out === 'write-failed') {
      wminReset();
      await new Promise((r) => setTimeout(r, 300));
      out = await wminSend(action, 3500);
    }
    console.log('[winmin] ' + action + ' -> ' + out);
    return json(res, 200, { ok: /^ok:/.test(out), out });
  }

  // 诊断：导出当前顶层窗口标题（定位「找不到窗口」用）
  if (pathname === '/api/winmin/dump') {
    const out = await wminSend('dump', 4000);
    return json(res, 200, { ok: /^dump:/.test(out), raw: out });
  }

  /* ---- 目录浏览（选择保存位置用） ---- */
  if (pathname === '/api/fs' && req.method === 'GET') {
    const drives = [];
    for (const dl of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      if (fs.existsSync(dl + ':\\')) drives.push(dl + ':');
    }
    let target;
    try {
      target = query.path ? path.resolve(String(query.path)) : OUT_DIR;
    } catch (_) { return fail(res, 400, '路径无效'); }
    if (!/^[A-Za-z]:\\/.test(target) && !target.startsWith(path.resolve('/'))) {
      return fail(res, 400, '只支持本地磁盘的绝对路径');
    }
    let st;
    try { st = await fsp.stat(target); } catch (_) { return fail(res, 404, '该路径不存在：' + target); }
    if (!st.isDirectory()) return fail(res, 400, '这不是文件夹：' + target);
    let ents = [];
    try { ents = await fsp.readdir(target, { withFileTypes: true }); }
    catch (_) { return fail(res, 403, '没有权限读取该文件夹'); }
    const entries = ents
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .filter((d) => !/^[.$]/.test(d.name))                       // 隐藏 .回收站 / $RECYCLE.BIN 等
      .filter((d) => !/^(System Volume Information|Recovery|Config\.Msi)$/i.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      .slice(0, 800)
      .map((n) => path.join(target, n));
    const parent = path.dirname(target);
    return json(res, 200, {
      ok: true, path: target,
      parent: parent === target ? null : parent,
      drives, entries, disk: diskInfo(target)
    });
  }

  if (pathname === '/api/mkdir' && req.method === 'POST') {
    const body = await readJson(req);
    const parent = path.resolve(String(body.parent || ''));
    const name = String(body.name || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60);
    if (!name) return fail(res, 400, '名称不能为空');
    if (!fs.existsSync(parent)) return fail(res, 404, '父文件夹不存在');
    const target = path.join(parent, name);
    try { await fsp.mkdir(target); } catch (e) {
      return fail(res, 400, e.code === 'EEXIST' ? '同名文件夹已存在' : ('创建失败：' + e.message));
    }
    return json(res, 200, { ok: true, path: target });
  }

  /* ---- 更改保存目录 ---- */
  if (pathname === '/api/setdir' && req.method === 'POST') {
    const body = await readJson(req);
    const raw = String(body.dir || '').trim();
    if (!raw) return fail(res, 400, '路径不能为空');
    const dir = path.resolve(raw.replace(/\//g, path.sep));
    if (!/^[A-Za-z]:\\/.test(dir) && !dir.startsWith(path.resolve('/'))) return fail(res, 400, '请填写绝对路径，例如 D:\\录屏工坊');
    if (!dirWritable(dir)) return fail(res, 400, '该目录不可写或磁盘不存在：' + dir);
    OUT_DIR = dir;
    TRASH_DIR = path.join(OUT_DIR, '.回收站');
    ensureDir(TRASH_DIR);
    appCfg.outDir = dir;
    saveCfg();
    return json(res, 200, { ok: true, dir: dir, disk: diskInfo(dir) });
  }

  /* ---- 浏览器端截帧上传的缩略图（ffmpeg 不可用时的兜底） ---- */
  if (pathname === '/api/thumbput' && req.method === 'POST') {
    const name = safePath(query.name);
    if (!name || !fs.existsSync(name)) return fail(res, 400, 'bad name');
    const base = path.basename(name, path.extname(name));
    const thumb = path.join(CACHE_DIR, 'thumbs', base + '.jpg');
    if (fs.existsSync(thumb)) return json(res, 200, { ok: true, skipped: true });  // 已有更优缩略图
    const buf = await readBody(req, 3 * 1024 * 1024);
    if (!buf.length) return fail(res, 400, 'empty');
    try { await fsp.writeFile(thumb, buf); } catch (e) { return fail(res, 500, 'write failed'); }
    return json(res, 200, { ok: true, bytes: buf.length });
  }

  /* ---- 打开目录 / 诊断日志 ---- */
  if (pathname === '/api/log') {
    const file = path.join(LOG_DIR, 'client.log');
    if (req.method === 'POST') {
      const body = await readJson(req, 256 * 1024);
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
      const line = `${stamp} [${body.level || 'info'}] ${body.step || '-'} | ${body.msg || ''}${body.extra ? ' | ' + JSON.stringify(body.extra) : ''}\n`;
      try {
        await fsp.appendFile(file, line, 'utf8');
        const st = await fsp.stat(file);
        if (st.size > 2 * 1024 * 1024) await fsp.writeFile(file, line, 'utf8');
      } catch (_) {}
      return json(res, 200, { ok: true });
    }
    let txt = '';
    try { txt = await fsp.readFile(file, 'utf8'); } catch (_) {}
    return json(res, 200, { ok: true, log: txt.slice(-30000) });
  }

  if (pathname === '/api/openfolder' && req.method === 'POST') {
    const body = await readJson(req);
    const target = body && body.dir === 'logs' ? LOG_DIR : OUT_DIR;
    if (isWin) spawn('explorer.exe', [target.replace(/\//g, '\\')], { detached: true }).unref();
    return json(res, 200, { ok: true, dir: target });
  }

  if (pathname === '/api/rename' && req.method === 'POST') {
    const body = await readJson(req);
    const full = safePath(body.file);
    if (!full || !fs.existsSync(full)) return fail(res, 404, 'not found');
    const ext = path.extname(full);
    let next = String(body.name || '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80);
    if (!next) return fail(res, 400, '名称不能为空');
    if (!next.toLowerCase().endsWith(ext.toLowerCase())) next += ext;
    const target = path.join(OUT_DIR, next);
    if (fs.existsSync(target)) return fail(res, 409, '同名文件已存在');
    await fsp.rename(full, target);
    const oldName = path.basename(full);
    if (meta[oldName]) { meta[next] = meta[oldName]; delete meta[oldName]; saveMeta(); }
    return json(res, 200, { ok: true, file: next });
  }

  if (pathname === '/api/trash' && req.method === 'POST') {
    const body = await readJson(req);
    const full = safePath(body.file);
    if (!full || !fs.existsSync(full)) return fail(res, 404, 'not found');
    const target = path.join(TRASH_DIR, path.basename(full));
    await fsp.rename(full, target);
    return json(res, 200, { ok: true, movedTo: TRASH_DIR });
  }

  if (pathname === '/api/reupgrade' && req.method === 'POST') {
    const body = await readJson(req);
    const full = safePath(body.file);
    if (!full || !fs.existsSync(full)) return fail(res, 404, 'not found');
    const r = await toMp4(full, { fast: false });
    return json(res, 200, { ok: r.ok, file: r.ok ? path.basename(r.file) : null, jobId: r.id, error: r.error });
  }

  return fail(res, 404, 'unknown api');
}

const server = http.createServer(async (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    return fail(res, 403, 'forbidden host');
  }
  let parsed;
  try { parsed = new URL(req.url, 'http://127.0.0.1'); } catch (_) { return fail(res, 400, 'bad url'); }
  const pathname = decodeURIComponent(parsed.pathname);
  const query = {};
  parsed.searchParams.forEach((v, k) => { query[k] = v; });

  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname, query);

    // 媒体：/media/<name>
    if (pathname.startsWith('/media/')) {
      const full = safePath(pathname.slice(7));
      if (!full || !fs.existsSync(full)) return fail(res, 404, 'not found');
      return serveMedia(req, res, full);
    }
    // 首帧缩略图：/thumb/<name>（缺失时按需补生成，老录制也能自愈）
    if (pathname.startsWith('/thumb/')) {
      const raw = pathname.slice(7);
      const base = path.basename(raw, path.extname(raw));
      let thumb = path.join(CACHE_DIR, 'thumbs', base + '.jpg');
      if (!fs.existsSync(thumb)) {
        const src = safePath(raw);
        if (src && fs.existsSync(src)) await makeThumb(src).catch(() => {});
      }
      if (!fs.existsSync(thumb)) { res.writeHead(204); return res.end(); }
      return serveMedia(req, res, thumb, 'image/jpeg');
    }

    let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const full = path.join(PUBLIC_DIR, rel);
    if (!full.startsWith(PUBLIC_DIR)) return fail(res, 403, 'forbidden');
    return serveStatic(res, full);
  } catch (e) {
    try { fail(res, 500, String(e && e.message || e)); } catch (_) {}
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const line = `录屏工坊已启动  http://127.0.0.1:${PORT}\n保存目录：${OUT_DIR}\nffmpeg：${hasFfmpeg() ? '就绪' : '缺失（将只输出 WebM）'}`;
  console.log(line);
  wminSpawn();                       // 预热窗口助手，首次最小化不用等
});

process.on('exit', () => { try { wminReset(); } catch (_) {} });

process.on('uncaughtException', (e) => { console.error('[warn]', e && e.message); });
process.on('SIGINT', () => process.exit(0));
