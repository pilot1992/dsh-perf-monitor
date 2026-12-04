# dsh-perf-monitor

English | [简体中文](README.zh-CN.md)

A performance recorder an agent can drive: a floating HUD shows live CPU, GPU,
memory, disk and network load, and five tools let the model open a recording
around a build or a playtest and hand back a p50/p95/p99 report with per-process
rankings and CSV files.

- **Record, not just read.** `perf_record_start` keeps sampling in the
  background while the agent does the work; `perf_record_stop` returns the report
  and writes `summary.json`, `samples.csv`, `processes.csv`.
- **One shared sample timeline.** The HUD, the snapshot tool and every recording
  read the same resident sampler, so a recording keeps running with the panel
  closed and a snapshot never disturbs a recording.
- **Native counters, one child per family.** GPU engines, per-process CPU and
  private working set, disk and network come from one `typeperf.exe` child each —
  a whole family of counters per process, not one call per counter.
- **Costs nothing while idle.** The counter children stop 45 s after the last
  reader or recording; steady-state sampling is roughly 2% of one core on a
  20-thread machine.
- **Report files land outside your repository.** Default output is
  `$DSH_HOME/perf/<label>-<id>/`, so recording a run in a git checkout leaves no
  untracked `.dsh-perf/` folder behind.

## Why this one

Most monitoring MCP servers answer "what is the load right now" — a reading.
This one is built for the loop an agent actually runs: probe the machine, open a
recording, run the thing being measured, stop it, and get percentiles plus a
per-process ranking that can be compared against the previous run. The numbers
are not a screenshot of Task Manager either: GPU utilization is aggregated per
hardware engine, which is why it reads close to the vendor figure instead of
whichever process happened to be busiest.

## Install

1. From a local checkout, install the bundle by absolute path:

   ```text
   plugin_manager action=install_bundle target=<your checkout>
   ```

   where `<your checkout>` is the directory containing this `package.json`.

2. Or use the GUI: **Plugins → Add plugin**, then pick the same directory. The
   bundle patch (`cordis.patch.yml`) adds one host row, which registers the five
   tools and the `/dsh-perf/live` route.

3. Prerequisites:

   - Node.js ≥ 22 (the host process runs it).
   - DeepSeek Harness `>=0.2.0-rc.2 <0.3.0-0` (`engines.dsh`).
   - Windows 10/11 for the full counter set. On other platforms the plugin still
     loads and the tools still run, but only CPU and memory totals are available
     — see [Platform & limitations](#platform--limitations).
   - No external service, no npm dependency, no API key.

The browser half (`client.js`) is declared with `immediately: true`, so the HUD
is there on the next page load.

## Quick start

Tell the agent what you are about to measure, and let it run the loop:

```text
You: "Record the production build, then tell me what was slow."
```

What the model calls, in order:

```text
perf_probe
→ 性能采样环境可用。
  机器：… CPU：AMD Ryzen 9 5950X（16 核 / 32 线程 @ 3.40GHz） 内存：63.9 GB
  GPU：NVIDIA GeForce RTX 4080  采样器：CPU ok，GPU live，进程 live

perf_record_start  { label: "vite build --profile", process: "node", interval_ms: 500 }
→ 已开始性能记录 “vite build --profile”（id: perf-20261204-161500-1）。
  采样间隔 500ms，锁定进程 “node”。
  报告会写到：<DSH_HOME>\perf

… the build runs; the agent watches its own output …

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

The rendered report shows the mean, p95 and peak; `summary.json` carries the full
set (`p50`, `p95`, `p99`, `min`, `max` per metric) next to the two CSVs, so two
runs can be diffed or charted outside DSH.

## Tools

| Tool | What it does | Key parameters |
|---|---|---|
| `perf_probe` | Machine profile (CPU model, cores, memory, GPU adapters, OS) plus a live check that the CPU/GPU/process counters really produce data. Cached 5 minutes. | `refresh` (boolean) |
| `perf_snapshot` | One observation window over the last samples: mean, p95 and peak for CPU and GPU, mean and peak memory, mean disk and network rates, plus the busiest processes. | `window_ms` (300–30000, default 2000), `top` (1–25, default 8), `process` (name substring or PID), `fresh` (default true — rebuild the instance list) |
| `perf_record_start` | Opens a recording that samples in the background and holds the sampler open. | `label`, `process`, `interval_ms` (500–10000, default 1000), `duration_ms` (0–14400000, default 0 = until stopped), `output` |
| `perf_record_stop` | Stops one recording (or all), computes percentiles, writes the three report files, returns the rendered report. | `id` (default: the newest running one), `all`, `write` (default true) |
| `perf_record_list` | Every recording this plugin instance knows, running or finished, with file locations — so a new conversation can find an old id. | — |

Limits worth knowing before planning a long run: at most 4 recordings at once,
200 000 samples per recording, 4 hours per recording, and 20 finished recordings
stay queryable.

The HUD itself polls `GET /dsh-perf/live` (`?history=` 0–600 frames,
`?refresh=processes|gpu|all`). That route is an implementation detail of the
browser half, not a public API.

## Configuration

There is no plugin config schema; the sampling cadence is read from environment
variables when the sampler starts, and the report location is a tool argument.

| Key | Default | Meaning |
|---|---|---|
| `DSH_PERF_TICK_MS` | `1000` | CPU and memory sampling interval (in-process `os` calls). |
| `DSH_PERF_PROCESS_MS` | `2000` | Interval of the process/disk/network `typeperf` query (whole seconds; this is the most expensive family). |
| `DSH_PERF_GPU_MS` | `2000` | Interval of the GPU engine query. |
| `DSH_PERF_IDLE_MS` | `45000` | How long the sampler keeps its children alive with no reader and no recording. |
| `DSH_PERF_REFRESH_MS` | `300000` | Automatic instance-list rebuild while nothing is recording; `0` disables it. |
| `DSH_HOME` | `~/.dsh` | Where reports go: `$DSH_HOME/perf/<label>-<id>/`. |
| `perf_record_start.output` | `$DSH_HOME/perf` | Overrides the report root. Absolute paths are used as given; relative paths resolve against the session working directory. |

## Platform & limitations

- **Windows 10/11 is the full-featured platform.** Everything above needs the
  native performance counters (`typeperf.exe`) and one bundled PowerShell script
  (`scripts/probe.ps1`, WMI) for the static profile.
- **Other platforms degrade to read-only totals.** The plugin loads, the HUD
  draws CPU and memory, and the tools still answer — but process lists, disk,
  network and GPU stay empty, and `perf_probe`/reports say so explicitly. This is
  a supported path, not a crash.
- **A `typeperf` query expands its instance list once.** Processes that start
  after the query opened are invisible until it is rebuilt: on HUD expand, on
  `perf_snapshot` with `fresh: true`, at the start of a recording, or by the
  5-minute periodic refresh. A rebuild never happens *during* a recording, so a
  process you want measured must already be running when the recording starts.
- **GPU utilization is the busiest hardware engine**, summed across processes per
  engine. That matches Task Manager's figure closely; it is not a vendor SDK
  number, and on multi-GPU machines it is the busiest adapter.
- **The sampler never lists itself.** The `typeperf` child doing the measuring is
  excluded from process rankings, so the monitor does not top its own report.
- **Sampling cost is inversely proportional to the intervals.** Tightening
  `DSH_PERF_GPU_MS` to `1000` makes the HUD more responsive and measurably louder.
- The HUD stops polling while the page is in the background; the sampler then
  winds down after `DSH_PERF_IDLE_MS`, so a hidden window costs nothing.

## How it works

The plugin owns one resident `SystemSampler`. It builds a frame timeline from
`os.cpus()`/`os.totalmem()` every tick and merges in whatever the `typeperf`
children last reported; every consumer — HUD, snapshot, recording — reads that
timeline. Recordings additionally *hold* the sampler open and copy one aggregate
frame per interval into their own series, so a long measurement survives ring
buffer rotation. When the recording stops, the percentile math runs once and the
report is written under the DSH home directory.

- `lib/index.js` — plugin entry: tool registration, `GET /dsh-perf/live`, lifecycle.
- `lib/sampler.js` — resident sampler: frame timeline, ring buffer, demand-driven
  start/stop, per-engine GPU aggregation.
- `lib/typeperf.js` — `typeperf` CSV stream parsing and child-process lifecycle.
- `lib/recordings.js` — recording sessions, in-memory series, default report root.
- `lib/report.js` — percentiles, process ranking, `summary.json` / CSV writing.
- `lib/probe.js` — machine profile (via `scripts/probe.ps1`) and formatters.
- `client.js` — browser half: the floating HUD (`shell.overlay`).
- `docs/DETAIL.md` — the plugin's detail page: metric sources and tuning (currently written in Simplified Chinese).

## Development

```bash
# Three integration scripts; they sample the real machine (~30 s total).
node --test test/plugin-test.mjs test/sampler-test.mjs test/idle-test.mjs

# Syntax check every runtime file
node --check lib/index.js
node --check lib/recordings.js

# Inspect the published file set
npm pack --dry-run
```

`npm test` runs the same three files. Their names end in `-test.mjs`, not
`.test.mjs`, so a bare `node --test` will not discover them — list them
explicitly. They print real readings rather than asserting on device-specific
numbers; `idle-test.mjs` exits non-zero when the idle lifecycle regresses, and
`plugin-test.mjs` exercises the full tool path end to end.

Runtime code uses Node builtins only. There is no build step and no
`node_modules`.

## Privacy

- No network access, no telemetry, no accounts, no credentials. The plugin only
  runs local Windows tools: `typeperf.exe`, and `powershell.exe` on the bundled
  `scripts/probe.ps1`.
- Collected data is machine metrics and process names. It is written to
  `$DSH_HOME/perf/<label>-<id>/` (or the directory passed as `output`) and
  returned to the model that asked for it; nothing is uploaded.
- The HUD route is served by the Harness host itself and goes through the same
  Host/Origin trust fence as the rest of the local API.

## License

MIT — see [LICENSE](LICENSE).

---

## 中文速览

**dsh-perf-monitor** 是 DeepSeek Harness 的性能监视器：右下角一个可拖动的悬浮窗显示
CPU / GPU / 内存 / 磁盘 / 网络，同时给 agent 五个工具，让它能**自己开一段记录、跑完被测的东西、
再交一份带 p50/p95/p99 和进程排名的报告**。同类工具多数只回答「现在占用多少」，这个补上了
「跑一段再对比」的那一半。

安装：`plugin_manager action=install_bundle target=<克隆目录>`，或在 **Plugins → Add plugin**
里选目录。前置条件：Node ≥ 22、DSH ≥ 0.2.0-rc.2；完整计数器只在 Windows 上可用。

最常用的一条链路：`perf_probe` → `perf_record_start {label, process}` → 跑构建/游戏/压测 →
`perf_record_stop`。报告默认写到 `$DSH_HOME/perf/<标签>-<id>/`（`DSH_HOME` 未设置时是 `~/.dsh`），
里面有 `summary.json`、`samples.csv`、`processes.csv`；想换位置给 `output`。

注意：非 Windows 只读 CPU/内存总量，进程与 GPU 为空；录制期间不会重建进程清单，被测程序要
在开始记录前就启动；最多同时 4 段记录、单段最长 4 小时；采样间隔可用 `DSH_PERF_*` 环境变量调。
