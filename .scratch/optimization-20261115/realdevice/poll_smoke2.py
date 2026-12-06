"""P1-06 补充真机冒烟：
A) 仅 kgsl 节点不存在 → 应走逐级降级链（kgsl_not_readable → dumpsys:unparseable），其余指标照常；
B) GPU `0 0` 证据：静止 vs 滑动下的 gpubusy 原始读数（本机 taro / Android 14）。
用法（仓库根目录）：python .scratch/optimization-20261115/realdevice/poll_smoke2.py
"""
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))

from mobile_perf import supplement as sm  # noqa: E402
from mobile_perf.adb import default_call_device  # noqa: E402

ADB = "adb"
SERIAL = "749622c9"
call = default_call_device(ADB)
out: dict = {}


def run_poll(label: str) -> dict:
    poller = sm.SupplementPoller(
        adb_path=ADB,
        serial=SERIAL,
        interval_s=0.6,
        clock_offset_s=0.0,
        target_pkg="com.sinosoft.trainapp",
        call_device=call,
    )
    poller.start()
    time.sleep(0.6 * 4 + 1.5)
    result = poller.stop()
    return {
        "rounds": result.rounds,
        "errors": result.errors,
        "gpu_source": result.gpu_source,
        "values_seen": {
            key: sorted({s.get(key) for s in result.samples if s.get(key) is not None})
            for key in sm.SAMPLE_KEYS
        },
        "degraded": result.degraded,
    }


def gpu_raw_series(label: str, *, swipe: bool, n: int = 10, gap: float = 0.5) -> list:
    """读 gpubusy 原始行 n 次；swipe=True 时每轮先发一次 input swipe。"""
    series = []
    for i in range(n):
        if swipe:
            subprocess.run(
                [ADB, "-s", SERIAL, "shell", "input", "swipe", "500", "1500", "500", "400", "300"],
                capture_output=True,
                timeout=15,
            )
            time.sleep(0.1)
        res = call(["-s", SERIAL, "shell", "cat", sm.GPUBUSY_PATH], 10)
        series.append((res.stdout or "").strip())
        time.sleep(gap)
    out[label] = series
    return series


def main() -> None:
    real_gpubusy_path = sm.GPUBUSY_PATH
    sm.GPUBUSY_PATH = "/sys/nonexistent/gpubusy"  # 只补这一个节点；链尾 cpufreq 保持真实
    out["kgsl-node-missing"] = run_poll("kgsl-missing")
    sm.GPUBUSY_PATH = real_gpubusy_path  # 还原真实节点路径
    gpu_raw_series("gpu-rest-10x", swipe=False)
    gpu_raw_series("gpu-swipe-10x", swipe=True)
    path = Path(__file__).resolve().parent / "poll-smoke2.json"
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
