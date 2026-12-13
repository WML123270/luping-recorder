/* ==========================================================
   录屏工坊 · 前端引擎
   采集：getDisplayMedia + MediaRecorder（MP4/H.264 优先）
   落盘：1s 分片顺序上传，长时间录制不吃内存
   ========================================================== */
'use strict';

const $ = (id) => document.getElementById(id);
const API = (p) => p;

/* ---------------- 状态 ---------------- */
const S = {
  recording: false,
  paused: false,
  starting: false,
  cancelled: false,
  rec: null,
  stream: null,            // 最终录制流
  displayStream: null,
  micStream: null,
  audioCtx: null,
  gainNode: null,
  analyser: null,
  meterRAF: 0,
  mime: '',
  ext: 'webm',
  sessionId: null,
  sessionReady: null,
  bytes: 0,
  t0: 0,
  pausedAcc: 0,
  pauseAt: 0,
  statTimer: 0,
  upChain: Promise.resolve(),
  upFailed: false,
  blobs: [],
  cfg: {},
  records: [],
  newName: '',
  selFile: '',
  micReady: false,
  thumbTried: new Set(),
  stage: 'idle',
  watchdog: 0
};

const PRESET_BPP = { normal: 0.10, high: 0.165, ultra: 0.27 };
const MAX_BITRATE = 90e6;
const MIN_BITRATE = 2.2e6;

const opts = {
  source: 'monitor',
  mic: true,
  sys: true,
  res: 0,
  fps: 30,
  bitrate: 'high',
  countdown: true,
  compact: false,
  reveal: false,
  sound: true,
  gain: 100,
  micId: ''
};

/* ---------------- 工具 ---------------- */
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function fmtSize(b) {
  if (!b) return '0 MB';
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB';
  if (b < 1024 ** 3) return (b / 1024 / 1024).toFixed(1) + ' MB';
  return (b / 1024 ** 3).toFixed(2) + ' GB';
}
function fmtDur(sec) {
  if (!sec) return '—';
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `0:${String(s).padStart(2, '0')}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(msg, kind, action) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.innerHTML = `<span class="ti">${kind === 'ok' ? '✓' : kind === 'err' ? '!' : 'i'}</span><span>${msg}</span>`;
  if (action) {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => { action.fn(); el.remove(); });
  }
  $('toasts').appendChild(el);
  const life = action ? 7000 : 3600;
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 240); }, life);
}

async function api(path, body, method) {
  const r = await fetch(API(path), {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

/* ---------------- 诊断上报 ---------------- */
function rlog(level, step, msg, extra) {
  try {
    fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({ level, step, msg, extra })
    }).catch(() => {});
  } catch (_) {}
}
function stage(name, msg, extra) {
  S.stage = name;
  rlog('stage', name, msg || '', extra);
}
function armWatchdog(ms) {
  clearWatchdog();
  S.watchdog = setTimeout(() => {
    if (!S.starting) return;
    rlog('error', 'watchdog', '启动流程超时，卡在 ' + S.stage, { lastStage: S.stage });
    toast('启动卡在「' + S.stage + '」阶段，已自动复位。点右上角「诊断」把报告发我即可定位', 'err');
    forceReset(true);
  }, ms || 20000);
}
function clearWatchdog() {
  if (S.watchdog) { clearTimeout(S.watchdog); S.watchdog = 0; }
}

function forceReset(silent) {
  clearWatchdog();
  clearInterval(S.statTimer);
  S.starting = false;
  S.cancelled = true;
  try { if (S.rec && S.rec.state !== 'inactive') S.rec.stop(); } catch (_) {}
  const sid = S.sessionId;
  S.recording = false; S.paused = false;
  document.body.classList.remove('compact');
  api('/api/winmin', { action: 'restore' }).catch(() => {});
  cleanupAll();
  resetDock();
  if (sid) api('/api/rec/abort', { id: sid }).catch(() => {});
  if (!silent) { toast('已强制复位，可以重新开始录制', 'ok'); rlog('info', 'force-reset', '用户手动复位'); }
}

/* ---------------- 设置持久化 ---------------- */
function loadOpts() {
  try {
    const raw = JSON.parse(localStorage.getItem('rec.opts') || '{}');
    Object.assign(opts, raw);
  } catch (_) {}
}
function saveOpts() {
  try { localStorage.setItem('rec.opts', JSON.stringify(opts)); } catch (_) {}
}

/* ---------------- 分段控件 ---------------- */
function bindSeg(id, key, cast, after) {
  const root = $(id);
  if (!root) return;
  root.querySelectorAll('button').forEach((b) => {
    if (String(opts[key]) === b.dataset.v) {
      root.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
    }
    b.addEventListener('click', () => {
      root.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      opts[key] = cast ? cast(b.dataset.v) : b.dataset.v;
      saveOpts();
      if (after) after(opts[key]);
      updateEstimate();
    });
  });
}

/* ---------------- 码率估算 ---------------- */
function screenPixels() {
  const dpr = window.devicePixelRatio || 1;
  return { w: Math.round(screen.width * dpr), h: Math.round(screen.height * dpr) };
}
function targetPixels() {
  const base = screenPixels();
  if (!opts.res) return base;
  const h = opts.res;
  return { w: Math.round(h * base.w / base.h), h };
}
function calcBitrate() {
  const { w, h } = targetPixels();
  const px = Math.min(w, 1e6) * Math.min(h, 1e6);
  let br = px * opts.fps * PRESET_BPP[opts.bitrate] || 8e6;
  if (px > 1920 * 1080 && opts.bitrate === 'normal') br *= 1.18;
  return Math.round(Math.max(MIN_BITRATE, Math.min(MAX_BITRATE, br)));
}
function updateEstimate() {
  const br = calcBitrate();
  const { w, h } = targetPixels();
  $('estimate').textContent = `约 ${(br / 1e6).toFixed(1)} Mbps · ${w}×${h} · 每小时约 ${fmtSize(br / 8 * 3600)}`;
  const tagMap = { '': '原始', 1080: '1080p', 1440: '2K', 2160: '4K' };
  $('qualTag').textContent = (tagMap[opts.res] || '原始') + (opts.fps === 60 ? ' · 60' : '');
}

/* ---------------- 编码格式选择 ---------------- */
function pickCodec(w, h, hasAudio) {
  const ac = hasAudio ? ',mp4a.40.2' : '';
  const cands = [];
  if (w * h > 1920 * 1080) {
    cands.push(`video/mp4;codecs=avc1.640033${ac}`);     // High 5.1
    cands.push(`video/mp4;codecs=avc1.640034${ac}`);     // High 5.2
  }
  cands.push(`video/mp4;codecs=avc1.640028${ac}`);       // High 4.0
  cands.push(`video/mp4;codecs=avc1.4d401f${ac}`);       // Main 3.1
  cands.push(`video/mp4;codecs=avc1.42E01E${ac}`);       // Baseline
  cands.push('video/mp4');
  cands.push(`video/x-matroska;codecs=avc1.640028${hasAudio ? ',opus' : ''}`);
  cands.push('video/webm;codecs=vp9,opus');
  cands.push('video/webm;codecs=vp8,opus');
  cands.push('video/webm');
  for (const m of cands) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (_) {}
  }
  return '';
}
function extOf(mime) {
  if (/mp4/i.test(mime)) return 'mp4';
  if (/matroska/i.test(mime)) return 'mkv';
  return 'webm';
}

/* ---------------- 音频 ---------------- */
function beep(freq, dur, vol) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!window._uiCtx) window._uiCtx = new AC();
    const ctx = window._uiCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0, ctx.currentTime);
    g.gain.linearRampToValueAtTime(vol || 0.05, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + dur + 0.02);
  } catch (_) {}
}

async function listMics() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      $('selMic').innerHTML = '<option>无音频设备接口</option>';
      return;
    }
    const devs = await Promise.race([
      navigator.mediaDevices.enumerateDevices(),
      new Promise((r) => setTimeout(() => r([]), 1500))
    ]);
    const mics = devs.filter((d) => d.kind === 'audioinput');
    const sel = $('selMic');
    sel.innerHTML = '';
    if (!mics.length) { sel.innerHTML = '<option>未检测到麦克风</option>'; return; }
    mics.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `麦克风 ${i + 1}`;
      sel.appendChild(o);
    });
    if (opts.micId && mics.some((m) => m.deviceId === opts.micId)) sel.value = opts.micId;
    else sel.value = mics[0].deviceId;
    opts.micId = sel.value;
  } catch (_) {}
}

async function openMic(preview) {
  if (!opts.mic) return null;
  if (S.micStream && S.micStream.active) return S.micStream;
  try {
    const constraints = {
      audio: Object.assign({
        echoCancellation: false, noiseSuppression: true, autoGainControl: true,
        channelCount: 1
      }, opts.micId ? { deviceId: { exact: opts.micId } } : {})
    };
    const st = await navigator.mediaDevices.getUserMedia(constraints);
    S.micStream = st;
    S.micReady = true;
    attachMeter(st);
    if (!opts.micId) listMics();
    return st;
  } catch (e) {
    S.micReady = false;
    $('levelFill').style.width = '0%';
    if (String(e.name).includes('NotAllowed')) toast('麦克风权限被拒绝，可在地址栏左侧的图标里重新允许', 'err');
    else toast('麦克风不可用：' + (e.message || e.name), 'err');
    return null;
  }
}

function attachMeter(stream) {
  const track = stream.getAudioTracks()[0];
  if (!track) return;
  try {
    if (!S.audioCtx || S.audioCtx.state === 'closed') S.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = S.audioCtx;
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume();
    if (S.analyser) { try { S.analyser.disconnect(); } catch (_) {} }
    const src = ctx.createMediaStreamSource(stream);
    S.analyser = ctx.createAnalyser();
    S.analyser.fftSize = 512;
    S.analyser.smoothingTimeConstant = 0.65;
    src.connect(S.analyser);
    startMeterLoop();
  } catch (_) {}
}

function startMeterLoop() {
  cancelAnimationFrame(S.meterRAF);
  const buf = new Uint8Array(S.analyser ? S.analyser.fftSize : 512);
  let peak = 0;
  const tick = () => {
    if (!S.analyser) return;
    S.analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / buf.length);
    const pct = Math.min(100, Math.round(rms * 260));
    peak = Math.max(pct, peak * 0.93);
    $('levelFill').style.width = pct + '%';
    $('levelPeak').style.left = Math.min(99, peak) + '%';
    S.meterRAF = requestAnimationFrame(tick);
  };
  tick();
}

function stopMeter() {
  cancelAnimationFrame(S.meterRAF);
  $('levelFill').style.width = '0%';
  $('levelPeak').style.left = '0%';
}

function releaseMic() {
  if (S.micStream) { S.micStream.getTracks().forEach((t) => t.stop()); S.micStream = null; }
  stopMeter();
}

/* ---------------- 采集 ---------------- */
async function getDisplay() {
  const audio = opts.sys ? {
    echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000
  } : false;
  const full = {
    video: {
      displaySurface: opts.source === 'window' ? 'window' : opts.source === 'browser' ? 'browser' : 'monitor',
      frameRate: { ideal: opts.fps, max: opts.fps }
    },
    audio,
    systemAudio: opts.sys ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    preferCurrentTab: false,
    monitorTypeSurfaces: 'include'
  };
  try {
    return await navigator.mediaDevices.getDisplayMedia(full);
  } catch (e) {
    const n = String(e && e.name);
    if (n === 'NotAllowedError' || n === 'AbortError' || n === 'SecurityError') throw e; // 用户取消，不重复弹窗
    // 部分环境不接受扩展约束，退化为标准约束再试一次
    return navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: opts.fps } },
      audio: !!opts.sys
    });
  }
}

async function buildStream(display, mic) {
  const videoTrack = display.getVideoTracks()[0];
  if (videoTrack) { try { videoTrack.contentHint = 'detail'; } catch (_) {} }

  const displayAudio = display.getAudioTracks();
  const micAudio = mic ? mic.getAudioTracks() : [];
  if (!displayAudio.length && !micAudio.length) {
    return { stream: new MediaStream([videoTrack]), hasAudio: false, sources: [] };
  }

  // 复用同一个 AudioContext：跨 context 连接节点会抛 InvalidAccessError
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx = S.audioCtx;
  if (!ctx || ctx.state === 'closed') {
    ctx = new AC({ sampleRate: 48000 });
    S.audioCtx = ctx;
    S.analyser = null;            // 旧分析器属于已关闭的上下文，必须丢弃
  }
  if (ctx.state === 'suspended') {
    try { await Promise.race([ctx.resume(), sleep(1200)]); } catch (_) {}
  }
  const dest = ctx.createMediaStreamDestination();
  const sources = [];

  if (displayAudio.length) {
    const src = ctx.createMediaStreamSource(new MediaStream([displayAudio[0]]));
    src.connect(dest);
    sources.push('系统声音');
  }
  if (micAudio.length) {
    const src = ctx.createMediaStreamSource(new MediaStream([micAudio[0]]));
    const gain = ctx.createGain();
    gain.gain.value = (opts.gain || 100) / 100;
    src.connect(gain); gain.connect(dest);
    S.gainNode = gain;
    try {
      if (!S.analyser) {
        S.analyser = ctx.createAnalyser();
        S.analyser.fftSize = 512;
        S.analyser.smoothingTimeConstant = 0.65;
      }
      src.connect(S.analyser);
      startMeterLoop();
      S.micReady = true;
    } catch (_) {}
    sources.push('麦克风');
  }

  S.audioCtx = ctx;
  const tracks = [videoTrack].concat(dest.stream.getAudioTracks());
  return { stream: new MediaStream(tracks), hasAudio: true, sources };
}

/* ---------------- 录制 ---------------- */
async function beginRecording() {
  if (S.recording || S.starting) return;
  S.starting = true;
  $('btnRecord').classList.add('recording');
  try {
    await startRecordingFlow();
  } catch (e) {
    console.error('[record]', e);
    rlog('error', S.stage, (e && (e.name + ': ' + e.message)) || 'unknown', { stack: e && e.stack ? String(e.stack).slice(0, 900) : '' });
    clearWatchdog();
    S.cancelled = true;                     // 阻止 onstop 触发落盘
    try { if (S.rec && S.rec.state !== 'inactive') S.rec.stop(); } catch (_) {}
    clearInterval(S.statTimer);
    S.recording = false; S.paused = false;
    document.body.classList.remove('compact');
    api('/api/winmin', { action: 'restore' }).catch(() => {});
    cleanupAll();
    resetDock();
    toast('启动录制失败：' + ((e && (e.message || e.name)) || '未知错误') + '（已恢复，可重试）', 'err');
  } finally {
    S.starting = false;                     // 无论成败都必须解锁，否则圆钮会失灵
  }
}

async function startRecordingFlow() {
  S.cancelled = false;
  stage('request-display', '等待用户选择录制范围');
  $('dockHint').innerHTML = '弹窗里<b class="hl">先点一下屏幕缩略图</b>，右下角按钮才会亮';

  let display;
  try {
    display = await getDisplay();
  } catch (e) {
    stage('cancelled', 'getDisplayMedia 取消/失败', { name: e && e.name });
    S.starting = false;
    $('btnRecord').classList.remove('recording');
    $('recLabel').textContent = '开始录制';
    $('dockText').classList.remove('is-rec', 'is-paused');
    $('dockHint').innerHTML = '准备就绪 · 按 <kbd>Alt</kbd>+<kbd>R</kbd> 开始';
    const name = String(e.name || '');
    if (name.includes('NotAllowed') || name.includes('Abort')) toast('已取消：未选择录制范围', '');
    else toast('无法开始录制：' + (e.message || name), 'err');
    return;
  }
  S.displayStream = display;
  const dset = display.getVideoTracks()[0] ? display.getVideoTracks()[0].getSettings() : {};
  stage('display-ok', `${dset.width}x${dset.height}@${dset.frameRate}`, {
    audio: display.getAudioTracks().length, surface: dset.displaySurface
  });
  armWatchdog(22000);        // 采集已开始：22 秒内没进录制就判定卡死

  // 采集到系统声音了吗
  if (opts.sys && display.getAudioTracks().length === 0) {
    toast('没有抓到系统声音。若需要录制声音，请在共享窗口里勾选「同时分享系统音频」', '');
  }

  // 可选降采样
  if (opts.res) {
    const vt = display.getVideoTracks()[0];
    const st = vt.getSettings();
    const base = screenPixels();
    const target = targetPixels();
    if (st.height && target.h < st.height) {
      try { await vt.applyConstraints({ width: { max: target.w }, height: { max: target.h } }); } catch (_) {}
    }
  }

  // 麦克风
  stage('mic');
  let mic = null;
  if (opts.mic) mic = await openMic();

  stage('build-stream');
  const built = await buildStream(display, mic);
  rlog('info', 'build-stream', 'ok', { sources: built.sources, hasAudio: built.hasAudio });

  // 倒计时
  stage('countdown');
  if (opts.countdown) {
    $('countdown').classList.add('show');
    for (let i = 3; i >= 1; i--) {
      $('cdNum').textContent = i;
      $('cdNum').style.animation = 'none';
      void $('cdNum').offsetWidth;
      $('cdNum').style.animation = 'cdPop .62s cubic-bezier(.2,.9,.3,1) both';
      if (opts.sound) beep(760, 0.1, 0.045);
      await sleep(1000);
    }
    $('countdown').classList.remove('show');
  }

  // 倒计时结束 → 最小化窗口，录出来的画面里不带本程序
  if (opts.compact) {
    document.body.classList.add('compact');
    stage('minimize', '倒计时结束，最小化窗口');
    const t0 = Date.now();
    await api('/api/winmin', { action: 'minimize' })
      .then((r) => { if (!r.ok) rlog('warn', 'winmin', '最小化失败 code=' + r.code, { out: r.out }); })
      .catch((e) => rlog('warn', 'winmin', '最小化请求失败: ' + e.message));
    await sleep(Math.max(0, 260 - (Date.now() - t0)));   // 等窗口动画走完再开录
  }

  // 编码
  const vs = built.stream.getVideoTracks()[0].getSettings();
  const w = vs.width || screenPixels().w, h = vs.height || screenPixels().h;
  const prefer = pickCodec(w, h, built.hasAudio);
  const bitrate = calcBitrate();

  S.bytes = 0;
  S.blobs = [];
  S.upFailed = false;
  S.upChain = Promise.resolve();
  S.sessionId = null;
  S.sessionReady = null;
  stage('recorder', '创建编码器', { bitrate, prefer });

  // 首选 MP4/H.264，失败逐级降级到 WebM（WebM 会在结束后自动转 MP4）
  const mimeList = [];
  if (prefer) mimeList.push(prefer);
  ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].forEach((m) => {
    if (!mimeList.includes(m)) mimeList.push(m);
  });

  let rec = null, lastErr = null;
  for (const m of mimeList) {
    try {
      rec = new MediaRecorder(built.stream, {
        mimeType: m, videoBitsPerSecond: bitrate, audioBitsPerSecond: 192000
      });
      S.mime = m; S.ext = extOf(m);
      break;
    } catch (e) { rec = null; lastErr = e; }
  }
  if (!rec) {
    rlog('error', 'recorder', '所有编码格式都创建失败', { lastErr: lastErr && (lastErr.name + ': ' + lastErr.message) });
    toast('编码器初始化失败：' + ((lastErr && (lastErr.message || lastErr.name)) || '未知'), 'err');
    cleanupAll(); S.starting = false;
    $('btnRecord').classList.remove('recording');
    return;
  }
  rlog('info', 'recorder', S.mime, { ext: S.ext });
  if (S.ext !== 'mp4') toast('当前环境不支持直接写 MP4，将以 WebM 录制，结束后自动转成 MP4', '');

  // 先建落盘会话，再启动录制，避免首个分片早到
  S.sessionReady = api('/api/rec/start', { ext: '.' + S.ext })
    .then((sess) => { S.sessionId = sess.id; return sess.id; })
    .catch((e) => {
      S.upFailed = true;
      toast('本地录制服务不可用（' + e.message + '），结束后会整块保存', 'err');
      return null;
    });

  rec.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    enqueueChunk(ev.data);
  };
  rec.onerror = (ev) => toast('录制出错：' + ((ev.error && ev.error.message) || '未知'), 'err');
  rec.onstop = () => finishRecording();

  S.rec = rec;
  S.stream = built.stream;

  // 用户在共享提示条上点「停止共享」
  built.stream.getVideoTracks()[0].addEventListener('ended', () => {
    if (S.recording) stopRecording();
  });

  try {
    rec.start(1000);
  } catch (e) {
    toast('启动录制失败：' + (e.message || e.name), 'err');
    S.sessionReady.then((sid) => { if (sid) api('/api/rec/abort', { id: sid }).catch(() => {}); });
    cleanupAll(); S.starting = false;
    $('btnRecord').classList.remove('recording');
    return;
  }

  S.recording = true;
  S.starting = false;
  S.paused = false;
  S.pausedAcc = 0;
  S.t0 = Date.now();
  clearWatchdog();
  stage('recording', '已进入录制', { mime: S.mime, w, h });

  $('btnRecord').classList.add('recording');
  $('btnRecord').classList.remove('paused');
  $('btnRecord').title = '停止录制 (Alt+R)';
  $('recLabel').textContent = '停止并保存';
  $('dockText').classList.add('is-rec');
  $('dockText').classList.remove('is-paused');
  $('btnPause').disabled = false;
  $('btnPause').textContent = '暂停';
  $('btnCancel').disabled = false;
  $('liveStats').classList.add('on');
  $('stRes').textContent = `${w}×${h}`;
  $('dockHint').textContent = S.ext === 'mp4'
    ? '正在录制 · 输出 MP4（H.264）'
    : '正在录制 · 结束后自动转为 MP4';
  if (opts.compact) document.body.classList.add('compact');
  if (opts.sound) { beep(900, 0.12, 0.05); setTimeout(() => beep(1220, 0.14, 0.05), 130); }

  S.statTimer = setInterval(updateStats, 400);
  updateStats();
}

function enqueueChunk(blob) {
  S.bytes += blob.size;
  S.upChain = S.upChain.then(async () => {
    if (S.upFailed) { S.blobs.push(blob); return; }
    try {
      const sid = S.sessionReady ? await S.sessionReady : S.sessionId;
      if (!sid) throw new Error('no session');
      const r = await fetch(`/api/rec/chunk?id=${encodeURIComponent(sid)}`, {
        method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' }
      });
      if (!r.ok) throw new Error('chunk ' + r.status);
    } catch (_) {
      S.upFailed = true;
      S.blobs.push(blob);
    }
  });
}

function elapsedSec() {
  if (!S.t0) return 0;
  const paused = S.paused ? (Date.now() - S.pauseAt) : 0;
  return (Date.now() - S.t0 - S.pausedAcc - paused) / 1000;
}

function updateStats() {
  if (!S.recording && !S.paused) return;
  const el = elapsedSec();
  $('stTime').textContent = fmtTime(el);
  $('stSize').textContent = fmtSize(S.bytes);
  const mbps = el > 0.6 ? (S.bytes * 8 / el / 1e6) : 0;
  $('stRate').textContent = mbps ? mbps.toFixed(1) + ' Mbps' : '—';
  if ($('csTime')) $('csTime').textContent = fmtTime(el);
  if ($('csMeta')) {
    $('csMeta').textContent = [
      $('stRes').textContent,
      fmtSize(S.bytes),
      mbps ? mbps.toFixed(1) + ' Mbps' : '',
      S.paused ? '已暂停' : ''
    ].filter(Boolean).join(' · ');
  }
}

async function pauseToggle() {
  if (!S.rec || !S.recording) return;
  if (S.paused) {
    try { S.rec.resume(); } catch (_) {}
    S.pausedAcc += Date.now() - S.pauseAt;
    S.paused = false;
    $('btnPause').textContent = '暂停';
    $('btnRecord').classList.remove('paused');
    $('recLabel').textContent = '停止并保存';
    $('dockText').classList.remove('is-paused');
    $('dockHint').textContent = '已继续录制';
    if (opts.sound) beep(980, 0.1, 0.04);
  } else {
    try { S.rec.pause(); } catch (_) {}
    S.pauseAt = Date.now();
    S.paused = true;
    $('btnPause').textContent = '继续';
    $('btnRecord').classList.add('paused');
    $('recLabel').textContent = '已暂停';
    $('dockText').classList.add('is-paused');
    $('dockHint').textContent = '已暂停 · 时长与体积已冻结';
    if (opts.sound) beep(520, 0.12, 0.04);
  }
}

function stopRecording() {
  if (!S.recording && !S.paused) return;
  $('dockHint').textContent = '正在结束并写入磁盘…';
  $('btnPause').disabled = true;
  $('btnCancel').disabled = true;
  try { if (S.rec && S.rec.state !== 'inactive') S.rec.stop(); } catch (_) {}
  clearInterval(S.statTimer);
}

/* 浏览器端截帧生成缩略图（ffmpeg 不可用时的兜底，缺失时才写入） */
async function makeThumbClient(name) {
  try {
    const v = document.createElement('video');
    v.preload = 'auto';
    v.muted = true;
    v.playsInline = true;
    v.src = '/media/' + encodeURIComponent(name);
    const loaded = await new Promise((res) => {
      v.onloadeddata = () => res(true);
      v.onerror = () => res(false);
      setTimeout(() => res(false), 3000);
    });
    if (!loaded) return;
    const d = isFinite(v.duration) && v.duration > 0 ? v.duration : 2;
    v.currentTime = Math.min(1, d / 2);
    await new Promise((res) => { v.onseeked = () => res(); setTimeout(res, 1500); });
    const W = 480;
    const H = Math.max(1, Math.round(W * (v.videoHeight || 9) / (v.videoWidth || 16)));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    c.getContext('2d').drawImage(v, 0, 0, W, H);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    v.removeAttribute('src');
    if (!blob) return;
    const r = await fetch('/api/thumbput?name=' + encodeURIComponent(name), { method: 'POST', body: blob });
    rlog('info', 'thumb', '浏览器截帧上传', { name, ok: r.ok, bytes: blob.size });
  } catch (e) {
    rlog('info', 'thumb', '浏览器截帧失败: ' + (e.message || e.name), { name });
  }
}

async function finishRecording() {
  if (S.cancelled) { S.cancelled = false; return; }   // 用户主动放弃，不落盘
  stage('finish', '开始收尾');
  const dur = Math.round(elapsedSec());
  S.recording = false;
  S.paused = false;
  document.body.classList.remove('compact');

  const vs = S.stream && S.stream.getVideoTracks()[0] ? S.stream.getVideoTracks()[0].getSettings() : {};
  if (S.sessionReady) { try { await S.sessionReady; } catch (_) {} }
  const sessionId = S.sessionId;
  const recMime = S.mime || 'video/webm';
  const ext = S.ext;
  const failed = S.upFailed;
  const localBlobs = S.blobs.slice();

  releaseStreams();

  $('btnRecord').classList.remove('recording', 'paused');
  $('btnRecord').title = '开始录制 (Alt+R)';
  $('btnPause').disabled = true;
  $('btnCancel').disabled = true;
  $('btnPause').textContent = '暂停';
  $('liveStats').classList.remove('on');
  $('stTime').textContent = '00:00:00';
  $('stSize').textContent = '0 MB';
  $('stRate').textContent = '—';
  $('stRes').textContent = '—';

  await S.upChain.catch(() => {});

  if (!S.bytes) {
    if (sessionId) { try { await api('/api/rec/abort', { id: sessionId }); } catch (_) {} }
    toast('录制内容为空，已丢弃', '');
    resetDock();
    return;
  }

  $('dockHint').textContent = '正在导出…';
  let done;
  try {
    if (failed) {
      // 分片通道失效 → 整块补传
      await api('/api/rec/abort', { id: sessionId }).catch(() => {});
      const blob = new Blob(localBlobs, { type: recMime });
      const r = await fetch(`/api/save?ext=.${ext}`, { method: 'POST', body: blob });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || '保存失败');
      done = { file: j.file, exported: j.file, size: j.size };
    } else {
      done = await api('/api/rec/finish', {
        id: sessionId, duration: dur,
        width: vs.width || 0, height: vs.height || 0, fps: vs.frameRate || 0,
        export: true, fast: false, keepOriginal: false
      });
    }
  } catch (e) {
    rlog('error', 'finish', '导出失败: ' + e.message, { bytes: S.bytes, upFailed: S.upFailed });
    toast('导出失败：' + e.message, 'err');
    resetDock();
    return;
  }

  const finalName = done.exported || done.file;
  S.newName = finalName;

  if (done.exportError) toast('转 MP4 失败，已保留原始文件 ' + done.file, 'err');

  const kindTxt = done.exportError ? '（原始文件）' : '';
  toast(`已保存 ${finalName}${kindTxt} · ${fmtSize(done.size || 0)}`, 'ok', {
    fn: () => openPlayer(finalName, done)
  });

  resetDock();
  document.body.classList.remove('compact');
  api('/api/winmin', { action: 'restore' }).catch(() => {});   // 录完把窗口还原并置前
  await makeThumbClient(finalName);        // ffmpeg 生成失败时由浏览器补一张
  await loadLibrary(true);
  if (opts.reveal) api('/api/reveal', { file: finalName }).catch(() => {});
}

function resetDock() {
  $('dockHint').innerHTML = '准备就绪 · 按 <kbd>Alt</kbd>+<kbd>R</kbd> 开始';
  $('btnRecord').classList.remove('recording', 'paused');
  $('btnRecord').title = '开始录制 (Alt+R)';
  $('recLabel').textContent = '开始录制';
  $('dockText').classList.remove('is-rec', 'is-paused');
  $('btnPause').disabled = true;
  $('btnCancel').disabled = true;
  $('btnPause').textContent = '暂停';
  $('liveStats').classList.remove('on');
  $('stTime').textContent = '00:00:00';
  $('stSize').textContent = '0 MB';
  $('stRate').textContent = '—';
  $('stRes').textContent = '—';
  $('csTime').textContent = '00:00:00';
  $('csMeta').textContent = '—';
  S.sessionId = null;
  S.sessionReady = null;
  S.bytes = 0;
}

function releaseStreams() {
  if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; }
  if (S.displayStream) { S.displayStream.getTracks().forEach((t) => t.stop()); S.displayStream = null; }
  releaseMic();                                  // 先停电平表
  if (S.audioCtx && S.audioCtx.state !== 'closed') { try { S.audioCtx.close(); } catch (_) {} }
  S.audioCtx = null;
  S.analyser = null;                             // 关键：不复用已关闭上下文的分析器
  S.gainNode = null;
  S.rec = null;
}

function cleanupAll() { releaseStreams(); }

async function cancelRecording() {
  if (!S.recording && !S.paused) return;
  if (!confirm('放弃这次录制？已录制的片段会被删除。')) return;
  S.cancelled = true;
  try { if (S.rec && S.rec.state !== 'inactive') S.rec.stop(); } catch (_) {}
  clearInterval(S.statTimer);
  S.recording = false; S.paused = false;
  document.body.classList.remove('compact');
  api('/api/winmin', { action: 'restore' }).catch(() => {});
  releaseStreams();
  if (S.sessionId) await api('/api/rec/abort', { id: S.sessionId }).catch(() => {});
  S.bytes = 0;
  resetDock();
  $('btnPause').disabled = true;
  $('btnCancel').disabled = true;
  toast('已放弃本次录制', '');
}

/* ---------------- 录制中心 ---------------- */
async function loadLibrary(highlight) {
  let data;
  try { data = await api('/api/list'); } catch (e) {
    $('libBody').innerHTML = `<div class="empty"><b>无法读取录制目录</b><p>${e.message}</p></div>`;
    return;
  }
  S.records = data.items || [];
  $('libCount').textContent = S.records.length;
  renderLibrary();
}

function renderLibrary() {
  const box = $('libBody');  if (!S.records.length) {
    box.innerHTML = `<div class="empty">
      <div class="empty-art"><svg viewBox="0 0 32 32" fill="none">
        <rect x="3" y="6.5" width="26" height="19" rx="5" stroke="rgba(255,255,255,.3)" stroke-width="1.5"/>
        <circle cx="16" cy="16" r="4.4" stroke="#28b894" stroke-width="1.6"/>
        <circle cx="16" cy="16" r="1.6" fill="#4bf0bb"/></svg></div>
      <b>还没有录制文件</b>
      <p>点下面的按钮开始第一次录制。<br>成品会自动存到 ${esc(S.cfg.outDir || '保存目录')}。</p>
      <button class="btn-accent empty-cta" id="btnEmptyRec">开始第一次录制</button>
    </div>`;
    const cta = $('btnEmptyRec');
    if (cta) cta.addEventListener('click', () => beginRecording());
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'lib-grid';
  S.records.forEach((r, i) => grid.appendChild(cardEl(r, i)));
  box.innerHTML = '';
  box.appendChild(grid);

  // 缺缩略图的历史录制：由浏览器补截一帧（不依赖 ffmpeg）
  const missing = S.records.filter((r) => !r.hasThumb && !S.thumbTried.has(r.name)).slice(0, 4);
  if (missing.length) {
    (async () => {
      for (const r of missing) {
        S.thumbTried.add(r.name);
        await makeThumbClient(r.name);
      }
      const again = await api('/api/list').catch(() => null);
      if (again && again.items && again.items.some((x) => x.hasThumb && S.thumbTried.has(x.name))) {
        S.records = again.items;
        renderLibrary();
      }
    })();
  }
}

function cardEl(r, idx) {
  const el = document.createElement('div');
  el.className = 'card' + (r.name === S.newName ? ' new' : '');
  el.style.animationDelay = Math.min(idx * 28, 320) + 'ms';
  const thumb = r.hasThumb
    ? `<img src="/thumb/${encodeURIComponent(r.name)}" alt="" loading="lazy">`
    : `<div class="ph"><svg viewBox="0 0 24 24" fill="none"><rect x="2.4" y="4.6" width="19.2" height="14.8" rx="3.4" stroke="currentColor" stroke-width="1.4"/><path d="M9.8 9.6l5 2.4-5 2.4V9.6z" fill="currentColor" opacity=".55"/></svg></div>`;
  el.innerHTML = `
    <div class="thumb" data-play="1">
      ${thumb}
      <span class="fmt-badge ${r.ext}">${r.ext}</span>
      ${r.name === S.newName ? '<span class="new-flag">最新</span>' : ''}
      <span class="dur-badge">${fmtDur(r.duration)}</span>
      <div class="play-mask"><div class="pm-btn"><svg viewBox="0 0 16 16" fill="#04120e"><path d="M4.4 2.9l8.4 5.1-8.4 5.1V2.9z"/></svg></div></div>
    </div>
    <div class="card-body">
      <div class="card-name" title="${esc(r.name)}">${esc(r.name)}</div>
      <div class="card-meta">
        ${r.width ? `<span>${r.width}×${r.height}</span><i class="sep"></i>` : ''}
        <span>${fmtSize(r.size)}</span><i class="sep"></i>
        <span>${new Date(r.mtime).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
      </div>
      <div class="card-acts">
        <button data-act="reveal">定位</button>
        <button data-act="rename">改名</button>
        <button data-act="trash" class="danger">删除</button>
      </div>
    </div>`;
  el.querySelector('[data-play]').addEventListener('click', () => openPlayer(r.name, r));
  el.querySelectorAll('[data-act]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = b.dataset.act;
      if (act === 'reveal') api('/api/reveal', { file: r.name }).catch((er) => toast(er.message, 'err'));
      else if (act === 'rename') {
        const next = prompt('新的文件名（不含扩展名）', r.name.replace(/\.[^.]+$/, ''));
        if (next === null) return;
        api('/api/rename', { file: r.name, name: next.trim() })
          .then((j) => { toast('已重命名为 ' + j.file, 'ok'); loadLibrary(); })
          .catch((er) => toast('改名失败：' + er.message, 'err'));
      } else if (act === 'trash') {
        if (!confirm(`把「${r.name}」移到回收站文件夹？\n（位于 ${S.cfg.outDir || '输出目录'}\\.回收站，可手动恢复）`)) return;
        api('/api/trash', { file: r.name })
          .then(() => { toast('已移到回收站文件夹', 'ok'); loadLibrary(); })
          .catch((er) => toast('删除失败：' + er.message, 'err'));
      }
    });
  });
  return el;
}

function openPlayer(name, info) {
  S.selFile = name;
  $('mdName').textContent = name;
  const i = info || S.records.find((x) => x.name === name) || {};
  $('mdMeta').textContent = [
    fmtSize(i.size || 0),
    i.width ? `${i.width}×${i.height}` : '',
    i.duration ? fmtDur(i.duration) : '',
    i.fps ? i.fps + ' fps' : ''
  ].filter(Boolean).join(' · ');
  const v = $('mdVideo');
  v.src = '/media/' + encodeURIComponent(name);
  $('modal').classList.add('show');
  v.play().catch(() => {});
}

function closePlayer() {
  const v = $('mdVideo');
  v.pause(); v.removeAttribute('src'); v.load();
  $('modal').classList.remove('show');
}

/* ---------------- 选择保存位置 ---------------- */
const PICK = { path: '', parent: null };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function openDirPicker() {
  $('dirModal').classList.add('show');
  $('dirNewName').value = '';
  $('dirPicked').textContent = '读取中…';
  await loadDir(S.cfg.outDir || '');
}

async function loadDir(p) {
  let d;
  try {
    d = await api('/api/fs' + (p ? '?path=' + encodeURIComponent(p) : ''));
  } catch (e) {
    toast('打开失败：' + e.message, 'err');
    return;
  }
  PICK.path = d.path;
  PICK.parent = d.parent;
  $('dirPath').textContent = d.path;
  $('dirPath').title = d.path;
  $('dirPicked').textContent = '已选：' + d.path;
  $('dirFree').textContent = d.disk ? `可用 ${(d.disk.free / 1024 ** 3).toFixed(0)} GB` : '';
  $('dirUp').disabled = !d.parent;

  const dr = $('dirDrives');
  dr.innerHTML = '';
  (d.drives || []).forEach((dl) => {
    const b = document.createElement('button');
    b.className = 'chip' + (d.path.toUpperCase().startsWith(dl.toUpperCase()) ? ' on' : '');
    b.textContent = dl;
    b.addEventListener('click', () => loadDir(dl + '\\'));
    dr.appendChild(b);
  });

  const list = $('dirList');
  list.innerHTML = '';
  if (!d.entries.length) list.innerHTML = '<div class="dir-empty">这个文件夹里没有子文件夹</div>';
  d.entries.forEach((full) => {
    const name = full.split('\\').pop();
    const row = document.createElement('div');
    row.className = 'dir-row';
    row.innerHTML = '<svg viewBox="0 0 20 20" fill="none"><path d="M2.5 6.2A2 2 0 014.5 4.2h2.6l1.4 1.7h5A2 2 0 0115.5 7.9v5.9a2 2 0 01-2 2H4.5a2 2 0 01-2-2V6.2z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span>' + esc(name) + '</span>';
    row.addEventListener('click', () => loadDir(full));
    list.appendChild(row);
  });
  list.scrollTop = 0;
}

async function makeFolder() {
  const name = $('dirNewName').value.trim();
  if (!name) return toast('先输入文件夹名称', '');
  try {
    const r = await api('/api/mkdir', { parent: PICK.path, name });
    $('dirNewName').value = '';
    toast('已新建 ' + r.path, 'ok');
    await loadDir(r.path);
  } catch (e) { toast(e.message, 'err'); }
}

async function commitDir() {
  try {
    const j = await api('/api/setdir', { dir: PICK.path });
    S.cfg.outDir = j.dir;
    S.cfg.disk = j.disk;
    renderDirInfo(j.dir, j.disk);
    $('dirModal').classList.remove('show');
    toast('保存位置已改为 ' + j.dir, 'ok');
    await loadLibrary();
  } catch (e) { toast('设置失败：' + e.message, 'err'); }
}

/* 保存位置展示 */
function renderDirInfo(dir, disk) {
  if (!$('savePath')) return;
  $('savePath').textContent = dir || '—';
  $('savePath').title = dir || '';
  if (!disk) { $('diskHint').textContent = ''; return; }
  const free = disk.free / 1024 ** 3;
  const total = disk.total / 1024 ** 3;
  const tight = free < 5;
  $('diskHint').innerHTML = `可用 <b class="${tight ? 'bad' : 'ok'}">${free.toFixed(0)}</b> / ${total.toFixed(0)} GB` +
    (tight ? ' · 空间不足' : '');
}

/* ---------------- 诊断报告 ---------------- */
async function collectDiag() {
  const L = [];
  const dpr = window.devicePixelRatio || 1;
  L.push('=== 录屏工坊 诊断报告 ===');
  L.push('时间: ' + new Date().toLocaleString('zh-CN'));
  L.push('UA: ' + navigator.userAgent);
  L.push('安全上下文: ' + window.isSecureContext + ' | 视口 ' + innerWidth + 'x' + innerHeight + ' @dpr' + dpr);
  L.push('屏幕: ' + screen.width + 'x' + screen.height + ' → 采集目标 ' + screenPixels().w + 'x' + screenPixels().h);
  L.push('');
  L.push('[运行状态]');
  L.push('  starting=' + S.starting + ' recording=' + S.recording + ' paused=' + S.paused + ' stage=' + S.stage);
  L.push('  bytes=' + S.bytes + ' mime=' + (S.mime || '-') + ' ext=' + S.ext +
    ' session=' + (S.sessionId || '-') + ' upFailed=' + S.upFailed);
  L.push('  录制器=' + (S.rec ? S.rec.state : 'none') +
    ' 麦克风流=' + (S.micStream ? 'active' : 'none') + ' micReady=' + S.micReady);
  L.push('  音频上下文=' + (S.audioCtx ? S.audioCtx.state + ' @' + S.audioCtx.sampleRate : 'none') +
    ' analyser=' + (S.analyser ? 'yes' : 'no'));
  try {
    L.push('  麦克风设备=' + ($('selMic').selectedOptions[0] ? $('selMic').selectedOptions[0].textContent : '-'));
  } catch (_) {}
  try {
    const p = await navigator.permissions.query({ name: 'microphone' });
    L.push('  麦克风权限=' + p.state);
  } catch (_) { L.push('  麦克风权限=查询失败'); }
  L.push('');
  L.push('[编码能力]');
  const tp = targetPixels();
  L.push('  首选=' + (pickCodec(tp.w, tp.h, true) || '无'));
  ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].forEach((m) => {
    let ok = false; try { ok = MediaRecorder.isTypeSupported(m); } catch (_) {}
    L.push('  ' + m + ' → ' + ok);
  });
  L.push('');
  L.push('[服务]');
  try {
    const c = await api('/api/config');
    L.push('  OK ffmpeg=' + c.ffmpeg + ' 实际可执行=' + c.ffmpegOk + ' 保存目录=' + c.outDir);
  } catch (e) { L.push('  连接失败: ' + e.message); }
  try {
    const d = await navigator.mediaDevices.enumerateDevices();
    L.push('  音频输入设备=' + d.filter((x) => x.kind === 'audioinput').length + ' 个');
  } catch (_) {}
  L.push('');
  L.push('[最近日志]');
  try {
    const j = await api('/api/log');
    const tail = String(j.log || '').trim().split('\n').slice(-20);
    L.push(tail.length ? tail.join('\n') : '  (空)');
  } catch (e) { L.push('  读取失败: ' + e.message); }
  return L.join('\n');
}

async function openDiag() {
  $('diagModal').classList.add('show');
  $('diagPre').textContent = '正在收集…';
  const txt = await collectDiag();
  $('diagPre').textContent = txt;
  $('diagPre').dataset.raw = txt;
}

/* 采集范围的引导文案（按钮名随「系统声音」开关变化） */
function renderSourceHint(v) {
  const share = '「' + (opts.sys ? '带音频分享' : '分享') + '」';
  const map = {
    monitor: ['整屏', `弹窗里先<b class="hl">点屏幕缩略图</b>，再点「${share}」。`],
    window: ['窗口', `弹窗里切到「窗口」，<b class="hl">点目标应用</b>，再点「${share}」。`],
    browser: ['标签页', `弹窗里选「标签页」，<b class="hl">点目标网页</b>，再点「${share}」。`]
  }[v] || [];
  if (!$('srcTag')) return;
  $('srcTag').textContent = map[0] || '整屏';
  $('sourceHint').innerHTML = map[1] || '';
  const sh = $('sysHint');
  if (sh) sh.style.display = v === 'browser' ? 'none' : '';
}

/* ---------------- 绑定 UI ---------------- */
function bindUI() {
  bindSeg('segSource', 'source', null, renderSourceHint);
  bindSeg('segRes', 'res', Number);
  bindSeg('segFps', 'fps', Number);
  bindSeg('segBitrate', 'bitrate');

  const syncSwitches = () => {
    $('swMic').checked = opts.mic;
    $('swSys').checked = opts.sys;
    $('swCountdown').checked = opts.countdown;
    $('swCompact').checked = opts.compact;
    $('swReveal').checked = opts.reveal;
    $('swSound').checked = opts.sound;
    $('rgGain').value = opts.gain;
    $('gainTxt').textContent = opts.gain + '%';
  };
  syncSwitches();

  $('swMic').addEventListener('change', (e) => {
    opts.mic = e.target.checked; saveOpts();
    if (!opts.mic) { releaseMic(); S.micReady = false; }
    else openMic();
  });
  $('swSys').addEventListener('change', (e) => {
    opts.sys = e.target.checked; saveOpts();
    renderSourceHint(opts.source);
  });
  $('swCountdown').addEventListener('change', (e) => { opts.countdown = e.target.checked; saveOpts(); });
  $('swCompact').addEventListener('change', (e) => { opts.compact = e.target.checked; saveOpts(); });
  $('swReveal').addEventListener('change', (e) => { opts.reveal = e.target.checked; saveOpts(); });
  $('swSound').addEventListener('change', (e) => { opts.sound = e.target.checked; saveOpts(); });

  $('rgGain').addEventListener('input', (e) => {
    opts.gain = Number(e.target.value);
    $('gainTxt').textContent = opts.gain + '%';
    if (S.gainNode) S.gainNode.gain.value = opts.gain / 100;
    saveOpts();
  });

  $('selMic').addEventListener('change', (e) => {
    opts.micId = e.target.value; saveOpts();
    if (S.micReady) { releaseMic(); S.micReady = false; }
    if (opts.mic) openMic();
  });

  $('btnMicTest').addEventListener('click', async () => {
    if (S.micReady) { releaseMic(); S.micReady = false; toast('已停止试音', ''); return; }
    toast('试音中，请对着麦克风说话…', '');
    await openMic(true);
  });

  $('btnRecord').addEventListener('click', () => {
    if (S.recording || S.paused) stopRecording();
    else beginRecording();
  });
  $('btnPause').addEventListener('click', pauseToggle);
  $('btnCancel').addEventListener('click', cancelRecording);
  $('btnExpand').addEventListener('click', () => {
    document.body.classList.remove('compact');
    opts.compact = false;
    $('swCompact').checked = false;
    saveOpts();
    toast('已展开面板（本次及以后都不再自动收起）', '');
  });

  $('btnFolder').addEventListener('click', () => openFolder());
  $('btnFolder2').addEventListener('click', () => openFolder());
  $('btnChangeDir').addEventListener('click', () => openDirPicker());
  $('dirClose').addEventListener('click', () => $('dirModal').classList.remove('show'));
  $('dirCancel').addEventListener('click', () => $('dirModal').classList.remove('show'));
  $('dirModal').addEventListener('click', (e) => { if (e.target.id === 'dirModal') $('dirModal').classList.remove('show'); });
  $('dirUp').addEventListener('click', () => { if (PICK.parent) loadDir(PICK.parent); });
  $('dirMkdir').addEventListener('click', makeFolder);
  $('dirNewName').addEventListener('keydown', (e) => { if (e.key === 'Enter') makeFolder(); });
  $('dirConfirm').addEventListener('click', commitDir);
  $('btnReload').addEventListener('click', () => { loadLibrary(); toast('列表已刷新', ''); });
  $('btnKeys').addEventListener('click', () => $('keysModal').classList.add('show'));
  $('keysClose').addEventListener('click', () => $('keysModal').classList.remove('show'));

  /* 诊断 */
  $('btnDiag').addEventListener('click', () => openDiag());
  $('diagClose').addEventListener('click', () => $('diagModal').classList.remove('show'));
  $('diagModal').addEventListener('click', (e) => { if (e.target.id === 'diagModal') $('diagModal').classList.remove('show'); });
  $('diagCopy').addEventListener('click', async () => {
    const txt = $('diagPre').dataset.raw || $('diagPre').textContent;
    try {
      await navigator.clipboard.writeText(txt);
      toast('诊断报告已复制，直接粘贴发我', 'ok');
    } catch (_) {
      const r = document.createRange();
      r.selectNodeContents($('diagPre'));
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(r);
      toast('已选中全部文本，按 Ctrl+C 复制', '');
    }
  });
  $('diagLogDir').addEventListener('click', () => api('/api/openfolder', { dir: 'logs' }).catch((e) => toast(e.message, 'err')));
  $('diagReset').addEventListener('click', () => { forceReset(false); $('diagModal').classList.remove('show'); });

  $('mdClose').addEventListener('click', closePlayer);
  $('mdReveal').addEventListener('click', () => api('/api/reveal', { file: S.selFile }).catch((e) => toast(e.message, 'err')));
  $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closePlayer(); });
  $('keysModal').addEventListener('click', (e) => { if (e.target.id === 'keysModal') $('keysModal').classList.remove('show'); });

  document.addEventListener('keydown', (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'r') { e.preventDefault(); if (S.recording || S.paused) stopRecording(); else beginRecording(); }
      else if (k === 'p') { e.preventDefault(); pauseToggle(); }
      else if (k === 'm') { e.preventDefault(); $('swMic').click(); }
      else if (k === 'd') { e.preventDefault(); openFolder(); }
    }
    if (e.key === 'Escape') { closePlayer(); $('keysModal').classList.remove('show'); $('diagModal').classList.remove('show'); $('dirModal').classList.remove('show'); }
  });

  window.addEventListener('beforeunload', (e) => {
    if (S.recording || S.paused) {
      e.preventDefault();
      e.returnValue = '正在录制中，离开会中断录制。';
    }
  });
}

function openFolder() {
  api('/api/openfolder', {}).then((j) => toast('已打开 ' + (j.dir || '保存目录'), '')).catch((e) => toast(e.message, 'err'));
}

/* ---------------- 启动 ---------------- */
const step = (s) => { window.__step = s; try { document.body.dataset.step = s; } catch (_) {} };

window.addEventListener('error', (e) => {
  console.error('[app]', e.message, e.filename, e.lineno);
  rlog('error', 'window.onerror', e.message || 'unknown', { file: e.filename, line: e.lineno });
  toast('界面脚本异常：' + (e.message || '未知错误'), 'err');
});
window.addEventListener('unhandledrejection', (e) => {
  const m = (e.reason && (e.reason.message || e.reason)) || 'unknown';
  console.error('[app] promise', m);
  rlog('error', 'unhandledrejection', String(m), { stage: S.stage });
  toast('内部异常：' + String(m).slice(0, 120), 'err');
});

async function boot() {
  step('loadOpts');
  loadOpts();  bindUI();
  renderSourceHint(opts.source);
  updateEstimate();

  try {
    step('config');
    const cfg = await api('/api/config');
    // 页面是旧缓存（例如浏览器会话恢复出来的）→ 自动刷新到最新版本
    const mine = (document.querySelector('meta[name="app-build"]') || {}).content || '';
    if (cfg.build && mine && cfg.build !== mine) {
      rlog('info', 'stale-build', '页面版本过期，自动刷新', { page: mine, server: cfg.build });
      location.reload();
      return;
    }
    S.cfg = cfg;
    renderDirInfo(cfg.outDir, cfg.disk);
    const pill = $('enginePill');
    pill.classList.add('ok');
    $('engineTxt').textContent = !cfg.ffmpeg ? '引擎就绪（无 ffmpeg）'
      : cfg.ffmpegOk === false ? '引擎就绪（转码降级）' : '引擎就绪';
    pill.title = '保存目录：' + cfg.outDir;
    if (!cfg.ffmpeg || cfg.ffmpegOk === false) {
      pill.classList.remove('ok'); pill.classList.add('warn');
    }
  } catch (e) {
    $('enginePill').classList.add('warn');
    $('engineTxt').textContent = '服务未连接';
    toast('连接本地服务失败，请通过启动脚本打开本程序', 'err');
  }

  // 若已授权麦克风则直接点亮电平（失败不影响主流程）
  try {
    step('perm');
    if (navigator.permissions && navigator.permissions.query) {
      const p = await Promise.race([
        navigator.permissions.query({ name: 'microphone' }),
        new Promise((r) => setTimeout(() => r({ state: 'prompt' }), 600))
      ]);
      if (p.state === 'granted' && opts.mic) await openMic();
    }
  } catch (_) {}

  step('mics');
  await listMics().catch(() => {});
  step('library');
  await loadLibrary().catch((e) => toast('读取录制列表失败：' + e.message, 'err'));
  step('ready');
  rlog('info', 'boot', '界面就绪', {
    dpr: window.devicePixelRatio,
    mp4: (() => { try { return MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.640028,mp4a.40.2'); } catch (_) { return false; } })()
  });

  // 支持直接拖动视频文件进来转 MP4
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    if (!/\.(webm|mkv|mov|mp4)$/i.test(f.name)) return toast('只支持视频文件', 'err');
    const r = await fetch('/api/save?ext=.' + f.name.split('.').pop().toLowerCase(), { method: 'POST', body: f });
    const j = await r.json();
    if (j.ok) { toast('已导入 ' + j.file, 'ok'); loadLibrary(); }
    else toast('导入失败：' + j.error, 'err');
  });

  setInterval(() => { if (!S.recording && !S.paused) loadLibrary(); }, 20000);
}

document.addEventListener('DOMContentLoaded', boot);
