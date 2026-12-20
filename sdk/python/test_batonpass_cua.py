"""Unit tests for the zero-dependency BatonPass Python CUA SDK (`batonpass_cua.py`).

Uses strictly `tempfile.TemporaryDirectory()` (never touches `~/.batonpass` or VM bundles).
"""

from __future__ import annotations

import base64
import contextlib
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
import threading
import unittest

SDK_ROOT = Path(__file__).resolve().parent
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from batonpass_cua import (  # noqa: E402
    ApprovalDeniedError,
    BatonPassCuaClient,
    BatonPassError,
    CoEditConflictError,
    CoEditDiffEvent,
    CoEditLock,
    ExecResult,
    GuestPermissionError,
    HostUnavailableError,
    HumanDelta,
    HumanTakeoverError,
    LiveHostEndpoint,
    LiveStateSecurityError,
    MAX_LIVE_STATE_BYTES,
    MembraneDrop,
    RecordedStep,
    RecoveryRequiredError,
    RewindDirective,
    RewindDirectiveError,
    Screenshot,
    SpatialDirective,
    SpatialDirectiveError,
    SpatialFence,
    SpatialFenceBlockedError,
    TimelineCheckpoint,
    TimelineSummary,
    _exchange_over_socket,
    read_verified_live_state,
)


def _create_temp_uds_socket(sock_path: Path, mode: int = 0o600) -> socket.socket | None:
    """Creates a real bound AF_UNIX socket if permitted in this environment, else returns None."""
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        srv.bind(str(sock_path))
        os.chmod(sock_path, mode)
        srv.listen(4)
        return srv
    except OSError:
        srv.close()
        return None


class TestLiveStateSecurity(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="bp-py-sec-")
        self.base = Path(self._tmp.name)
        self.state_dir = self.base / "state"
        self.state_dir.mkdir(mode=0o700)
        os.chmod(self.state_dir, 0o700)
        self.state_file = self.state_dir / "live.json"
        self.sock_path = self.state_dir / "ipc.sock"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_state(self, payload: dict, mode: int = 0o600) -> None:
        self.state_file.write_text(json.dumps(payload), encoding="utf-8")
        os.chmod(self.state_file, mode)

    def test_missing_state_raises_host_unavailable(self) -> None:
        with self.assertRaises(HostUnavailableError) as ctx:
            read_verified_live_state(self.state_dir / "missing.json")
        self.assertEqual(ctx.exception.code, "HOST_UNAVAILABLE")
        self.assertIn("BatonPass.app", str(ctx.exception))

    def test_rejects_broad_dir_and_symlink_dir(self) -> None:
        self._write_state({"pid": 123, "socketPath": str(self.sock_path), "token": "secret-tok"})
        os.chmod(self.state_dir, 0o755)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(self.state_file, verify_socket=False)

        os.chmod(self.state_dir, 0o700)
        sym_dir = self.base / "sym-dir"
        os.symlink(self.state_dir, sym_dir)
        # Symlink parent directory MUST be rejected via lexical abspath + lstat (not resolved away!)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(sym_dir / "live.json", verify_socket=False)

        sym_file = self.state_dir / "sym-live.json"
        os.symlink(self.state_file, sym_file)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(sym_file, verify_socket=False)

    def test_rejects_broad_file_0644_oversized_and_bad_schema(self) -> None:
        secret = "tok-super-secret-value-999"
        self._write_state({"pid": 123, "socketPath": str(self.sock_path), "token": secret}, mode=0o644)
        with self.assertRaises(LiveStateSecurityError) as ctx:
            read_verified_live_state(self.state_file, verify_socket=False)
        self.assertIn("0644", str(ctx.exception))
        self.assertNotIn(secret, str(ctx.exception))

        # Oversized > 64 KiB
        self.state_file.write_text(" " * (MAX_LIVE_STATE_BYTES + 16), encoding="utf-8")
        os.chmod(self.state_file, 0o600)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(self.state_file, verify_socket=False)

        # Invalid schema: relative socketPath, non-positive pid, empty token
        for bad in [
            {"pid": 0, "socketPath": str(self.sock_path), "token": "abc"},
            {"pid": True, "socketPath": str(self.sock_path), "token": "abc"},
            {"pid": 42, "socketPath": "relative.sock", "token": "abc"},
            {"pid": 42, "socketPath": str(self.sock_path), "token": "   "},
        ]:
            self._write_state(bad, mode=0o600)
            with self.assertRaises(LiveStateSecurityError):
                read_verified_live_state(self.state_file, verify_socket=False)

    def test_socket_verification_and_valid_live_state(self) -> None:
        secret = "tok-real-secret-42"
        self._write_state(
            {
                "pid": os.getpid(),
                "socketPath": str(self.sock_path),
                "token": secret,
                "principalId": "agent-local",
                "policyMode": "open-web",
            },
            mode=0o600,
        )

        # Regular file at socketPath MUST be rejected
        self.sock_path.write_text("not a socket", encoding="utf-8")
        os.chmod(self.sock_path, 0o600)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(self.state_file, verify_socket=True)
        self.sock_path.unlink()

        # Symlink at socketPath MUST be rejected
        target_file = self.state_dir / "dummy"
        target_file.write_text("x", encoding="utf-8")
        os.symlink(target_file, self.sock_path)
        with self.assertRaises(LiveStateSecurityError):
            read_verified_live_state(self.state_file, verify_socket=True)
        self.sock_path.unlink()

        # Real AF_UNIX socket: 0o666 rejected, 0o600 accepted and token redacted in repr()
        srv = _create_temp_uds_socket(self.sock_path, mode=0o666)
        if srv is not None:
            try:
                with self.assertRaises(LiveStateSecurityError):
                    read_verified_live_state(self.state_file, verify_socket=True)

                os.chmod(self.sock_path, 0o600)
                ep = read_verified_live_state(self.state_file, verify_socket=True)
                self.assertEqual(ep.pid, os.getpid())
                self.assertEqual(ep.socket_path, str(self.sock_path))
                self.assertEqual(ep.token, secret)
                self.assertEqual(ep.principal_id, "agent-local")
                self.assertNotIn(secret, repr(ep))
                self.assertIn("[REDACTED]", repr(ep))
            finally:
                srv.close()


class TestCuaClientProtocolAndCollaboration(unittest.TestCase):
    def test_full_human_takeover_wait_ack_delta_and_resume_cycle(self) -> None:
        calls: list[tuple[str, dict, float]] = []
        status_polls = 0
        floor_state = "Agent"
        epoch = 2
        acked_version = 0
        secret_token = "bearer-secret-never-leak-777"

        def mock_transport(ep: LiveHostEndpoint, payload: dict, timeout: float) -> dict:
            nonlocal status_polls, floor_state, epoch, acked_version
            self.assertEqual(payload["jsonrpc"], "2.0")
            self.assertEqual(payload["token"], secret_token)
            method = payload["method"]
            params = payload.get("params") or {}
            calls.append((method, params, timeout))

            if method == "vm.status":
                status_polls += 1
                # Simulate: poll 1 -> Human (blinded), poll 2 -> Reconciling with deltaVersion=1
                if floor_state == "Human" and status_polls >= 2:
                    floor_state = "Reconciling"
                    epoch = 3
                pending_delta = (
                    {
                        "deltaVersion": 1,
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-inst-1",
                        "epoch": epoch,
                        "capturedAt": 1700000000000,
                        "summary": "前景应用 Terminal → Safari；共享目录改动 2 处",
                        "beforeActiveApp": "Terminal",
                        "afterActiveApp": "Safari",
                        "changedApps": ["+Safari"],
                        "changedWindows": ["Safari: Docs"],
                        "folderChanges": [
                            {
                                "mountName": "repo",
                                "guestPath": "/Volumes/My Shared Files/repo",
                                "changedCount": 2,
                                "added": 1,
                                "modified": 1,
                                "deleted": 0,
                                "skippedGit": True,
                                "updatedAt": 1700000000000,
                            }
                        ],
                        "totalFolderChangedCount": 2,
                    }
                    if floor_state == "Reconciling"
                    else None
                )
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [
                            {"mountName": "repo", "guestPath": "/Volumes/My Shared Files/repo", "mode": "rw"}
                        ],
                        "floor": {
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-inst-1",
                            "epoch": epoch,
                            "globalFocusSeq": 2,
                            "docGen": 1,
                            "owner": "HUMAN" if floor_state == "Human" else "AGENT",
                            "state": floor_state,
                            "pendingDeltaVersion": 1 if floor_state == "Reconciling" else None,
                            "ackedDeltaVersion": acked_version,
                            "canAgentObserve": floor_state in ("Agent", "Reconciling"),
                            "canAgentAct": floor_state == "Agent",
                            "updatedAt": 1700000000000,
                        },
                        "pendingDelta": pending_delta,
                    },
                }

            if method == "vm.act":
                if floor_state != "Agent":
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-inst-1",
                            "epoch": epoch,
                            "idempotencyKey": params["idempotencyKey"],
                            "code": "FLOOR_PREEMPTED",
                            "message": "Human holds control of vm_macos",
                            "snapshot": {"state": floor_state, "epoch": epoch, "seatInstanceId": "vm-inst-1"},
                        },
                    }
                if params["epoch"] != epoch:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-inst-1",
                            "epoch": epoch,
                            "idempotencyKey": params["idempotencyKey"],
                            "code": "STALE_EPOCH",
                            "message": "Epoch mismatch",
                            "snapshot": {"state": floor_state, "epoch": epoch, "seatInstanceId": "vm-inst-1"},
                        },
                    }
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-inst-1",
                        "epoch": epoch,
                        "idempotencyKey": params["idempotencyKey"],
                        "snapshot": {"state": "Agent", "epoch": epoch, "seatInstanceId": "vm-inst-1"},
                    },
                }

            if method == "vm.floor.ack_delta":
                self.assertEqual(params["deltaVersion"], 1)
                floor_state = "Agent"
                acked_version = 1
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "floor": {
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-inst-1",
                            "epoch": epoch,
                            "state": "Agent",
                            "pendingDeltaVersion": None,
                            "ackedDeltaVersion": 1,
                            "canAgentObserve": True,
                            "canAgentAct": True,
                        },
                    },
                }

            raise AssertionError(f"Unexpected RPC method: {method}")

        client = BatonPassCuaClient(
            socket_path="/tmp/mock.sock",
            token=secret_token,
            transport=mock_transport,
        )
        self.assertNotIn(secret_token, repr(client))

        # Initial click auto-syncs epoch=2 and succeeds
        res1 = client.click(500, 300)
        self.assertTrue(res1["ok"])
        self.assertEqual(client.cached_epoch, 2)

        # Human clicks through the glass -> floor switches to Human -> next click raises HumanTakeoverError
        floor_state = "Human"
        status_polls = 0
        with self.assertRaises(HumanTakeoverError) as ctx:
            client.click(600, 400)
        self.assertEqual(ctx.exception.code, "FLOOR_PREEMPTED")
        self.assertEqual(ctx.exception.floor_state, "Human")

        # wait_until_ready polls through Human -> Reconciling -> auto-calls vm.floor.ack_delta -> returns HumanDelta!
        delta = client.wait_until_ready(poll_interval=0.05, timeout=2.0, auto_ack_delta=True)
        self.assertIsInstance(delta, HumanDelta)
        assert delta is not None
        self.assertEqual(delta.delta_version, 1)
        self.assertEqual(delta.epoch, 3)
        self.assertEqual(delta.after_active_app, "Safari")
        self.assertEqual(delta.total_folder_changed_count, 2)
        self.assertEqual(client.cached_epoch, 3)

        # Next click automatically uses updated epoch=3 and succeeds!
        res2 = client.click(720, 420)
        self.assertTrue(res2["ok"])
        act_calls = [p for m, p, _ in calls if m == "vm.act"]
        self.assertEqual(act_calls[-1]["epoch"], 3)

    def test_all_9_act_actions_screenshot_save_and_exec_decisions(self) -> None:
        recorded: list[tuple[str, dict, float]] = []
        fake_jpeg = b"\xff\xd8\xff\xe0fake-jpeg-bytes"

        def mock_transport(_ep: LiveHostEndpoint, payload: dict, timeout: float) -> dict:
            method = payload["method"]
            params = payload.get("params") or {}
            recorded.append((method, params, timeout))

            if method == "vm.status":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [],
                        "floor": {"seatId": "vm_macos", "seatInstanceId": "inst-9", "epoch": 5, "state": "Agent"},
                    },
                }
            if method == "vm.observe":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "seatId": "vm_macos",
                        "seatInstanceId": "inst-9",
                        "epoch": 5,
                        "state": "Agent",
                        "screenshot": {
                            "mimeType": "image/jpeg",
                            "base64": base64.b64encode(fake_jpeg).decode("ascii"),
                            "displayWidth": 1440,
                            "displayHeight": 900,
                            "imageWidth": 1280,
                            "imageHeight": 800,
                            "scale": 2.0,
                        },
                    },
                }
            if method == "vm.act":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "seatId": "vm_macos",
                        "seatInstanceId": "inst-9",
                        "epoch": 5,
                        "idempotencyKey": params["idempotencyKey"],
                    },
                }
            if method == "vm.exec":
                cmd = params["command"]
                if "rm -rf /" in cmd:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "epoch": 5,
                            "idempotencyKey": params["idempotencyKey"],
                            "decision": "DENY",
                            "risk": {"decision": "DENY", "ruleId": "vm-deny-catastrophic-wipe", "riskLevel": "critical", "reason": "denied"},
                            "code": "COMMAND_DENIED",
                            "message": "Command denied by policy",
                        },
                    }
                if "sudo" in cmd:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "epoch": 5,
                            "idempotencyKey": params["idempotencyKey"],
                            "decision": "HOLD",
                            "approvalTxId": "tx-hold-99",
                            "code": "APPROVAL_REJECTED",
                            "message": "Human rejected on Commit Card",
                        },
                    }
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "seatId": "vm_macos",
                        "epoch": 5,
                        "idempotencyKey": params["idempotencyKey"],
                        "decision": "ALLOW",
                        "exitCode": 0,
                        "stdout": "hello-vm\n",
                        "stderr": "",
                        "stdoutTruncated": False,
                        "stderrTruncated": False,
                        "timedOut": False,
                        "durationMs": 14,
                    },
                }
            raise AssertionError(f"Unexpected method {method}")

        client = BatonPassCuaClient(socket_path="/tmp/mock.sock", token="tok-1", transport=mock_transport)

        # Screenshot + save + symlink protection
        with tempfile.TemporaryDirectory(prefix="bp-py-shot-") as tmpdir:
            out_file = Path(tmpdir) / "shot.jpg"
            shot = client.screenshot(max_width=1280, save_path=out_file)
            self.assertIsInstance(shot, Screenshot)
            self.assertEqual(shot.display_width, 1440)
            self.assertEqual(shot.display_height, 900)
            self.assertEqual(out_file.read_bytes(), fake_jpeg)

            sym_out = Path(tmpdir) / "sym.jpg"
            os.symlink(out_file, sym_out)
            with self.assertRaises(LiveStateSecurityError):
                shot.save(sym_out)

        # All 9 vm.act helpers
        client.click(10, 20, button="right")
        client.double_click(30, 40)
        client.move(50, 60)
        client.drag(10, 10, 200, 200, duration_ms=300)
        client.scroll(100, 100, delta_x=0, delta_y=-120)
        client.type_text("hello")
        client.hotkey(" ", modifiers=("command",))
        client.open_app("Calculator")
        client.wait(250)

        act_kinds = [p["action"]["kind"] for m, p, _ in recorded if m == "vm.act"]
        self.assertEqual(
            act_kinds,
            ["click", "double_click", "move", "drag", "scroll", "type", "hotkey", "open_app", "wait"],
        )

        # exec_command: ALLOW, DENY, HOLD rejected + generous IPC timeout >= 300s
        ok_exec = client.exec_command("echo hello-vm", cwd="/tmp", timeout_ms=10_000)
        self.assertIsInstance(ok_exec, ExecResult)
        self.assertEqual(ok_exec.exit_code, 0)
        self.assertEqual(ok_exec.stdout, "hello-vm\n")
        exec_timeouts = [t for m, _, t in recorded if m == "vm.exec"]
        self.assertGreaterEqual(exec_timeouts[-1], 300.0)

        with self.assertRaises(ApprovalDeniedError) as deny_ctx:
            client.exec_command("rm -rf /")
        self.assertEqual(deny_ctx.exception.code, "COMMAND_DENIED")
        self.assertEqual(deny_ctx.exception.decision, "DENY")

        with self.assertRaises(ApprovalDeniedError) as rej_ctx:
            client.exec_command("sudo ls")
        self.assertEqual(rej_ctx.exception.code, "APPROVAL_REJECTED")
        self.assertEqual(rej_ctx.exception.approval_tx_id, "tx-hold-99")

    def test_auto_reconnect_across_host_restart_and_token_redaction(self) -> None:
        secret_v1 = "secret-token-host-v1"
        secret_v2 = "secret-token-host-v2"
        gen = [1]

        def resolve_ep() -> LiveHostEndpoint:
            if gen[0] == 1:
                return LiveHostEndpoint(pid=1001, socket_path="/tmp/host-v1.sock", token=secret_v1)
            return LiveHostEndpoint(pid=1002, socket_path="/tmp/host-v2.sock", token=secret_v2)

        def flaky_transport(ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            if ep.token == secret_v1:
                # Simulate host v1 just restarted as v2 with rotated token
                gen[0] = 2
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "error": {
                        "code": -32001,
                        "message": f"Unauthorized token {secret_v1}",
                        "data": {"errorCode": "UNAUTHORIZED"},
                    },
                }
            if payload["method"] == "vm.observe":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "error": {
                        "code": -32010,
                        "message": f"SCREEN_RECORDING_DENIED leaked={secret_v2}",
                        "data": {"errorCode": "SCREEN_RECORDING_DENIED"},
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {"seats": [{"seatId": "seat-1", "floor": {"epoch": 1, "seatInstanceId": "w1", "docGen": 1}}]},
            }

        client = BatonPassCuaClient(endpoint_resolver=resolve_ep, transport=flaky_transport)
        # First call hits v1 UNAUTHORIZED -> re-resolves v2 -> transparently succeeds!
        seats = client.web_list()
        self.assertEqual(len(seats), 1)
        self.assertEqual(seats[0]["seatId"], "seat-1")

        # Error from v2 MUST redact secret_v2 AND map SCREEN_RECORDING_DENIED -> GuestPermissionError
        with self.assertRaises(GuestPermissionError) as ctx:
            client.observe(want=("screenshot",))
        self.assertNotIn(secret_v2, str(ctx.exception))
        self.assertIn("[REDACTED]", str(ctx.exception))

    def test_real_uds_jsonrpc_loopback_when_permitted(self) -> None:
        """Tests the actual AF_UNIX JSON-RPC wire path end-to-end when OS sandbox permits UDS connect."""
        with tempfile.TemporaryDirectory(prefix="bp-py-uds-") as tmpdir:
            state_dir = Path(tmpdir) / "s"
            state_dir.mkdir(mode=0o700)
            os.chmod(state_dir, 0o700)
            sock_path = state_dir / "ipc.sock"
            state_file = state_dir / "live.json"
            token = "uds-wire-token-secret-123"

            srv = _create_temp_uds_socket(sock_path, mode=0o600)
            if srv is None:
                self.skipTest("AF_UNIX bind not permitted in current environment")

            state_file.write_text(
                json.dumps({"pid": os.getpid(), "socketPath": str(sock_path), "token": token}),
                encoding="utf-8",
            )
            os.chmod(state_file, 0o600)

            server_err: list[Exception] = []

            def serve_once() -> None:
                try:
                    srv.settimeout(3.0)
                    conn, _ = srv.accept()
                    with conn:
                        raw = conn.recv(65536).decode("utf-8").strip()
                        req = json.loads(raw)
                        assert req["token"] == token
                        resp = {
                            "jsonrpc": "2.0",
                            "id": req["id"],
                            "result": {
                                "state": "running",
                                "guestConnected": True,
                                "guestPermissions": {"accessibility": True, "screenRecording": True},
                                "sharedFolders": [],
                                "floor": {"seatId": "vm_macos", "seatInstanceId": "uds-1", "epoch": 7, "state": "Agent"},
                            },
                        }
                        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                except Exception as exc:
                    server_err.append(exc)
                finally:
                    srv.close()

            t = threading.Thread(target=serve_once, daemon=True)
            t.start()

            client = BatonPassCuaClient(state_path=state_file)
            try:
                st = client.status()
            except HostUnavailableError as exc:
                # Inside Standard Sandbox Mode on macOS, AF_UNIX connect() returns EPERM;
                # skip gracefully while keeping full security & protocol coverage above!
                if "Operation not permitted" in str(exc) or "EPERM" in str(exc):
                    srv.close()
                    self.skipTest("AF_UNIX connect blocked by macOS sandbox (EPERM)")
                raise
            finally:
                t.join(timeout=2.0)

            self.assertEqual(server_err, [])
            self.assertEqual(st["state"], "running")
            self.assertEqual(client.cached_epoch, 7)

    def test_af_unix_socketpair_wire_framing_chunking_timeout_and_web_helpers(self) -> None:
        """Exercises real AF_UNIX socketpair wire framing (sandbox-safe) + Web seat & outbox helpers."""
        secret = "socketpair-secret-tok-555"

        # 1. Chunked newline-delimited AF_UNIX JSON-RPC response via socketpair
        c_sock, s_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            def responder() -> None:
                try:
                    raw = s_sock.recv(65536).decode("utf-8").strip()
                    req = json.loads(raw)
                    assert req["token"] == secret
                    body = json.dumps(
                        {"jsonrpc": "2.0", "id": req["id"], "result": {"ok": True, "echo": req["method"]}}
                    ) + "\n"
                    # Deliver in fragmented chunks to verify framing reassembly
                    mid = len(body) // 2
                    s_sock.sendall(body[:mid].encode("utf-8"))
                    s_sock.sendall(body[mid:].encode("utf-8"))
                finally:
                    s_sock.close()

            t = threading.Thread(target=responder, daemon=True)
            t.start()
            resp = _exchange_over_socket(
                c_sock,
                {"jsonrpc": "2.0", "id": 11, "token": secret, "method": "vm.status", "params": {}},
                secret,
                2.0,
            )
            t.join(timeout=2.0)
            self.assertEqual(resp["id"], 11)
            self.assertEqual(resp["result"], {"ok": True, "echo": "vm.status"})
        finally:
            c_sock.close()

        # 2. Timeout path raises HostUnavailableError(code='IPC_TIMEOUT') without leaking token
        c_sock2, s_sock2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            with self.assertRaises(HostUnavailableError) as t_ctx:
                _exchange_over_socket(
                    c_sock2,
                    {"jsonrpc": "2.0", "id": 12, "token": secret, "method": "vm.observe", "params": {}},
                    secret,
                    0.08,
                )
            self.assertEqual(t_ctx.exception.code, "IPC_TIMEOUT")
            self.assertNotIn(secret, str(t_ctx.exception))
        finally:
            c_sock2.close()
            s_sock2.close()

        # 2b. NaN/Infinity rejected cleanly (allow_nan=False) & write BrokenPipe -> HostUnavailableError(IPC_CLOSED)
        c_sock3, s_sock3 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            with self.assertRaises(BatonPassError) as nan_ctx:
                _exchange_over_socket(
                    c_sock3,
                    {"jsonrpc": "2.0", "id": 13, "token": secret, "method": "vm.act", "params": {"x": float("nan")}},
                    secret,
                    1.0,
                )
            self.assertEqual(nan_ctx.exception.code, "INVALID_PARAMS")
            self.assertNotIn(secret, str(nan_ctx.exception))

            # Peer closes before write -> sendall raises BrokenPipeError -> mapped to HostUnavailableError(IPC_CLOSED)
            s_sock3.close()
            with self.assertRaises(HostUnavailableError) as bp_ctx:
                _exchange_over_socket(
                    c_sock3,
                    {"jsonrpc": "2.0", "id": 14, "token": secret, "method": "vm.status", "params": {"pad": "x" * 262144}},
                    secret,
                    1.0,
                )
            self.assertEqual(bp_ctx.exception.code, "IPC_CLOSED")
            self.assertNotIn(secret, str(bp_ctx.exception))
        finally:
            c_sock3.close()

        # 3. Web seat + outbox convenience wrappers
        seen: list[tuple[str, dict]] = []

        def web_transport(_ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            m = payload["method"]
            p = payload.get("params") or {}
            seen.append((m, p))
            if m == "seat.open":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "seat": {
                            "seatId": "seat-w1",
                            "floor": {"epoch": 1, "seatInstanceId": "wi-1", "docGen": 2, "state": "Agent"},
                        }
                    },
                }
            if m == "observe":
                return {"jsonrpc": "2.0", "id": payload["id"], "result": {"seatId": "seat-w1", "epoch": 1, "docGen": 3, "url": "https://example.com"}}
            if m == "act":
                return {"jsonrpc": "2.0", "id": payload["id"], "result": {"ok": True, "epoch": 1, "docGen": 3}}
            if m == "outbox.list":
                return {"jsonrpc": "2.0", "id": payload["id"], "result": {"transactions": [{"txId": "tx-1"}]}}
            if m == "outbox.get":
                return {"jsonrpc": "2.0", "id": payload["id"], "result": {"transaction": {"txId": p["txId"], "status": "held"}}}
            if m == "seat.close":
                return {"jsonrpc": "2.0", "id": payload["id"], "result": {"closed": True}}
            raise AssertionError(m)

        wc = BatonPassCuaClient(socket_path="/tmp/mock.sock", token=secret, transport=web_transport)
        opened = wc.web_open("https://example.com", title="Demo")
        self.assertEqual(opened["seat"]["seatId"], "seat-w1")
        obs = wc.web_observe("seat-w1", want=("url", "title"))
        self.assertEqual(obs["docGen"], 3)
        act_res = wc.web_act("seat-w1", {"kind": "click", "x": 10, "y": 20})
        self.assertTrue(act_res["ok"])
        act_params = [p for m, p in seen if m == "act"][0]
        self.assertEqual(act_params["epoch"], 1)
        self.assertEqual(act_params["docGen"], 3)
        self.assertEqual(len(wc.outbox_list("vm_macos")), 1)
        self.assertEqual(wc.outbox_get("tx-1")["status"], "held")
        self.assertTrue(wc.web_close("seat-w1")["closed"])

    def test_wave1_semantic_human_delta_and_gui_hold_approval_error_mapping(self) -> None:
        """Verifies Wave 1 HumanDelta semantic fields and click/double_click/hotkey HOLD & takeover exceptions."""
        raw_delta = {
            "deltaVersion": 2,
            "seatId": "vm_macos",
            "seatInstanceId": "vm-inst-w1",
            "epoch": 4,
            "capturedAt": 1700000001000,
            "summary": "TextEdit 标题改动 + 1 处密码脱敏",
            "beforeActiveApp": "Notes",
            "afterActiveApp": "TextEdit",
            "changedApps": ["+TextEdit"],
            "changedWindows": ["TextEdit: draft.txt"],
            "folderChanges": [],
            "totalFolderChangedCount": 0,
            "beforeFocused": {"appName": "Notes", "role": "AXTextArea", "label": "Body"},
            "afterFocused": {"appName": "TextEdit", "role": "AXTextArea", "label": "Document", "value": "Updated draft"},
            "textChanges": [
                {
                    "appName": "TextEdit",
                    "role": "AXTextArea",
                    "label": "Document",
                    "beforeValue": "Old draft",
                    "afterValue": "Updated draft",
                }
            ],
            "pinnedHumanEdits": ["TextEdit/Document: Old draft → Updated draft"],
            "privacyRedacted": True,
        }
        delta = HumanDelta.from_dict(raw_delta)
        self.assertEqual(delta.before_focused["appName"], "Notes")
        self.assertEqual(delta.after_focused["value"], "Updated draft")
        self.assertEqual(len(delta.text_changes), 1)
        self.assertEqual(delta.text_changes[0]["afterValue"], "Updated draft")
        self.assertEqual(delta.pinned_human_edits, ("TextEdit/Document: Old draft → Updated draft",))
        self.assertTrue(delta.privacy_redacted)

        # Verify click / double_click / hotkey exception mapping matches exec_command
        responses = [
            {
                "ok": False,
                "seatId": "vm_macos",
                "epoch": 4,
                "idempotencyKey": "k1",
                "decision": "HOLD",
                "approvalTxId": "tx-gui-1",
                "risk": {"decision": "HOLD", "ruleId": "vm-gui-destructive-action", "riskLevel": "high", "reason": "Delete"},
                "code": "APPROVAL_DENIED",
                "message": "Human denied Delete click",
            },
            {
                "ok": False,
                "seatId": "vm_macos",
                "epoch": 4,
                "idempotencyKey": "k2",
                "decision": "HOLD",
                "approvalTxId": "tx-gui-2",
                "code": "APPROVAL_TIMEOUT",
                "message": "Spotlight approval timed out",
            },
            {
                "ok": False,
                "seatId": "vm_macos",
                "epoch": 5,
                "idempotencyKey": "k3",
                "decision": "HOLD",
                "approvalTxId": "tx-gui-3",
                "code": "APPROVAL_CANCELLED_TAKEOVER",
                "message": "Human chose 'I will take over'",
                "snapshot": {"state": "Human", "epoch": 5, "seatInstanceId": "vm-inst-w1"},
            },
            {
                "ok": False,
                "seatId": "vm_macos",
                "epoch": 5,
                "idempotencyKey": "k4",
                "code": "HUMAN_TAKEOVER_ACTIVE",
                "message": "Hover brake upgraded to human takeover",
                "snapshot": {"state": "Human", "epoch": 5, "seatInstanceId": "vm-inst-w1"},
            },
        ]
        idx = [0]
        seen_timeouts: list[float] = []

        def gui_transport(_ep: LiveHostEndpoint, payload: dict, timeout: float) -> dict:
            if payload["method"] == "vm.status":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [],
                        "floor": {"seatId": "vm_macos", "seatInstanceId": "vm-inst-w1", "epoch": 4, "state": "Agent"},
                    },
                }
            seen_timeouts.append(timeout)
            r = responses[idx[0]]
            idx[0] += 1
            return {"jsonrpc": "2.0", "id": payload["id"], "result": r}

        c = BatonPassCuaClient(socket_path="/tmp/mock.sock", token="tok-w1", transport=gui_transport)
        with self.assertRaises(ApprovalDeniedError) as d1:
            c.click(400, 300)
        self.assertEqual(d1.exception.code, "APPROVAL_DENIED")
        self.assertEqual(d1.exception.approval_tx_id, "tx-gui-1")
        self.assertEqual(d1.exception.risk["ruleId"], "vm-gui-destructive-action")
        self.assertGreaterEqual(seen_timeouts[-1], 180.0)

        with self.assertRaises(ApprovalDeniedError) as d2:
            c.double_click(410, 310)
        self.assertEqual(d2.exception.code, "APPROVAL_TIMEOUT")

        with self.assertRaises(HumanTakeoverError) as d3:
            c.hotkey("return", modifiers=("command",))
        self.assertEqual(d3.exception.code, "APPROVAL_CANCELLED_TAKEOVER")
        self.assertEqual(d3.exception.floor_state, "Human")
        self.assertEqual(c.cached_epoch, 5)

        with self.assertRaises(HumanTakeoverError) as d4:
            c.click(420, 320)
        self.assertEqual(d4.exception.code, "HUMAN_TAKEOVER_ACTIVE")

    def test_wave2_spatial_fences_directives_ack_and_demo_tour_handlers(self) -> None:
        """Verifies Wave 2 SpatialFence/SpatialDirective helpers, exceptions, ack_directives, and demo tour."""
        fence_allow = {
            "id": "fence-allow-1",
            "kind": "allow",
            "rect": {"nx": 0.1, "ny": 0.1, "nw": 0.4, "nh": 0.4},
            "pixelBounds": {"x": 144, "y": 90, "width": 576, "height": 360},
            "label": "编辑区",
            "createdAt": 1700000002000,
        }
        fence_deny = {
            "id": "fence-deny-1",
            "kind": "deny",
            "rect": {"nx": 0.7, "ny": 0.7, "nw": 0.2, "nh": 0.2},
            "label": "删除按钮禁区",
            "createdAt": 1700000002100,
        }
        dir_pending = {
            "id": "dir-1",
            "rect": {"nx": 0.25, "ny": 0.25, "nw": 0.1, "nh": 0.1},
            "pixelBounds": {"x": 360, "y": 225, "width": 144, "height": 90},
            "instruction": "点这里的新建草稿按钮",
            "controlsInBox": [
                {"role": "AXButton", "label": "新建草稿", "bounds": {"x": 380, "y": 240, "width": 88, "height": 30}, "enabled": True}
            ],
            "status": "pending",
            "createdAt": 1700000002200,
            "privacyRedacted": False,
        }
        dir_acked = {
            "id": "dir-0",
            "rect": {"nx": 0.05, "ny": 0.05, "nw": 0.1, "nh": 0.1},
            "instruction": "已完成指引",
            "controlsInBox": [],
            "status": "acknowledged",
            "createdAt": 1700000001900,
        }

        seen_calls: list[tuple[str, dict]] = []
        acked_ids: set[str] = set()

        def spatial_transport(_ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            method = payload["method"]
            params = payload.get("params") or {}
            seen_calls.append((method, params))
            if method == "vm.status":
                dirs = [
                    {**dir_pending, "status": "acknowledged" if "dir-1" in acked_ids else "pending"},
                    dir_acked,
                ]
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [],
                        "floor": {"seatId": "vm_macos", "seatInstanceId": "vm-w2", "epoch": 8, "state": "Agent"},
                        "spatialFences": [fence_allow, fence_deny],
                        "activeDirectives": dirs,
                    },
                }
            if method == "vm.observe":
                for did in params.get("ackDirectiveIds") or []:
                    acked_ids.add(did)
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w2",
                        "epoch": 8,
                        "state": "Agent",
                        "spatialFences": [fence_allow, fence_deny],
                        "activeDirectives": [{**dir_pending, "status": "acknowledged"}, dir_acked],
                    },
                }
            if method == "vm.act":
                for did in params.get("ackDirectiveIds") or []:
                    acked_ids.add(did)
                action = params["action"]
                # First call without ack -> simulate HUMAN_DIRECTIVE_PENDING via VmActResult
                if "dir-1" not in acked_ids:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-w2",
                            "epoch": 8,
                            "idempotencyKey": params["idempotencyKey"],
                            "code": "HUMAN_DIRECTIVE_PENDING",
                            "message": "1 pending human spatial directive requires acknowledgment",
                            "directives": [dir_pending],
                        },
                    }
                # Point inside red zone -> simulate SPATIAL_FENCE_BLOCKED via VmActResult
                if action.get("kind") in ("click", "move") and float(action.get("x", 0)) >= 1000:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-w2",
                            "epoch": 8,
                            "idempotencyKey": params["idempotencyKey"],
                            "code": "SPATIAL_FENCE_BLOCKED",
                            "message": "目标点命中红区禁触围栏「删除按钮禁区」",
                            "geofence": {
                                "allowed": False,
                                "blockedBy": "deny_fence",
                                "fenceId": "fence-deny-1",
                                "fenceKind": "deny",
                                "fenceLabel": "删除按钮禁区",
                                "reason": "目标点命中红区禁触围栏「删除按钮禁区」",
                                "attemptedPoint": {"x": action["x"], "y": action["y"]},
                            },
                        },
                    }
                # Test JSON-RPC error path for SPATIAL_FENCE_BLOCKED too
                if action.get("kind") == "drag":
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "error": {
                            "code": -32010,
                            "message": "拖拽轨迹横穿红区禁触围栏",
                            "data": {
                                "errorCode": "SPATIAL_FENCE_BLOCKED",
                                "geofence": {
                                    "allowed": False,
                                    "blockedBy": "deny_fence",
                                    "fenceId": "fence-deny-1",
                                    "fenceKind": "deny",
                                    "fenceLabel": "删除按钮禁区",
                                    "attemptedPoint": {"x": 1100, "y": 700},
                                },
                            },
                        },
                    }
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w2",
                        "epoch": 8,
                        "idempotencyKey": params["idempotencyKey"],
                    },
                }
            raise AssertionError(f"Unexpected RPC {method}")

        client = BatonPassCuaClient(socket_path="/tmp/mock.sock", token="tok-w2", transport=spatial_transport)

        # 1. Read-only helpers: spatial_fences() & pending_directives()
        fences = client.spatial_fences()
        self.assertEqual(len(fences), 2)
        self.assertIsInstance(fences[0], SpatialFence)
        self.assertEqual(fences[0].kind, "allow")
        self.assertEqual(fences[0].center_pixels(1440, 900), (432, 270))
        self.assertEqual(fences[1].center_pixels(1440, 900), (1152, 720))

        pending = client.pending_directives()
        self.assertEqual(len(pending), 1)
        self.assertIsInstance(pending[0], SpatialDirective)
        self.assertEqual(pending[0].id, "dir-1")
        self.assertEqual(pending[0].center_pixels(1440, 900), (432, 270))
        self.assertEqual(pending[0].controls_in_box[0]["label"], "新建草稿")

        # 2. Unacknowledged directive blocks vm.act with SpatialDirectiveError(.directives)
        with self.assertRaises(SpatialDirectiveError) as dir_ctx:
            client.move(400, 300)
        self.assertEqual(dir_ctx.exception.code, "HUMAN_DIRECTIVE_PENDING")
        self.assertEqual(len(dir_ctx.exception.directives), 1)
        self.assertEqual(dir_ctx.exception.directives[0].instruction, "点这里的新建草稿按钮")

        # 3. ack_directives calls vm.observe with want=[] & ackDirectiveIds=['dir-1'] (zero screenshot overhead)
        client.ack_directives(["dir-1"])
        obs_calls = [p for m, p in seen_calls if m == "vm.observe"]
        self.assertEqual(obs_calls[-1]["want"], [])
        self.assertEqual(obs_calls[-1]["ackDirectiveIds"], ["dir-1"])
        self.assertEqual(client.pending_directives(), [])

        # 4. Inline ack_directive_ids on act() forwards ackDirectiveIds cleanly
        client.click(300, 200, ack_directive_ids=["dir-1"])
        act_calls = [p for m, p in seen_calls if m == "vm.act"]
        self.assertEqual(act_calls[-1]["ackDirectiveIds"], ["dir-1"])

        # 5. SpatialFenceBlockedError from VmActResult & JSON-RPC error paths
        with self.assertRaises(SpatialFenceBlockedError) as fence_ctx:
            client.click(1100, 700)
        self.assertEqual(fence_ctx.exception.code, "SPATIAL_FENCE_BLOCKED")
        self.assertEqual(fence_ctx.exception.blocked_by, "deny_fence")
        self.assertEqual(fence_ctx.exception.fence_id, "fence-deny-1")
        self.assertEqual(fence_ctx.exception.fence_label, "删除按钮禁区")
        self.assertEqual(fence_ctx.exception.attempted_point, {"x": 1100.0, "y": 700.0})

        with self.assertRaises(SpatialFenceBlockedError) as drag_ctx:
            client.drag(200, 200, 1200, 800)
        self.assertEqual(drag_ctx.exception.fence_id, "fence-deny-1")

        # 6. Interactive tour demo helper handles SpatialDirectiveError (acks + steers to center) & SpatialFenceBlockedError (bypasses)
        demo_path = SDK_ROOT / "examples" / "demo_visual_cua.py"
        spec = importlib.util.spec_from_file_location("demo_visual_cua_testmod", demo_path)
        assert spec and spec.loader
        demo_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(demo_mod)

        acked_ids.clear()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok_dir = demo_mod._safe_step(client, "路径点1", lambda: client.move(400, 300), disp_w=1440, disp_h=900)
            ok_blocked = demo_mod._safe_step(client, "路径点红区", lambda: client.move(1150, 720), disp_w=1440, disp_h=900)
        out_text = buf.getvalue()
        self.assertTrue(ok_dir)
        self.assertFalse(ok_blocked)
        self.assertIn("dir-1", acked_ids)
        self.assertIn("新建草稿", out_text)
        self.assertIn("(432, 270)", out_text)
        self.assertIn("删除按钮禁区", out_text)
        # Verify demo steered cyan cursor directly to directive center (432, 270)
        moved_coords = [
            (p["action"]["x"], p["action"]["y"])
            for m, p in seen_calls
            if m == "vm.act" and p["action"]["kind"] == "move"
        ]
        self.assertIn((432.0, 270.0), moved_coords)

    def test_wave3_permeable_file_membrane_coedit_conflict_and_demo_tour(self) -> None:
        """Verifies Wave 3 MembraneDrop/CoEditLock/CoEditDiffEvent, CoEditConflictError, ack_membrane, and demo."""
        drop_item = {
            "id": "drop_1a2b3c4d",
            "fileName": "Q4-Summary.pdf",
            "guestPath": "/Volumes/My Shared Files/BatonPass Inbox/Q4-Summary.pdf",
            "isDirectory": False,
            "sizeBytes": 18432,
            "cloneMethod": "apfs_clone",
            "status": "pending",
            "droppedAt": 1700000003000,
        }
        lock_item = {
            "guestPath": "/Volumes/My Shared Files/Project/budget.xlsx",
            "mountName": "Project",
            "relativePath": "budget.xlsx",
            "reason": "editor_lock",
            "lockedAt": 1700000003100,
            "expiresAt": 1700000063100,
        }
        diff_item = {
            "id": "coedit_99887766",
            "guestPath": "/Volumes/My Shared Files/Project/notes.md",
            "mountName": "Project",
            "relativePath": "notes.md",
            "changeType": "modified",
            "summary": "宿主机保存文本 (+1/-1 行)",
            "diffPreview": "- Price: 100\n+ Price: 88",
            "privacyRedacted": False,
            "status": "pending",
            "capturedAt": 1700000003200,
        }

        seen_calls: list[tuple[str, dict]] = []
        acked_drops: set[str] = set()
        acked_coedits: set[str] = set()

        def membrane_transport(_ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            method = payload["method"]
            params = payload.get("params") or {}
            seen_calls.append((method, params))
            if method == "vm.status":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [],
                        "floor": {"seatId": "vm_macos", "seatInstanceId": "vm-w3", "epoch": 11, "state": "Agent"},
                        "membrane": {
                            "inboxMountName": "BatonPass Inbox",
                            "inboxGuestRoot": "/Volumes/My Shared Files/BatonPass Inbox",
                            "drops": [
                                {**drop_item, "status": "acknowledged" if drop_item["id"] in acked_drops else "pending"}
                            ],
                            "activeLocks": [lock_item],
                            "recentDiffs": [
                                {**diff_item, "status": "acknowledged" if diff_item["id"] in acked_coedits else "pending"}
                            ],
                        },
                    },
                }
            if method == "vm.observe":
                for d_id in params.get("ackDropIds") or []:
                    acked_drops.add(d_id)
                for c_id in params.get("ackCoEditIds") or []:
                    acked_coedits.add(c_id)
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w3",
                        "epoch": 11,
                        "state": "Agent",
                    },
                }
            if method == "vm.exec":
                cmd = params.get("command") or ""
                if "budget.xlsx" in cmd:
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": False,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-w3",
                            "epoch": 11,
                            "idempotencyKey": params["idempotencyKey"],
                            "code": "COEDIT_CONFLICT",
                            "message": "协编防撞拦截：/Volumes/My Shared Files/Project/budget.xlsx 正处于宿主机编辑器锁定",
                            "coEditLock": lock_item,
                        },
                    }
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "error": {
                        "code": -32010,
                        "message": "COEDIT_CONFLICT via JSON-RPC error",
                        "data": {"errorCode": "COEDIT_CONFLICT", "coEditLock": lock_item},
                    },
                }
            raise AssertionError(f"Unexpected RPC {method}")

        client = BatonPassCuaClient(socket_path="/tmp/mock.sock", token="tok-w3", transport=membrane_transport)

        # 1. membrane_state() returns typed MembraneDrop / CoEditLock / CoEditDiffEvent
        mem = client.membrane_state()
        self.assertEqual(mem["inbox_mount_name"], "BatonPass Inbox")
        self.assertEqual(len(mem["drops"]), 1)
        self.assertIsInstance(mem["drops"][0], MembraneDrop)
        self.assertEqual(mem["drops"][0].file_name, "Q4-Summary.pdf")
        self.assertEqual(mem["drops"][0].clone_method, "apfs_clone")

        self.assertEqual(len(mem["active_locks"]), 1)
        self.assertIsInstance(mem["active_locks"][0], CoEditLock)
        self.assertEqual(mem["active_locks"][0].reason, "editor_lock")

        self.assertEqual(len(mem["recent_diffs"]), 1)
        self.assertIsInstance(mem["recent_diffs"][0], CoEditDiffEvent)
        self.assertEqual(mem["recent_diffs"][0].diff_preview, "- Price: 100\n+ Price: 88")

        # 2. ack_membrane sends want=[] + ackDropIds + ackCoEditIds (zero screenshot overhead)
        client.ack_membrane(drop_ids=[drop_item["id"]], coedit_ids=[diff_item["id"]])
        obs_calls = [p for m, p in seen_calls if m == "vm.observe"]
        self.assertEqual(obs_calls[-1]["want"], [])
        self.assertEqual(obs_calls[-1]["ackDropIds"], ["drop_1a2b3c4d"])
        self.assertEqual(obs_calls[-1]["ackCoEditIds"], ["coedit_99887766"])

        # 3. CoEditConflictError maps from both VmExecResult and JSON-RPC error paths
        with self.assertRaises(CoEditConflictError) as c1:
            client.exec_command('echo x > "/Volumes/My Shared Files/Project/budget.xlsx"')
        self.assertEqual(c1.exception.code, "COEDIT_CONFLICT")
        self.assertIsInstance(c1.exception.lock, CoEditLock)
        self.assertEqual(c1.exception.guest_path, lock_item["guestPath"])
        self.assertEqual(c1.exception.reason, "editor_lock")

        with self.assertRaises(CoEditConflictError) as c2:
            client.exec_command("echo other")
        self.assertEqual(c2.exception.guest_path, lock_item["guestPath"])

        # 4. Demo helper prints drop & co-edit diff and auto-acknowledges cleanly
        demo_path = SDK_ROOT / "examples" / "demo_visual_cua.py"
        spec = importlib.util.spec_from_file_location("demo_visual_cua_w3_testmod", demo_path)
        assert spec and spec.loader
        demo_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(demo_mod)

        acked_drops.clear()
        acked_coedits.clear()
        seen_locks: set[str] = set()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            demo_mod._poll_and_ack_membrane(client, seen_locks)
        out = buf.getvalue()
        self.assertIn("Q4-Summary.pdf", out)
        self.assertIn("APFS 写时复制", out)
        self.assertIn("Price: 88", out)
        self.assertIn("budget.xlsx", out)
        self.assertIn("drop_1a2b3c4d", acked_drops)
        self.assertIn("coedit_99887766", acked_coedits)


class TestWave4TimelineAndDemonstration(unittest.TestCase):
    def test_demonstration_timeline_and_rewind_recovery(self) -> None:
        acked_rewinds: list[str] = []
        rewind_active = {"pending": True}
        human_blinded = {"active": False}

        demo_step = {
            "id": "step_11_a1",
            "seq": 11,
            "timestamp": 1750000100000,
            "source": "human",
            "kind": "click",
            "appName": "Numbers",
            "targetRole": "AXButton",
            "targetLabel": "Export PDF",
            "point": {"x": 640, "y": 420},
            "summary": "[Numbers] 点击「Export PDF」",
        }
        redacted_step = {
            "id": "step_12_b2",
            "seq": 12,
            "timestamp": 1750000101000,
            "source": "human",
            "kind": "type_summary",
            "appName": "Safari",
            "targetRole": "AXSecureTextField",
            "charCount": 0,
            "summary": "隐私输入已致盲",
            "privacyRedacted": True,
        }
        checkpoint_obj = {
            "checkpointId": "cp_12_abcd",
            "seq": 12,
            "timestamp": 1750000102000,
            "label": "交还检查点",
            "trigger": "handoff",
            "sharedFolderSnapshots": [
                {
                    "grantId": "grant-work",
                    "mountName": "Workspace",
                    "guestPath": "/Volumes/My Shared Files/Workspace",
                    "snapshotId": "snap_100",
                    "fileCount": 9,
                    "method": "apfs_clonefile",
                }
            ],
            "changedFileCount": 2,
        }
        rewind_obj = {
            "rewindId": "rwd_1750000200_ff11",
            "targetCheckpointId": "cp_12_abcd",
            "targetSeq": 12,
            "targetLabel": "交还检查点",
            "restoredMountNames": ["Workspace"],
            "instruction": "改用 CSV 导出而不是覆盖原表",
            "workspaceRevision": 3,
            "status": "pending",
            "createdAt": 1750000200000,
        }
        observed_ack_wants: list[list[str]] = []

        def transport(_ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            method = payload["method"]
            params = payload.get("params") or {}

            if method == "vm.status":
                res: dict = {
                    "state": "running",
                    "guestConnected": True,
                    "guestPermissions": {"accessibility": True, "screenRecording": True},
                    "sharedFolders": [],
                    "floor": {
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w4",
                        "state": "Human" if human_blinded["active"] else "Agent",
                        "epoch": 5,
                        "docGen": 1,
                        "owner": "human" if human_blinded["active"] else "agent",
                        "updatedAt": 1750000201000,
                    },
                }
                if not human_blinded["active"]:
                    res["timeline"] = {
                        "recordingEnabled": True,
                        "recordingStatus": "on",
                        "workspaceRevision": 3,
                        "recoveryRequired": False,
                        "totalSteps": 12,
                        "recentSteps": [demo_step, redacted_step],
                        "checkpoints": [checkpoint_obj],
                        "pendingRewind": rewind_obj if rewind_active["pending"] else None,
                    }
                return {"jsonrpc": "2.0", "id": payload["id"], "result": res}

            if method == "vm.observe":
                rwd_id = params.get("ackRewindId")
                want_list = list(params.get("want") or [])
                if rwd_id == rewind_obj["rewindId"]:
                    observed_ack_wants.append(want_list)
                    # P1-4: reject blind empty-want rewind ACK
                    if len(want_list) > 0:
                        acked_rewinds.append(rwd_id)
                        rewind_active["pending"] = False
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w4",
                        "epoch": 5,
                        "state": "Agent",
                        "timeline": {
                            "recordingEnabled": True,
                            "recordingStatus": "on",
                            "workspaceRevision": 3,
                            "recoveryRequired": False,
                            "totalSteps": 12,
                            "recentSteps": [demo_step, redacted_step],
                            "checkpoints": [checkpoint_obj],
                            "pendingRewind": rewind_obj if rewind_active["pending"] else None,
                        },
                    },
                }

            if method in ("vm.act", "vm.exec"):
                rwd_id = params.get("ackRewindId")
                if rewind_active["pending"]:
                    if rwd_id == rewind_obj["rewindId"]:
                        acked_rewinds.append(rwd_id)
                        rewind_active["pending"] = False
                    else:
                        return {
                            "jsonrpc": "2.0",
                            "id": payload["id"],
                            "result": {
                                "ok": False,
                                "seatId": "vm_macos",
                                "seatInstanceId": "vm-w4",
                                "epoch": 5,
                                "idempotencyKey": params.get("idempotencyKey", "k"),
                                "code": "REWIND_DIRECTIVE_PENDING",
                                "message": "Timeline was rewound by human; acknowledge rewindId before acting",
                                "pendingRewind": rewind_obj,
                            },
                        }
                if method == "vm.exec":
                    return {
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "result": {
                            "ok": True,
                            "seatId": "vm_macos",
                            "seatInstanceId": "vm-w4",
                            "epoch": 5,
                            "idempotencyKey": params.get("idempotencyKey", "k"),
                            "exitCode": 0,
                            "stdout": "ok\n",
                            "stderr": "",
                        },
                    }
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": True,
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-w4",
                        "epoch": 5,
                        "idempotencyKey": params.get("idempotencyKey", "k"),
                    },
                }

            raise AssertionError(f"Unexpected method {method}")

        client = BatonPassCuaClient(
            socket_path="/tmp/unused-w4.sock",
            token="tok-w4",
            transport=transport,
        )

        # 1. HumanDelta parses sanitized 1-shot demonstration (including charCount=0 redacted step)
        delta = HumanDelta.from_dict(
            {
                "deltaVersion": 3,
                "seatId": "vm_macos",
                "seatInstanceId": "vm-w4",
                "epoch": 5,
                "capturedAt": 1750000105000,
                "summary": "人类示范了导出 PDF 流程",
                "totalFolderChangedCount": 1,
                "demonstration": [demo_step, redacted_step],
                "privacyRedacted": True,
            }
        )
        self.assertEqual(len(delta.demonstration), 2)
        self.assertIsInstance(delta.demonstration[0], RecordedStep)
        self.assertEqual(delta.demonstration[0].target_label, "Export PDF")
        self.assertEqual(delta.demonstration[0].point, {"x": 640.0, "y": 420.0})
        self.assertTrue(delta.demonstration[1].privacy_redacted)
        self.assertEqual(delta.demonstration[1].char_count, 0)

        # 2. client.timeline() parses TimelineSummary + TimelineCheckpoint + RewindDirective
        tl = client.timeline()
        self.assertIsInstance(tl, TimelineSummary)
        assert tl is not None
        self.assertTrue(tl.recording_enabled)
        self.assertEqual(tl.recording_status, "on")
        self.assertEqual(tl.workspace_revision, 3)
        self.assertFalse(tl.recovery_required)
        self.assertEqual(tl.total_steps, 12)
        self.assertEqual(len(tl.recent_steps), 2)
        self.assertIsInstance(tl.checkpoints[0], TimelineCheckpoint)
        self.assertEqual(tl.checkpoints[0].checkpoint_id, "cp_12_abcd")
        self.assertIsInstance(tl.pending_rewind, RewindDirective)
        assert tl.pending_rewind is not None
        self.assertEqual(tl.pending_rewind.rewind_id, "rwd_1750000200_ff11")
        self.assertEqual(tl.pending_rewind.workspace_revision, 3)
        self.assertEqual(tl.pending_rewind.restored_mount_names, ("Workspace",))
        self.assertEqual(client.last_timeline, tl)

        # Verify P0-5 default OFF + 4-state recordingStatus + recoveryRequired parsing
        default_tl = TimelineSummary.from_dict({"totalSteps": 0})
        self.assertFalse(default_tl.recording_enabled)
        self.assertEqual(default_tl.recording_status, "off")
        self.assertEqual(default_tl.workspace_revision, 0)
        self.assertFalse(default_tl.recovery_required)
        unknown_tl = TimelineSummary.from_dict(
            {"recordingEnabled": False, "recordingStatus": "unknown", "workspaceRevision": 9, "recoveryRequired": True, "totalSteps": 4}
        )
        self.assertEqual(unknown_tl.recording_status, "unknown")
        self.assertEqual(unknown_tl.workspace_revision, 9)
        self.assertTrue(unknown_tl.recovery_required)

        # 3. Privacy-blinded Human state omits timeline -> client.timeline() returns None & clears last_timeline
        human_blinded["active"] = True
        self.assertIsNone(client.timeline())
        self.assertIsNone(client.last_timeline)
        human_blinded["active"] = False
        client.status()

        # 4. vm.act & vm.exec raise RewindDirectiveError when rewind is pending
        with self.assertRaises(RewindDirectiveError) as e_act:
            client.move(300, 300)
        self.assertEqual(e_act.exception.code, "REWIND_DIRECTIVE_PENDING")
        self.assertEqual(e_act.exception.rewind_id, "rwd_1750000200_ff11")
        self.assertEqual(e_act.exception.target_checkpoint_id, "cp_12_abcd")
        self.assertEqual(e_act.exception.instruction, "改用 CSV 导出而不是覆盖原表")

        with self.assertRaises(RewindDirectiveError) as e_exec:
            client.exec_command("echo test")
        self.assertEqual(e_exec.exception.rewind_id, "rwd_1750000200_ff11")

        # 5. ack_rewind validates input, sends non-empty want=['focused'] (P1-4), and clears pending rewind
        with self.assertRaises(ValueError):
            client.ack_rewind("")
        with self.assertRaises(ValueError):
            client.ack_rewind("rwd\x00bad")
        with self.assertRaises(ValueError):
            client.ack_rewind("rwd_1750000200_ff11", want=())

        client.ack_rewind("rwd_1750000200_ff11")
        self.assertEqual(observed_ack_wants[-1], ["focused"])
        self.assertEqual(acked_rewinds, ["rwd_1750000200_ff11"])
        self.assertIsNone(client.last_timeline.pending_rewind if client.last_timeline else None)
        res = client.exec_command("echo after-ack")
        self.assertEqual(res.exit_code, 0)

        # 6. Inline ack_rewind_id works directly on act() and exec_command()
        rewind_active["pending"] = True
        client.move(320, 320, ack_rewind_id="rwd_1750000200_ff11")
        self.assertFalse(rewind_active["pending"])

        rewind_active["pending"] = True
        res2 = client.exec_command("echo inline-ack", ack_rewind_id="rwd_1750000200_ff11")
        self.assertEqual(res2.exit_code, 0)
        self.assertFalse(rewind_active["pending"])

        # 7. Demo _safe_step recovers automatically from RewindDirectiveError
        demo_path = SDK_ROOT / "examples" / "demo_visual_cua.py"
        spec = importlib.util.spec_from_file_location("demo_visual_cua_w4_testmod", demo_path)
        assert spec and spec.loader
        demo_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(demo_mod)

        rewind_active["pending"] = True
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = demo_mod._safe_step(client, "测试倒带恢复", lambda: client.move(400, 400))
        self.assertTrue(ok)
        self.assertFalse(rewind_active["pending"])
        out = buf.getvalue()
        self.assertIn("倒带指令", out)
        self.assertIn("改用 CSV 导出", out)

        # 8. P0-4 / P0-2 error code mapping: DISCARDED_POST_TAKEOVER -> HumanTakeoverError, RECOVERY_REQUIRED -> RecoveryRequiredError
        def err_transport(_ep: LiveHostEndpoint, payload: dict, _timeout: float) -> dict:
            if payload["method"] == "vm.status":
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "state": "running",
                        "guestConnected": True,
                        "guestPermissions": {"accessibility": True, "screenRecording": True},
                        "sharedFolders": [],
                        "floor": {"seatId": "vm_macos", "seatInstanceId": "vm-p0", "epoch": 6, "state": "Agent"},
                    },
                }
            cmd = (payload.get("params") or {}).get("command", "")
            if "post-takeover" in cmd:
                return {
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "ok": False,
                        "seatId": "vm_macos",
                        "seatInstanceId": "vm-p0",
                        "epoch": 7,
                        "idempotencyKey": "k-discard",
                        "code": "DISCARDED_POST_TAKEOVER",
                        "message": "Late guest output discarded after human takeover",
                        "snapshot": {"state": "Human", "epoch": 7, "seatInstanceId": "vm-p0"},
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {
                    "ok": False,
                    "seatId": "vm_macos",
                    "seatInstanceId": "vm-p0",
                    "epoch": 7,
                    "idempotencyKey": "k-rec",
                    "code": "RECOVERY_REQUIRED",
                    "message": "Workspace locked in recovery_required state",
                },
            }

        err_client = BatonPassCuaClient(socket_path="/tmp/mock-p0.sock", token="tok-p0", transport=err_transport)
        with self.assertRaises(HumanTakeoverError) as disc_ctx:
            err_client.exec_command("echo post-takeover")
        self.assertEqual(disc_ctx.exception.code, "DISCARDED_POST_TAKEOVER")
        self.assertEqual(disc_ctx.exception.floor_state, "Human")

        with self.assertRaises(RecoveryRequiredError) as rec_ctx:
            err_client.exec_command("echo blocked-recovery")
        self.assertEqual(rec_ctx.exception.code, "RECOVERY_REQUIRED")


if __name__ == "__main__":
    unittest.main()
