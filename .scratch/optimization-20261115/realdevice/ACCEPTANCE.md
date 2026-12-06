# 真机补验收（P1-06 真机冒烟 + P1-07 真机 doctor 路径）— 2026-11-28

补齐 2026-11-15 交付时因"adb 无设备"明确标注未执行的最后一项。所有结论 measured（命令+输出见下）。

## 设备与环境

| 项 | 值 |
|---|---|
| serial | 749622c9 |
| 型号 | Xiaomi 2206123SC（mayfly） |
| Android / SDK | 14 / 34 |
| 板平台 | taro（Adreno 730 级） |
| 被测应用 | com.sinosoft.trainapp（生产包） |
| 预检 | `python -m mobile_perf doctor --serial 749622c9` → exit=0（充电/前台/时钟偏移/dialog 探测均 ok） |
| 屏幕状态 | 全程 `svc power stayon true` + WAKEUP/dismiss-keyguard（run 窗口内未跑 uiautomator dump） |

## P1-06：核心指标真机冒烟

### 1. 完整 collect 采集一次核心指标集合

命令：`python -m mobile_perf collect com.sinosoft.trainapp --serial 749622c9 --duration 30 --device-profile "Xiaomi-2206123SC-Android14"` → exit=0

产物：`runs/run-20261128-124233-e166/`（meta.json / report.json / report.html / artifacts；归档副本在 `collect-run-e166/`）

- supplement 14 轮、errors=0、source=pc_supplement，5 项指标全部真实取值：

| key | median | 说明 |
|---|---|---|
| gpu_util_pct | 0.0（max 11.2） | kgsl_gpubusy，静止期 `0 0`→0.0 |
| gpu_mem_mb | 81.20 MB | `Proc 29017 total` 口径 |
| app_thread_count | 146 | /proc/status Threads |
| device_thermal_status | 0（全程 0 级） | dumpsys thermalservice |
| cpu_freq_max_mhz | 2572.8 | 8 核 scaling_cur_freq 最大值 |

- **不可读指标如实降级、不填 0**：app_fd_count 无任何样本/无聚合行；`meta.json.supplement.degraded` 与 report 事件表均暴露 `{"key": "app_fd_count", "stages": ["fd_not_readable"]}`（rounds=14, errors=0）。根因实测：生产包 `/proc/29017/fd` 对 shell 用户 `Permission denied`（直接 adb 验证）。
- 设备档案已入库（meta/report `deviceProfile=Xiaomi-2206123SC-Android14`）。
- SoloPi（com.alipay.hulu）窗口期抢前台，kit 自动恢复（事件 foreground ×2，restored=true）。

### 2. 降级路径冒烟（独立 SupplementPoller 四场景，`poll-smoke.json`）

| 场景 | 结果 |
|---|---|
| 正常 trainapp | 6/7 项取到真实值；fd → `fd_not_readable` |
| pid_unavailable（未安装包） | thread/fd/gpu_mem 三项均带 stage `pid_unavailable` 降级 |
| pid_ambiguous（target=init，`pidof init`→`1 261`） | 三项均带 stage `pid_ambiguous` 降级 |
| kgsl 节点不存在（patch GPUBUSY_PATH） | gpu_util 带逐级链 `kgsl:kgsl_not_readable → dumpsys:unparseable` 降级，其余指标照常取值 |

权限不足另有直测：`ls -1 /proc/4371/fd`（systemui）→ `Permission denied`。

### 3. GPU `0 0` 口径复核（本机证据，`poll-smoke2.json`）

- 屏幕常亮 + trainapp 前台：静止 10 连读全部 `0 0`；滑动（input swipe）10 连读 10.7%–23.5%。
- 与文档既有两机型结论（Adreno 730/Android 14 静止 `0 0`、滑动 7–35%；840v2/Android 17 静止 ~49%）一致 → **维持已验收语义（`0 0`→0.0，阈值按机型建档，靠聚合吸收），不需要修改**。
- 注意：熄屏时读数也是 `0 0`（第一轮脚本熄屏实测）——`0 0` 是"GPU 空闲"不是"静止 UI"专属，采集时熄屏会让该指标失去意义（已知坑，保持常亮即可）。

## P1-07：真机异常恢复路径（残留清理 → netprof doctor）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 基线 | `settings get global http_proxy` / `adb reverse --list` | `:0` / 空（干净） |
| 注入残留 | `settings put global http_proxy 127.0.0.1:8080` + `adb reverse tcp:8080 tcp:8080` | 注入成功 |
| 清理 | `python -m mobile_perf netprof doctor --serial 749622c9` | exit=0，`staleProxy/staleReverse/cleaned/proxyClean/reverseClean` 全 true |
| 复读复验 | 同基线命令 | `:0` / 空 —— 设备无代理/reverse 残留 ✓ |

## 发现与限制（不阻塞本轮验收）

1. **单机型覆盖**：本轮仅 1 台（Android 14 / taro）。任务书允许"至少一台"；跨 Android 大版本交叉验证待有第二台设备时补。
2. **补采链尾命令失败会放大为整轮降级**（measured）：`_round_args` 链尾是 cpufreq `cat … 2>/dev/null`，节点不存在时退出码非零 → 整轮计 error，全部指标 `adb_command_failed`（如实不填 0，但粒度粗；设计中的逐项 stage `cpufreq:not_readable` 实际不可达，模块 docstring"cat 段为空 → None"与实测行为不符）。建议后续工单：链尾追加 `; true`（或调序），并把 docstring 改成与实测一致。
3. **fd 在生产包上普遍不可读**（Android 14 小米实测）：fd_not_readable 是常态而非异常，报告按 degraded 呈现即可，不建议视作采集体质量问题。

## 门禁复跑（收尾）

见 PROGRESS.md 2026-11-28 段：pytest unit+contract、ruff 均 exit=0；git 状态无跟踪文件改动。
