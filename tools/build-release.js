#!/usr/bin/env node
/* 构建免安装绿色版：把运行时与程序打成一个「解压双击即用」的目录，再压成 zip
 *
 * 用法：
 *   node tools/build-release.js                 # 版本号取下方常量
 *   node tools/build-release.js 1.0.1           # 临时指定版本号
 *
 * 依赖：
 *   - Node 运行时：默认用执行本脚本的那个 node.exe（process.execPath），
 *     也可用环境变量 NODE_EXE 指定其它版本
 *   - ffmpeg：默认 <repo>/bin/ffmpeg.exe，可用环境变量 FFMPEG 指定
 *
 * 说明：使用说明.txt 是包内说明的唯一来源（本仓库根目录），本脚本只负责复制，
 *      不再内联生成，避免「改了文案但包里还是旧的」。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = process.argv[2] || '1.0.0';
const NAME = `luping-recorder-${VERSION}-win64`;
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, NAME);
const ZIP = path.join(DIST, `${NAME}.zip`);

const NODE_EXE = process.env.NODE_EXE || process.execPath;
const FFMPEG = process.env.FFMPEG || path.join(ROOT, 'bin', 'ffmpeg.exe');

const FILES = ['launch.bat', 'start-hidden.js', 'launcher.js', 'server.js', 'winmin.ps1', 'app.ico', 'LICENSE', '使用说明.txt'];
const PUBLIC = ['index.html', 'app.js', 'style.css'];
// 这些是运行时产物，绝不能进包（config.json 里还存着绝对路径）
const RUNTIME_JUNK = ['logs', '.cache', 'config.json'];

function mustExist(p, what) {
  if (!fs.existsSync(p)) {
    console.error(`✗ 缺少${what}：${p}`);
    console.error(`  可用环境变量指定路径，或用 tools/get-ffmpeg.ps1 先下载 ffmpeg。`);
    process.exit(1);
  }
}

function cp(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function dirSize(p) {
  let total = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    total += e.isDirectory() ? dirSize(f) : fs.statSync(f).size;
  }
  return total;
}

mustExist(NODE_EXE, ' Node 运行时');
mustExist(FFMPEG, ' ffmpeg');

// 重建输出目录
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const f of FILES) {
  const src = path.join(ROOT, f);
  mustExist(src, `源文件 ${f}`);
  cp(src, path.join(OUT, f));
}
for (const f of PUBLIC) {
  const src = path.join(ROOT, 'public', f);
  mustExist(src, `前端文件 public/${f}`);
  cp(src, path.join(OUT, 'public', f));
}

cp(NODE_EXE, path.join(OUT, 'runtime', 'node.exe'));
cp(FFMPEG, path.join(OUT, 'bin', 'ffmpeg.exe'));

// 兜底清理（防有人先在输出目录里跑过服务）
for (const junk of RUNTIME_JUNK) {
  fs.rmSync(path.join(OUT, junk), { recursive: true, force: true });
}

// 打包：优先用 Windows 自带的 bsdtar（System32\tar.exe）
// 不用 PATH 里的 tar —— Git Bash 的 GNU tar 会把 "C:\..." 当成远程主机，且 -a 行为不同
fs.rmSync(ZIP, { force: true });
const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const TAR = fs.existsSync(sysTar) ? sysTar : 'tar';
const r = spawnSync(TAR, ['-a', '-c', '-f', `${NAME}.zip`, NAME], { cwd: DIST, stdio: 'inherit' });
if (r.status !== 0) {
  console.error(`✗ 打包失败（tar: ${TAR}）`);
  process.exit(1);
}

const files = [];
(function walk(p, rel) {
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    const r2 = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(f, r2);
    else files.push(r2);
  }
})(OUT, '');

console.log(`\n✓ 目录：${OUT}`);
console.log(`  文件：${files.length} 个，${(dirSize(OUT) / 1024 / 1024).toFixed(1)} MB`);
console.log(`✓ 压缩包：${ZIP}（${(fs.statSync(ZIP).size / 1024 / 1024).toFixed(1)} MB）`);
console.log(`\n发布：gh release create v${VERSION} "${ZIP}" --title "v${VERSION}" --notes-file <说明.md>`);
