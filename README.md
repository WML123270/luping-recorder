# 录屏工坊 · Luping Recorder

> 纯本地的 Windows 高清录屏工具。浏览器负责采集，本地服务负责落盘——**不联网、不上传、不留后台上传进程**。

![License](https://img.shields.io/badge/license-MIT-2fd3a5) ![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-4b8bf5) ![Local only](https://img.shields.io/badge/cloud-none-8a7ef5) ![Dependencies](https://img.shields.io/badge/npm%20deps-0-f6b545)

![主界面](docs/screenshot-main.png)

---

## 为什么做这个

市面上的录屏工具大多两条路：要么把视频传上云（隐私和带宽都交给别人），要么装驱动、装虚拟摄像头、装一堆后台服务。

这个项目只做三件事：**录得清、存得稳、不上传**。

- 采集走浏览器原生的 `getDisplayMedia` + `MediaRecorder`，直接输出 H.264 MP4，不装任何驱动
- 视频分片直写磁盘，内存占用恒定，异常中断最多丢 1 秒
- 全程只监听 `127.0.0.1`，没有账号、没有云、没有埋点

## 特性

| | |
|---|---|
| **画质** | 原始分辨率 / 1080p / 2K / 4K，30 与 60 fps，三档码率（标准·高清·极清），实时估算体积 |
| **声音** | 系统声音 + 麦克风混音，电平表、增益、试音；设备可切换 |
| **操作** | 3 秒倒计时、暂停/继续、放弃；`Alt+R` 录制、`Alt+P` 暂停、`Alt+M` 静音、`Alt+D` 开目录 |
| **不挡屏幕** | 勾选「倒计时后最小化窗口」，数完 3 个数窗口自动缩进任务栏，录出来的画面里没有本程序 |
| **落盘** | 默认放非系统盘（D → E → F → G 自动探测可写），可用内置文件夹选择器随时换盘 |
| **录制中心** | 缩略图、时长、体积、分辨率；定位 / 改名 / 删除（删除进 `.回收站`，可找回） |
| **零依赖** | 服务端只用 Node 内置模块，不装任何 npm 包 |

## 下载（免安装绿色版）

不想装环境就直接用这个：[**Releases 下载 luping-recorder-1.0.0-win64.zip**](https://github.com/WML123270/luping-recorder/releases/latest)

解压后双击 `launch.bat` 即可运行。包内已内置：

- Node.js 22 运行时（`runtime/node.exe`）
- ffmpeg 6.0（`bin/ffmpeg.exe`）

约 160 MB，不需要安装 Node.js，也不需要单独配 ffmpeg。

> 第一次点录制时，系统弹窗里要**先点一下屏幕缩略图**，确认按钮才会亮——这是浏览器的安全限制。

> ⚠️ **首次运行会被 Windows SmartScreen 拦**（程序未购买代码签名证书，不是病毒）：
> 弹窗里先点 **「更多信息」**，再点 **「仍要运行」**，之后不再提示。详细说明见 [Release 页](https://github.com/WML123270/luping-recorder/releases/latest)。

## 环境要求

源码运行需要：

- **Windows 10 / 11**（窗口最小化能力依赖 Win32 API）
- **Chrome 或 Edge**（需要浏览器支持 `video/mp4;codecs=avc1` 录制；不支持时会退回 WebM）
- **Node.js 18+**（用到了 `fs.statfsSync`，建议 20 LTS 以上）
- **ffmpeg 可选**：用于 WebM → MP4 转码与缩略图兜底。没有它也能正常录制与使用

## 从源码运行

```text
1. 装 Node.js 18+            https://nodejs.org
2. （可选）下载 ffmpeg        powershell -ExecutionPolicy Bypass -File tools/get-ffmpeg.ps1
3. 双击 launch.bat
```

首次启动会打开一个独立的应用窗口。点圆钮 → 在系统弹窗里**先点一下屏幕缩略图** →
再点「带音频分享」→ 倒计时结束开始录制。

> 浏览器会弹「是否共享音频」的提示，这是 Chrome 的安全限制，必须手动确认一次。

## 目录结构

```text
luping-recorder/
├── launch.bat            双击入口：隐藏启动 → 拉起服务与窗口
├── start-hidden.js       以隐藏方式启动 launcher（不弹黑框）
├── launcher.js           找浏览器、起服务、开应用窗口、窗口关闭后回收
├── server.js             本地 HTTP 服务（零依赖）：录制写入、列表、目录、窗口控制
├── winmin.ps1            常驻窗口助手：按标题精确定位并最小化/还原窗口
├── 使用说明.txt          随包分发的使用说明（绿色版包内的唯一来源）
├── tools/get-ffmpeg.ps1  下载 ffmpeg 到 bin/
├── tools/build-release.js 构建免安装绿色版（复制运行时 → 打包 zip）
├── public/               前端：index.html · app.js · style.css
├── docs/                 截图
├── dist/                 打包产物（不入库）
├── bin/                  ffmpeg.exe（不入库，自行下载）
├── logs/                 运行日志（不入库）
└── .cache/               缩略图与元数据（不入库）
```

## 工作原理

```text
┌─────────────────────────┐        ┌──────────────────────────┐
│  浏览器页面 (public/)    │        │  本地服务 (server.js)     │
│                         │        │                          │
│  getDisplayMedia ───────┼──采集──▶│                          │
│  MediaRecorder          │        │                          │
│    └ 每 1 秒一个分片 ────┼──POST──▶ /api/rec/chunk           │
│                         │        │    └ 流式追加到磁盘       │
│  录制中心 ◀─────────────┼──JSON───│ /api/list                │
│  播放/定位 ◀────────────┼─Range───│ /media/<name>            │
└─────────────────────────┘        └──────────────────────────┘
```

三个关键设计：

**1. 边录边落盘，而不是攒在内存里**
`MediaRecorder.start(1000)` 每秒吐一个分片，页面立刻 POST 给本地服务，服务端流式追加。
好处是内存占用恒定（录 2 小时和 1 分钟一样），即使页面崩了，磁盘上已有完整的前 N 秒。

**2. 编码格式按能力降级**
优先 `avc1.640033`（H.264 High 5.1），依次降级到 Baseline；浏览器完全不支持 MP4 时退回 WebM，
录制结束后由 ffmpeg 转成 MP4（转码失败会保留原始文件，不会丢内容）。

**3. 窗口最小化走原生 API**
网页无法操作操作系统窗口。项目用一个**常驻的 PowerShell 助手**：启动时拉起一次，
之后通过 stdin 行协议收指令，用 `EnumWindows` 精确匹配窗口标题后调用 `ShowWindowAsync`。
不用每次动作新起进程，单次响应约 50ms。细节见 [`winmin.ps1`](winmin.ps1)。

## HTTP 接口

服务只监听 `127.0.0.1:17832`（可用 `REC_PORT` 覆盖）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/config` | 运行状态、保存目录、磁盘余量、ffmpeg 可用性 |
| POST | `/api/rec/start` | 开一个录制会话，返回会话 ID |
| POST | `/api/rec/chunk?id=` | 追加一个分片（二进制） |
| POST | `/api/rec/finish` | 收尾：定稿文件、必要时转码、生成缩略图 |
| POST | `/api/rec/abort` | 放弃并清理未完成的会话 |
| GET | `/api/list` | 录制列表（名称/大小/时长/分辨率/有无缩略图） |
| GET | `/media/<name>` | 支持 Range 的视频流，供页面预览播放 |
| GET | `/thumb/<name>` | 缩略图，缺图时按需生成 |
| POST | `/api/setdir` | 更换保存目录（校验可写后热切换） |
| GET | `/api/fs?path=` | 列出盘符与子目录（选择器用） |
| POST | `/api/mkdir` | 新建文件夹 |
| POST | `/api/reveal` `/api/rename` `/api/trash` | 定位 / 改名 / 移入 `.回收站` |
| POST | `/api/winmin` | 最小化 / 还原应用窗口 |
| GET | `/api/winmin/dump` | 诊断：列出所有顶层窗口标题 |

## 数据与隐私

- 录制文件只写进你自己选定的目录，**不经过任何网络**
- 服务只绑定 `127.0.0.1`，不对局域网开放
- 没有账号体系、没有统计上报、没有检查更新
- 「删除」只是移到同目录下的 `.回收站`，不会立刻抹掉数据

## 已知限制

- 仅支持 Windows；窗口最小化依赖 Win32 API
- 浏览器必须支持 MP4 录制才能得到 MP4，否则走 WebM + ffmpeg 转码
- 窗口最小化后快捷键不响应（窗口无焦点），需点任务栏唤回
- 系统声音需要 Chrome 手动勾选「分享音频」，这是浏览器安全策略
- 不支持摄像头画中画（欢迎 PR）

## 开发与排障

```bash
node server.js        # 直接跑服务，浏览器打开 http://127.0.0.1:17832
```

- `logs/server.log`：服务端日志（含 ffmpeg 调用、窗口助手返回码）
- `logs/client.log`：前端阶段日志，观察到「哪一步卡住」很有效
- 界面右上角「**诊断**」：一键汇总环境、能力探测与最近日志，可直接复制

前端出现的失败都会写进 `client.log`，格式为 `时间 [级别] 阶段 | 说明 | 附加数据`。

## 截图

| 主界面 | 保存位置选择器 |
|---|---|
| ![主界面](docs/screenshot-main.png) | ![选择保存位置](docs/screenshot-picker.png) |

> 截图取自一台没有接入麦克风的机器，因此设备下拉显示「未检测到麦克风」。

## 贡献

Issue 与 PR 都欢迎。提交前请：

1. 确认 `node --check server.js` 与 `node --check public/app.js` 通过
2. 手动走一遍录制 → 停止 → 播放 → 定位
3. 不要提交 `bin/`、`logs/`、`.cache/`、`config.json`（已在 `.gitignore`）

## License

[MIT](LICENSE) © 2026 WML123270
