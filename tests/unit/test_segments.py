"""页面分段耗时（page segments）：相邻标签时间差纯函数与 kit/报告门面。

口径：调用方给出标签顺序，组件按相邻标签的时间差算各段耗时；标签缺失、时刻
不单调、标签重复一律如实 not_tested（或 strict=True 抛错），不静默补零/跳过。
全部用例不碰设备。
"""

from __future__ import annotations

import json

import pytest

from mobile_perf import kit as kit_module
from mobile_perf import report as report_module
from mobile_perf import segments
from mobile_perf.session import MARK_KIND_MARK, Mark


def _marks(**pairs) -> list[dict]:
    return [{"label": label, "elapsedS": elapsed} for label, elapsed in pairs.items()]


def _by_name(result: segments.PageSegments) -> dict:
    return {segment.name: segment for segment in result.segments}


# --- 正常路径 -------------------------------------------------------------


def test_four_labels_yield_three_segments_and_total():
    marks = _marks(open=1.0, first_data=1.4, operable=2.0, done=3.5)

    result = segments.page_segments(marks, ["open", "first_data", "operable", "done"])

    assert result.status == segments.STATUS_OK
    assert result.ok is True
    assert [segment.name for segment in result.segments] == [
        "open->first_data",
        "first_data->operable",
        "operable->done",
    ]
    assert _by_name(result)["open->first_data"].duration_ms == pytest.approx(400.0)
    assert _by_name(result)["first_data->operable"].duration_ms == pytest.approx(600.0)
    assert _by_name(result)["operable->done"].duration_ms == pytest.approx(1500.0)
    assert result.total_ms == pytest.approx(2500.0)
    assert result.reason is None


def test_default_labels_are_the_four_page_milestones():
    marks = _marks(open=0.0, first_data=0.5, operable=1.0, done=2.0)

    result = segments.page_segments(marks)

    assert segments.DEFAULT_LABELS == ("open", "first_data", "operable", "done")
    assert result.status == segments.STATUS_OK
    assert len(result.segments) == 3


def test_session_mark_objects_are_accepted_as_well_as_report_dicts():
    marks = [
        Mark(label="open", elapsed_s=1.0, kind=MARK_KIND_MARK),
        Mark(label="done", elapsed_s=2.0, kind=MARK_KIND_MARK),
    ]

    result = segments.page_segments(marks, ["open", "done"])

    assert result.status == segments.STATUS_OK
    assert result.segments[0].duration_ms == pytest.approx(1000.0)


def test_unrelated_marks_on_the_same_timeline_are_ignored():
    marks = _marks(open=1.0, noise=1.2, done=2.0, other_page_open=9.0)

    result = segments.page_segments(marks, ["open", "done"])

    assert result.status == segments.STATUS_OK
    assert result.segments[0].duration_ms == pytest.approx(1000.0)


def test_two_labels_are_enough_for_one_segment():
    result = segments.page_segments(_marks(a=0.5, b=0.75), ["a", "b"])

    assert result.status == segments.STATUS_OK
    assert len(result.segments) == 1
    assert result.total_ms == pytest.approx(250.0)


# --- 标签缺失 / 乱序 / 重复 → 如实失败 ------------------------------------


def test_missing_label_is_not_tested_and_never_zero_filled():
    marks = _marks(open=1.0, operable=2.0, done=3.0)  # 缺 first_data

    result = segments.page_segments(marks, ["open", "first_data", "operable", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert result.ok is False
    assert result.segments == []
    assert result.total_ms is None
    assert "first_data" in (result.reason or "")
    assert "不静默补零" in (result.reason or "")


def test_no_marks_at_all_is_not_tested():
    result = segments.page_segments([], ["open", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "缺少标签" in (result.reason or "")


def test_out_of_order_timestamps_are_not_tested():
    # 打标顺序与时间戳矛盾：operable 的时刻早于 first_data
    marks = _marks(open=1.0, first_data=2.0, operable=1.5, done=3.0)

    result = segments.page_segments(marks, ["open", "first_data", "operable", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert result.segments == []
    assert "不单调" in (result.reason or "")
    assert "operable" in (result.reason or "")


def test_identical_timestamps_are_rejected_instead_of_yielding_zero_segment():
    marks = _marks(open=1.0, done=1.0)

    result = segments.page_segments(marks, ["open", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "重合" in (result.reason or "")


def test_duplicate_label_is_not_tested_and_no_winner_is_guessed():
    marks = _marks(open=1.0, done=2.0)
    marks.append({"label": "done", "elapsedS": 2.5})

    result = segments.page_segments(marks, ["open", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "标签重复" in (result.reason or "")
    assert "done" in (result.reason or "")


def test_missing_and_duplicate_are_reported_together():
    marks = _marks(open=1.0, done=2.0)
    marks.append({"label": "open", "elapsedS": 0.5})

    result = segments.page_segments(marks, ["open", "missing", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "缺少标签" in (result.reason or "")
    assert "标签重复" in (result.reason or "")


def test_strict_mode_raises_on_missing_label():
    with pytest.raises(segments.SegmentError, match="first_data"):
        segments.page_segments(
            _marks(open=1.0, done=2.0), ["open", "first_data", "done"], strict=True
        )


def test_strict_mode_raises_on_non_monotonic_timestamps():
    marks = _marks(open=2.0, done=1.0)

    with pytest.raises(segments.SegmentError, match="不单调"):
        segments.page_segments(marks, ["open", "done"], strict=True)


def test_strict_mode_raises_on_duplicate_label():
    marks = _marks(open=1.0, done=2.0)
    marks.append({"label": "done", "elapsedS": 3.0})

    with pytest.raises(segments.SegmentError, match="标签重复"):
        segments.page_segments(marks, ["open", "done"], strict=True)


def test_malformed_mark_entries_are_ignored_not_guessed():
    marks = [
        {"label": "open", "elapsedS": 1.0},
        {"label": "done"},  # 缺时刻
        {"elapsedS": 2.0},  # 缺标签
        {"label": "done", "elapsedS": "2.0"},  # 类型不对
    ]

    result = segments.page_segments(marks, ["open", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "缺少标签" in (result.reason or "")


# --- 调用契约错误（与数据无关，直接 ValueError） --------------------------


def test_fewer_than_two_labels_is_a_contract_error():
    with pytest.raises(ValueError, match="至少需要两个标签"):
        segments.page_segments(_marks(open=1.0), ["open"])


def test_duplicate_labels_in_the_argument_is_a_contract_error():
    with pytest.raises(ValueError, match="不能重复"):
        segments.page_segments(_marks(open=1.0, done=2.0), ["open", "open"])


def test_non_string_label_is_a_contract_error():
    with pytest.raises(ValueError, match="非空字符串"):
        segments.page_segments(_marks(open=1.0, done=2.0), ["open", 2])


def test_inputs_are_not_mutated():
    marks = _marks(open=1.0, done=2.0)
    snapshot = list(marks)

    segments.page_segments(marks, ["open", "done"])

    assert marks == snapshot


# --- 报告侧 ---------------------------------------------------------------


def test_report_without_marks_is_not_tested():
    result = segments.page_segments_from_report({"runId": "r1"}, ["open", "done"])

    assert result.status == segments.STATUS_NOT_TESTED
    assert "没有 marks" in (result.reason or "")


def test_report_marks_produce_segments_payload():
    report = {"runId": "r1", "marks": _marks(open=1.0, first_data=1.2, operable=1.5, done=2.0)}

    payload = segments.page_segments_from_report(report).as_dict()

    assert payload["status"] == segments.STATUS_OK
    assert payload["labels"] == ["open", "first_data", "operable", "done"]
    assert len(payload["segments"]) == 3
    assert payload["totalMs"] == pytest.approx(1000.0)
    assert payload["points"][0] == {"label": "open", "elapsedS": 1.0}


def test_build_report_attaches_segments_top_level_key():
    payload = segments.page_segments(_marks(open=1.0, done=2.0), ["open", "done"])

    report = report_module.build_report(
        meta={
            "runId": "r1",
            "target": "tv.danmaku.bili",
            "items": ["CPU"],
            "serial": "749622c9",
            "startedAt": "2026-12-05T10:00:00+08:00",
            "stoppedAt": "2026-12-05T10:01:00+08:00",
            "durationS": 60.0,
        },
        record={"marks": []},
        artifacts=[],
        segments=payload.as_dict(),
    )

    assert report["segments"]["status"] == segments.STATUS_OK
    assert report["segments"]["source"] == "marks_adjacent_labels"
    assert report["segments"]["segments"][0]["durationMs"] == pytest.approx(1000.0)


def test_build_report_omits_segments_key_when_not_requested():
    report = report_module.build_report(
        meta={
            "runId": "r1",
            "target": "tv.danmaku.bili",
            "items": ["CPU"],
            "serial": "749622c9",
            "startedAt": "2026-12-05T10:00:00+08:00",
            "stoppedAt": "2026-12-05T10:01:00+08:00",
            "durationS": 60.0,
        },
        record={"marks": []},
        artifacts=[],
    )

    assert "segments" not in report


# --- kit 门面（只读，不触设备） -------------------------------------------


def _kit(tmp_path):
    adb = tmp_path / "adb.exe"
    adb.write_bytes(b"x")
    return kit_module.PerfKit(
        adb_path=str(adb), serial="749622c9", runs_dir=tmp_path / "runs"
    )


def test_kit_page_segments_reads_report_marks(tmp_path):
    report = {"runId": "r1", "marks": _marks(open=1.0, done=2.5)}

    payload = _kit(tmp_path).page_segments(report, ["open", "done"])

    assert payload["status"] == segments.STATUS_OK
    assert payload["segments"][0]["durationMs"] == pytest.approx(1500.0)


def test_kit_page_segments_reports_not_tested_with_reason(tmp_path):
    report = {"runId": "r1", "marks": _marks(open=1.0)}

    payload = _kit(tmp_path).page_segments(report, ["open", "done"])

    assert payload["status"] == segments.STATUS_NOT_TESTED
    assert "done" in (payload["reason"] or "")


def test_kit_page_segments_strict_raises(tmp_path):
    report = {"runId": "r1", "marks": _marks(open=1.0)}

    with pytest.raises(segments.SegmentError):
        _kit(tmp_path).page_segments(report, ["open", "done"], strict=True)


# --- 采集链路：segment_labels 落进 meta 与 report.json ---------------------


def test_collect_with_segment_labels_writes_segments_into_report(tmp_path):
    from tests.unit.test_kit import FakeHarnessBackend, make_kit

    ticks = iter(float(i) for i in range(10_000))
    kit = make_kit(tmp_path, FakeHarnessBackend(), clock=lambda: next(ticks))

    with kit.collect(
        target="tv.danmaku.bili",
        items=["CPU"],
        host_run_id="run-seg-1",
        segment_labels=["open", "first_data", "operable", "done"],
    ) as scope:
        scope.mark("open")
        scope.mark("first_data")
        scope.mark("operable")
        scope.mark("done")

    report = scope.finalize()
    segments_payload = report["segments"]

    assert segments_payload["status"] == segments.STATUS_OK
    assert segments_payload["source"] == "marks_adjacent_labels"
    assert [item["name"] for item in segments_payload["segments"]] == [
        "open->first_data",
        "first_data->operable",
        "operable->done",
    ]
    assert segments_payload["totalMs"] == pytest.approx(3000.0)
    # 分段结论随 meta.json 落盘，CLI report 重组时口径不丢
    meta = json.loads(
        (tmp_path / "runs" / "run-seg-1" / "meta.json").read_text(encoding="utf-8")
    )
    assert meta["segments"]["status"] == segments.STATUS_OK


def test_collect_without_segment_labels_omits_segments_key(tmp_path):
    from tests.unit.test_kit import FakeHarnessBackend, make_kit

    kit = make_kit(tmp_path, FakeHarnessBackend())

    with kit.collect(target="tv.danmaku.bili", items=["CPU"]) as scope:
        scope.mark("open")

    report = scope.finalize()

    assert "segments" not in report


def test_collect_with_missing_segment_label_reports_not_tested(tmp_path):
    from tests.unit.test_kit import FakeHarnessBackend, make_kit

    kit = make_kit(tmp_path, FakeHarnessBackend())

    with kit.collect(
        target="tv.danmaku.bili",
        items=["CPU"],
        segment_labels=["open", "done"],
    ) as scope:
        scope.mark("open")

    report = scope.finalize()

    assert report["segments"]["status"] == segments.STATUS_NOT_TESTED
    assert "done" in (report["segments"]["reason"] or "")

