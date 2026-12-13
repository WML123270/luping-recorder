/* 以“完全隐藏、脱离控制台”的方式拉起 launcher.js
   供 launch.bat 调用，避免命令行内联脚本的引号问题 */
'use strict';
const { spawn } = require('child_process');
const path = require('path');

spawn(process.execPath, [path.join(__dirname, 'launcher.js')], {
  cwd: __dirname,
  detached: true,
  stdio: 'ignore',
  windowsHide: true
}).unref();
