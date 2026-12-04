# dsh-perf-monitor

[English](README.md) | 简体中文

一个 agent 能自己驱动的性能记录器：悬浮 HUD（heads-up display，浮层）实时显示 CPU、GPU、
内存、磁盘与网络负载，五个工具让模型围绕一次构建或一次实机试跑自己开一段记录，再交回一份
带 p50/p95/p99、进程排名与 CSV 文件的报告。

- **记录，而不只是读一眼。** `perf_record_start` 在 agent 干活的整个过程中于后台持续采样；
  `perf_record_stop` 返回报告，并写出 `summary.json`、`samples.csv`、`processes.csv`。
- **同一条共享采样时间线。** HUD、快照工具和每一段记录读的都是同一个常驻采样器，所以关掉
  面板记录照样跑，而一次快照也从不打断正在进行的记录。
- **原生计数器，每族一个子进程。** GPU 引擎、按进程的 CPU 与私有工作集（private working
  set）、磁盘与网络，各自只占一个 `typeperf.exe` 子进程 —— 一个进程抓一整族计数器，而不是
  一个计数器调一次。
- **空闲时不花成本。** 最后一个读者或记录结束后 45 s，计数器子进程就停掉；稳态采样在
  20 线程的机器上大约是单核的 2%。
- **报告文件落在你的仓库之外。** 默认输出是 `$DSH_HOME/perf/<label>-<id>/`，所以在 git
  检出目录里录一段跑测，不会留下未跟踪的 `.dsh-perf/` 文件夹。

## 为什么选它

多数监控类 MCP 服务器回答的是“现在负载多少”——一次读数。这个插件是为 agent 真正会跑的
那个循环做的：探测机器、开一段记录、跑被测的东西、停下来，拿到百分位以及一份能与上一轮
对比的进程排名。数字也不是任务管理器（Task Manager）的截图：GPU 利用率按硬件引擎聚合，
所以读出来的值贴近厂商给的数字，而不是碰巧最忙的那个进程。

## 安装

1. 用本地检出安装，给 bundle 的绝对路径：

   ```text
   plugin_manager action=install_bundle target=<your checkout>
   ```

   其中 `<your checkout>` 是包含这份 `package.json` 的目录。

2. 或者用图形界面：**Plugins → Add plugin**，然后选同一个目录。bundle 的补丁
   （`cordis.patch.yml`）只加一行 host 配置，由此注册五个工具和 `/dsh-perf/live` 路由。

3. 前置条件：

   - Node.js ≥ 22（宿主进程用它跑）。
   - DeepSeek Harness `>=0.2.0-rc.2 <0.3.0-0`（即 `engines.dsh`）。
   - 完整计数器需要 Windows 10/11。其它平台上插件照样加载、工具照样能跑，但只有 CPU 与
     内存总量可用 —— 见[平台与限制](#平台与限制)。
   - 不需要外部服务、没有 npm 依赖、不需要 API key。

浏览器半边（`client.js`）以 `immediately: true` 声明，所以下次页面加载时 HUD 就已经在了。

## 快速开始

告诉 agent 你要测什么，让它自己跑这个循环：

```text
你：“录一下生产构建，然后告诉我哪里慢。”
```

模型会依次调用：

```text
perf_probe
→ 性能采样环境可用。
  机器：… CPU：AMD Ryzen 9 5950X（16 核 / 32 线程 @ 3.40GHz） 内存：63.9 GB
  GPU：NVIDIA GeForce RTX 4080  采样器：CPU ok，GPU live，进程 live

perf_record_start  { label: "vite build --profile", process: "node", interval_ms: 500 }
→ 已开始性能记录 “vite build --profile”（id: perf-20261204-161500-1）。
  采样间隔 500ms，锁定进程 “node”。
  报告会写到：<DSH_HOME>\perf

… 构建跑起来了；agent 自己盯着它的输出 …

perf_record_stop
→ 性能记录 “vite build --profile”（38 个样本 / 19s / 每 500ms 一次）
  CPU：42.1% 平均，95.3% p95，100.0% 峰值
  内存：61.4% 平均（39.2 GB），峰值 41.8 GB
  磁盘：读 12.4 MB/s，写 88.1 MB/s（平均）
  目标进程 “node”：CPU 88.0% 平均 / 100.0% 峰值；内存 3.1 GB 平均 / 4.4 GB 峰值
  CPU 占用最高的进程：
    node：84.1% 平均 / 100.0% 峰值，内存 3.0 GB
    …
  文件：<DSH_HOME>\perf\vite-build-profile-perf-20261204-161500-1\summary.json
        …\samples.csv
        …\processes.csv
```

渲染出来的报告显示均值、p95 和峰值；`summary.json` 则带着完整指标集（每个指标都有 `p50`、
`p95`、`p99`、`min`、`max`），和两个 CSV 放在一起，所以两次运行的结果可以在 DSH 之外做
diff 或画图。

## 工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `perf_probe` | 机器画像（CPU 型号、核心数、内存、GPU 适配器、操作系统），外加一次现场检查，确认 CPU/GPU/进程计数器真的能出数据。静态信息缓存 5 分钟。 | `refresh`（布尔值） |
| `perf_snapshot` | 在最近一段样本上开一个观察窗口：CPU 与 GPU 的均值、p95 和峰值，内存的均值与峰值，磁盘与网络的平均速率，外加最忙的几个进程。 | `window_ms`（300–30000，默认 2000）、`top`（1–25，默认 8）、`process`（进程名子串或 PID）、`fresh`（默认 true —— 重建进程清单） |
| `perf_record_start` | 开一段在后台采样的记录，并把采样器保持在开启状态。 | `label`、`process`、`interval_ms`（500–10000，默认 1000）、`duration_ms`（0–14400000，默认 0 = 直到手动停止）、`output` |
| `perf_record_stop` | 停掉一段记录（或全部），算百分位，写出三份报告文件，返回渲染好的报告。 | `id`（默认：最近一段在跑的）、`all`、`write`（默认 true） |
| `perf_record_list` | 这个插件实例知道的所有记录，正在跑的和已结束的都算，附带文件位置 —— 换一轮新对话也能找回旧的 id。 | — |

规划长时间跑测之前值得知道的限制：同时最多 4 段记录、单段最多 200 000 个样本、单段最长
4 小时，并且已结束的记录里只有 20 段还能查到。

HUD 自己轮询 `GET /dsh-perf/live`（`?history=` 0–600 帧，`?refresh=processes|gpu|all`）。
这个路由是浏览器半边的实现细节，不是公开 API。

## 配置

没有插件配置 schema；采样节奏在采样器启动时从环境变量读，报告位置则是工具参数。

| 键 | 默认值 | 含义 |
|---|---|---|
| `DSH_PERF_TICK_MS` | `1000` | CPU 与内存的采样间隔（进程内 `os` 调用）。 |
| `DSH_PERF_PROCESS_MS` | `2000` | 进程/磁盘/网络的 `typeperf` 查询间隔（整秒；这是最贵的一族计数器）。 |
| `DSH_PERF_GPU_MS` | `2000` | GPU 引擎查询的间隔。 |
| `DSH_PERF_IDLE_MS` | `45000` | 没有读者、也没有记录时，采样器把子进程保持存活多久。 |
| `DSH_PERF_REFRESH_MS` | `300000` | 没有记录在跑时自动重建进程清单的间隔；`0` 表示关闭。 |
| `DSH_HOME` | `~/.dsh` | 报告写到哪里：`$DSH_HOME/perf/<label>-<id>/`。 |
| `perf_record_start.output` | `$DSH_HOME/perf` | 覆盖报告根目录。绝对路径原样使用；相对路径按会话工作目录解析。 |

## 平台与限制

- **Windows 10/11 是功能完整的平台。** 上面这些都需要系统原生性能计数器（`typeperf.exe`），
  静态画像部分还需要一个随包附带的 PowerShell 脚本（`scripts/probe.ps1`，走 WMI）。
- **其它平台降级为只读的总量。** 插件能加载，HUD 画得出 CPU 和内存，工具也照样回复 —— 但
  进程清单、磁盘、网络和 GPU 都保持为空，`perf_probe` 和报告会明确说明这一点。这是一条被
  支持的路径，不是崩溃。
- **一次 `typeperf` 查询只展开一次实例列表。** 查询打开之后才启动的进程，要等清单重建才可见：
  展开 HUD 时、`perf_snapshot` 带 `fresh: true` 时、记录开始时，或由每 5 分钟一次的周期性刷新
  触发。记录**期间**永远不重建清单，所以你想测的进程必须在记录开始前就已经在跑。
- **GPU 利用率是“最忙的那个硬件引擎”**，按引擎把各进程的数字加总。它和任务管理器
  （Task Manager）的数字很接近；它不是厂商 SDK 给的数字，在多显卡机器上取的是最忙的那块
  适配器。
- **采样器从不把自己列进去。** 负责测量的 `typeperf` 子进程被排除在进程排名之外，所以监视器
  不会霸占自己报告的第一名。
- **采样成本与间隔成反比。** 把 `DSH_PERF_GPU_MS` 收紧到 `1000`，HUD 会更灵敏，开销也会
  可测量地变大。
- 页面切到后台时 HUD 停止轮询；采样器随后在 `DSH_PERF_IDLE_MS` 之后收工，所以窗口藏起来
  不花成本。

## 实现方式

插件持有唯一一个常驻的 `SystemSampler`。它每个 tick 用 `os.cpus()`/`os.totalmem()` 建一帧
时间线，再把 `typeperf` 子进程最近报上来的数据并进去；所有消费者 —— HUD、快照、记录 ——
都读这条时间线。记录还会额外**按住**采样器不放，并按间隔把一帧聚合结果拷进自己的序列，这样
长时间测量不会被环形缓冲（ring buffer）的轮转冲掉。记录停止时百分位只算一次，报告写到 DSH
主目录下。

- `lib/index.js` —— 插件入口：工具注册、`GET /dsh-perf/live`、生命周期。
- `lib/sampler.js` —— 常驻采样器：帧时间线、环形缓冲、按需启停、按引擎聚合 GPU。
- `lib/typeperf.js` —— `typeperf` CSV 流解析与子进程生命周期。
- `lib/recordings.js` —— 记录会话、内存中的序列、默认报告根目录。
- `lib/report.js` —— 百分位、进程排名、`summary.json` / CSV 写入。
- `lib/probe.js` —— 机器画像（经由 `scripts/probe.ps1`）与格式化。
- `client.js` —— 浏览器半边：悬浮 HUD（`shell.overlay`）。
- `docs/DETAIL.md` —— 插件的详情页：指标来源与调优（详情文档目前为中文）。

## 开发

```bash
# 三个集成测试脚本；它们会真的采样本机（合计约 30 s）。
node --test test/plugin-test.mjs test/sampler-test.mjs test/idle-test.mjs

# 语法检查每个运行时文件
node --check lib/index.js
node --check lib/recordings.js

# 看一眼会发布哪些文件
npm pack --dry-run
```

`npm test` 跑的是同样这三个文件。它们的后缀是 `-test.mjs` 而不是 `.test.mjs`，所以直接跑一次
`node --test` 不会发现它们 —— 要显式列出来。这些脚本打印真实读数，而不是对设备相关的数字
做断言；`idle-test.mjs` 在空闲生命周期退化时以非零码退出，`plugin-test.mjs` 则端到端跑
完整条工具链路。

运行时只用到 Node 内置模块。没有构建步骤，也没有 `node_modules`。

## 隐私

- 不联网、无遥测、不要账号、不需要凭据。插件只运行本机的 Windows 工具：`typeperf.exe`，
  以及通过 `powershell.exe` 跑随包的 `scripts/probe.ps1`。
- 采集到的数据是机器指标和进程名。它写到 `$DSH_HOME/perf/<label>-<id>/`（或通过 `output`
  传入的目录），返回给发起调用的模型；没有任何东西被上传。
- HUD 的路由由 Harness 宿主自己提供，和其它本地 API 一样走 Host/Origin 信任校验。

## 许可证

MIT —— 见 [LICENSE](LICENSE)。
