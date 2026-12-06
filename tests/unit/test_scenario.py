from __future__ import annotations

import json

import pytest

from mobile_perf import OperationSpec, ScenarioControl, ScenarioSpec
from mobile_perf.scenario_evidence import (
    EvidenceEvent,
    EvidenceStore,
    evaluate_scenario,
    write_scenario_report,
)
from mobile_perf.scenario_runner import (
    CallbackUiDriver,
    DriverObservation,
    ScenarioControlPlane,
    ScenarioRunner,
)


def _operation(operation_id="op-1", expected=None, sources=("ui",), payload=None):
    return OperationSpec(
        operation_id=operation_id,
        expected_observation=expected if expected is not None else {"dataReady": True},
        required_sources=sources,
        driver_payload=payload or {"action": "noop"},
    )


def _event(operation_id="op-1", source="ui", detail=None, revision=None):
    return EvidenceEvent(
        event_id=f"ev-{operation_id}",
        source=source,
        kind="observation",
        ts=1.0,
        run_id="run-1",
        scenario_id="scenario-1",
        operation_id=operation_id,
        detail=detail if detail is not None else {"dataReady": True},
        control_revision=revision,
    )


def test_evaluate_passes_when_every_expectation_matches():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(),))

    report = evaluate_scenario(spec, [_event()])

    assert report["verdict"] == "passed"
    assert report["operations"][0]["verdict"] == "passed"
    assert report["operations"][0]["mismatches"] == []


def test_evaluate_fails_on_mismatch_and_reports_expected_and_actual():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(expected={"dataReady": True}),))

    report = evaluate_scenario(spec, [_event(detail={"dataReady": False})])

    assert report["verdict"] == "failed"
    mismatch = report["operations"][0]["mismatches"][0]
    assert mismatch == {"key": "dataReady", "expected": True, "actual": False, "missing": False}


def test_evaluate_marks_missing_key_as_mismatch_not_as_pass():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(expected={"crashCount": 0}),))

    report = evaluate_scenario(spec, [_event(detail={})])

    assert report["operations"][0]["verdict"] == "failed"
    assert report["operations"][0]["mismatches"][0]["missing"] is True


def test_evaluate_is_not_tested_without_evidence():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(),))

    report = evaluate_scenario(spec, [])

    assert report["verdict"] == "not_tested"
    assert report["operations"][0]["verdict"] == "not_tested"


def test_evaluate_ignores_evidence_from_unrequired_source():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(sources=("ui",)),))

    report = evaluate_scenario(spec, [_event(source="log")])

    assert report["operations"][0]["verdict"] == "not_tested"


def test_evaluate_uses_latest_evidence_for_repeated_operation():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(),))

    report = evaluate_scenario(
        spec,
        [_event(detail={"dataReady": False}), _event(detail={"dataReady": True})],
    )

    assert report["operations"][0]["verdict"] == "passed"


def test_restore_and_collection_errors_fail_the_whole_scenario():
    spec = ScenarioSpec("run-1", "scenario-1", (_operation(),))

    restored = evaluate_scenario(spec, [_event()], restore_errors=["网络未恢复"])
    collected = evaluate_scenario(spec, [_event()], collection_errors=["debug_log: 超时"])

    assert restored["verdict"] == "failed"
    assert collected["verdict"] == "failed"
    assert restored["restoreErrors"] == ["网络未恢复"]
    assert collected["collectionErrors"] == ["debug_log: 超时"]


def test_evidence_store_appends_jsonl_and_exposes_events(tmp_path):
    store = EvidenceStore(tmp_path / "events.jsonl")

    store.append(_event())
    store.append(_event(operation_id="op-2"))

    assert [event.operation_id for event in store.events] == ["op-1", "op-2"]
    lines = (tmp_path / "events.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    assert json.loads(lines[0])["operationId"] == "op-1"


def test_write_scenario_report_creates_parent_and_writes_json(tmp_path):
    target = tmp_path / "nested" / "scenario-report.json"

    write_scenario_report(target, {"verdict": "passed"})

    assert json.loads(target.read_text(encoding="utf-8"))["verdict"] == "passed"


class _RecordingControl(ScenarioControlPlane):
    def __init__(self):
        self.revision = 0
        self.identity = None
        self.published = []
        self.restored = 0

    def publish(self, run_id, scenario_id, rules=()):
        self.identity = (run_id, scenario_id)
        self.revision += 1
        self.published.append(tuple(rules))
        return ScenarioControl(run_id, scenario_id, self.revision, tuple(rules))

    def restore(self):
        self.restored += 1
        self.revision += 1
        return ScenarioControl(*self.identity, self.revision, ())


def test_runner_publishes_control_passes_revision_and_collects_events(tmp_path):
    control = _RecordingControl()
    store = EvidenceStore(tmp_path / "events.jsonl")
    seen = []

    def execute(operation, *, control_revision):
        seen.append((operation.operation_id, control_revision))
        event = _event(operation.operation_id, revision=control_revision)
        return DriverObservation(events=(event,))

    runner = ScenarioRunner(
        control,
        CallbackUiDriver(execute),
        store=store,
        report_path=tmp_path / "scenario-report.json",
    )
    spec = ScenarioSpec("run-1", "scenario-1", (_operation("op-1"), _operation("op-2")))

    report = runner.run(spec)

    assert seen == [("op-1", 1), ("op-2", 1)]
    assert control.restored == 1
    assert [event.operation_id for event in store.events] == ["op-1", "op-2"]
    assert report["verdict"] == "passed"
    assert json.loads((tmp_path / "scenario-report.json").read_text(encoding="utf-8"))[
        "verdict"
    ] == "passed"


def test_runner_turns_driver_error_into_collection_error(tmp_path):
    def failing(operation, *, control_revision):
        return DriverObservation(error="页面未就绪")

    runner = ScenarioRunner(
        _RecordingControl(),
        CallbackUiDriver(failing),
        store=EvidenceStore(tmp_path / "events.jsonl"),
    )

    report = runner.run(ScenarioSpec("run-1", "scenario-1", (_operation(),)))

    assert report["verdict"] == "failed"
    assert report["collectionErrors"] == ["op-1: 页面未就绪"]


def test_runner_reports_restore_failure_instead_of_swallowing_it(tmp_path):
    class _BrokenRestore(_RecordingControl):
        def restore(self):
            raise RuntimeError("恢复失败")

    runner = ScenarioRunner(
        _BrokenRestore(),
        CallbackUiDriver(lambda operation, *, control_revision: DriverObservation()),
        store=EvidenceStore(tmp_path / "events.jsonl"),
    )

    report = runner.run(ScenarioSpec("run-1", "scenario-1", (_operation(),)))

    assert report["verdict"] == "failed"
    assert any("恢复失败" in item for item in report["collectionErrors"])


def test_control_plane_base_is_abstract():
    with pytest.raises(NotImplementedError):
        ScenarioControlPlane().publish("run-1", "scenario-1", ())
    with pytest.raises(NotImplementedError):
        ScenarioControlPlane().restore()
