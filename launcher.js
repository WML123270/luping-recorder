/**
 * 录屏工坊 · 启动器
 * 1) 若本地服务未运行则后台拉起（隐藏窗口）
 * 2) 用 Chrome / Edge 的独立 App 窗口打开界面（无地址栏，像原生软件）
 * 3) 关闭窗口后自动回收后台服务
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.REC_PORT || 17832);
const URL_ = `http://127.0.0.1:${PORT}/`;
const LOG_DIR = path.join(ROOT, 'logs');
const DATA_DIR = path.join(process.env.LOCALAPPDATA || ROOT, 'LupingRecorder');
const PROFILE_DIR = path.join(DATA_DIR, 'profile');
const LOCK_FILE = path.join(DATA_DIR, 'running.json');

try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) {}
try { fs.mkdirSync(PROFILE_DIR, { recursive: true }); } catch (_) {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[${new Date().toLocaleString('zh-CN')}] ${msg}\n`;
  try { fs.appendFileSync(path.join(LOG_DIR, 'launcher.log'), line, 'utf8'); } catch (_) {}
}

function probe() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/config', timeout: 900 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 4096) body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function localServerBuild() {
  try { return String(Math.round(fs.statSync(path.join(ROOT, 'server.js')).mtimeMs)); } catch (_) { return '0'; }
}

async function waitReady(tries) {
  for (let i = 0; i < (tries || 50); i++) {
    await sleep(180);
    const info = await probe();
    if (info && info.ok) return info;
  }
  return null;
}

async function ensureServer() {
  const info = await probe();
  const want = localServerBuild();
  // 已在运行且代码没变 → 复用
  if (info && info.fmt === 'screen-studio' && info.srvBuild === want) {
    log('复用运行中的服务');
    return { child: null, reused: true };
  }
  // 在运行但后端代码已更新 → 换掉旧进程，避免跑旧逻辑（录制中则不动，免得毁掉正在写的文件）
  if (info && info.fmt === 'screen-studio' && info.pid) {
    if (info.active > 0) {
      log(`检测到正在录制（${info.active} 个会话），保持旧服务进程不重启`);
      return { child: null, reused: true };
    }
    log(`后端代码已更新（${info.srvBuild} → ${want}），重启服务进程 ${info.pid}`);
    try { process.kill(info.pid); } catch (_) {}
    await sleep(700);
  } else if (info) {
    log('端口被其他程序占用（非本程序），仍尝试启动窗口');
  }

  // 普通子进程（不 detached）+ 管道转日志：
  // detached + 继承文件句柄的进程在部分环境下会无法再创建子进程（ffmpeg 转码/缩略图会失败）
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    windowsHide: true,
    env: Object.assign({}, process.env, { REC_PORT: String(PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logStream = fs.createWriteStream(path.join(LOG_DIR, 'server.log'), { flags: 'a' });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  const ready = await waitReady(50);
  return { child, reused: false, failed: !ready };
}

function findBrowser() {
  const cands = [
    path.join(process.env['PROGRAMFILES'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env['PROGRAMFILES'] || '', 'Microsoft/Edge/Application/msedge.exe')
  ];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}

async function main() {
  log(`启动，端口 ${PORT}`);
  const { child, reused, failed } = await ensureServer();
  if (failed) log('服务在超时内未就绪，仍尝试打开窗口');

  const browser = findBrowser();
  if (!browser) {
    log('未找到 Chrome/Edge');
    spawn('mshta', ['javascript:alert("未找到 Chrome 或 Edge 浏览器，请安装其中一个后再启动。");close()'], { windowsHide: true, detached: true }).unref();
    return;
  }

  const inUse = fs.existsSync(path.join(PROFILE_DIR, 'SingletonLock'));
  const args = [
    `--app=${URL_}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--window-size=1200,800',
    '--window-position=120,80',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=TranslateUI,MediaRouter',
    '--autoplay-policy=no-user-gesture-required'
  ];

  log(`浏览器：${browser}，复用实例：${inUse}`);
  const cp = spawn(browser, args, { detached: true, stdio: 'ignore' });
  cp.unref();

  if (inUse) {
    // 已有窗口在跑，本实例只负责把界面唤到前台
    await sleep(1500);
    return;
  }

  // 窗口关闭 → 回收后台服务
  cp.on('exit', async () => {
    log('应用窗口已关闭，回收服务');
    await sleep(400);
    if (child && !reused) {
      try { process.kill(child.pid); } catch (_) {}
    }
    try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
    process.exit(0);
  });

  try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port: PORT, at: Date.now() }), 'utf8'); } catch (_) {}
}

main().catch((e) => { log('启动失败：' + (e && e.stack || e)); });
