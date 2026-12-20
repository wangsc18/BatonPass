"""Zero-dependency Python CUA SDK for BatonPass (Virtual macOS + Web Seats).

Communicates directly with the running BatonPass host over its authenticated
local Unix Domain Socket (`~/.batonpass/live.json`), enforcing the exact same
filesystem security checks as `@batonpass/core/live-state`:
- `0o700` user-owned non-symlink state directory
- `0o600` user-owned non-symlink `live.json` opened with `O_NOFOLLOW` (`<= 64 KiB`)
- `0o600` user-owned non-symlink `AF_UNIX` socket (`S_ISSOCK`)
- Automatic reconnect across `BatonPass.app` restarts
- Strict token redaction across all exceptions and `repr()` outputs

Requires Python 3.10+ standard library only (zero third-party pip packages).
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
import errno
import json
import os
from pathlib import Path
import socket
import stat
import time
from typing import Any, Callable, Sequence
import uuid

__all__ = [
    "ApprovalDeniedError",
    "BatonPassCuaClient",
    "BatonPassError",
    "CoEditConflictError",
    "CoEditDiffEvent",
    "CoEditLock",
    "DEFAULT_LIVE_STATE_PATH",
    "ExecResult",
    "GuestPermissionError",
    "HostUnavailableError",
    "HumanDelta",
    "HumanTakeoverError",
    "LiveHostEndpoint",
    "LiveStateSecurityError",
    "MembraneDrop",
    "RecordedStep",
    "RecoveryRequiredError",
    "RewindDirective",
    "RewindDirectiveError",
    "Screenshot",
    "SpatialDirective",
    "SpatialDirectiveError",
    "SpatialFence",
    "SpatialFenceBlockedError",
    "TimelineCheckpoint",
    "TimelineSummary",
    "read_verified_live_state",
]

DEFAULT_STATE_DIR = Path.home() / ".batonpass"
DEFAULT_LIVE_STATE_PATH = DEFAULT_STATE_DIR / "live.json"

MAX_LIVE_STATE_BYTES = 64 * 1024
MAX_IPC_RESPONSE_BYTES = 16 * 1024 * 1024
LAUNCH_HINT = 'Launch /Applications/BatonPass.app (or run "open -a BatonPass") and retry.'

_HUMAN_TAKEOVER_CODES = frozenset(
    {
        "FLOOR_PREEMPTED",
        "STALE_EPOCH",
        "STALE_INSTANCE",
        "DELTA_UNACKED",
        "OBSERVATION_BLOCKED",
        "SEAT_PAUSED",
        "HUMAN_ACTIVE",
        "TAKING_OVER",
        "HUMAN_TAKEOVER_ACTIVE",
        "APPROVAL_CANCELLED_TAKEOVER",
        "DISCARDED_POST_TAKEOVER",
    }
)

_APPROVAL_DENIED_CODES = frozenset(
    {
        "COMMAND_DENIED",
        "APPROVAL_DENIED",
        "APPROVAL_REJECTED",
        "APPROVAL_CANCELLED",
        "APPROVAL_TIMEOUT",
    }
)

_HOST_UNAVAILABLE_CODES = frozenset(
    {
        "HOST_UNAVAILABLE",
        "VM_UNAVAILABLE",
        "GUEST_DISCONNECTED",
        "IPC_CLOSED",
        "IPC_TIMEOUT",
    }
)

_PERMISSION_DENIED_CODES = frozenset(
    {
        "PERMISSION_DENIED",
        "SCREEN_RECORDING_DENIED",
        "ACCESSIBILITY_DENIED",
    }
)


def _format_octal_mode(mode: int) -> str:
    return f"0{mode & 0o777:03o}"


def _sanitize_error_message(message: str, token: str | None) -> str:
    if not token:
        return message
    return message.replace(token, "[REDACTED]")


class BatonPassError(Exception):
    """Base exception raised by the BatonPass Python CUA SDK."""

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.rpc_code = rpc_code
        self.data = data or {}
        self.snapshot = snapshot
        self.pending_delta = pending_delta


class LiveStateSecurityError(BatonPassError):
    """Raised when `~/.batonpass/live.json` or its UDS socket fails security verification."""


class HostUnavailableError(BatonPassError):
    """Raised when BatonPass.app, the isolated macOS VM, or its Guest Agent is unavailable."""


class HumanTakeoverError(BatonPassError):
    """Raised when a human holds control (privacy-blinded) or a HumanDelta must be acknowledged."""

    @property
    def floor_state(self) -> str | None:
        if isinstance(self.snapshot, dict):
            state = self.snapshot.get("state")
            if isinstance(state, str):
                return state
        return None

    @property
    def epoch(self) -> int | None:
        if isinstance(self.snapshot, dict):
            ep = self.snapshot.get("epoch")
            if isinstance(ep, int) and not isinstance(ep, bool):
                return ep
        return None


class ApprovalDeniedError(BatonPassError):
    """Raised when a shell command is denied by policy or rejected/cancelled/timed out on Commit Card."""

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        decision: str | None = None,
        risk: dict[str, Any] | None = None,
        approval_tx_id: str | None = None,
        snapshot: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, code=code, snapshot=snapshot)
        self.decision = decision
        self.risk = risk
        self.approval_tx_id = approval_tx_id


class GuestPermissionError(BatonPassError):
    """Raised when macOS Guest Agent lacks Accessibility or Screen Recording TCC permission."""


class RecoveryRequiredError(BatonPassError):
    """Raised when workspace restore entered persistent `recovery_required` lock awaiting human confirmation."""


@dataclass(frozen=True)
class SpatialFence:
    """Read-only view of a human-drawn Visual Geofence (`allow` green zone or `deny` red zone)."""

    id: str
    kind: str
    rect: dict[str, float]
    pixel_bounds: dict[str, float] | None = None
    label: str | None = None
    created_at: int = 0
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    def center_pixels(self, display_width: int = 1440, display_height: int = 900) -> tuple[int, int]:
        if isinstance(self.pixel_bounds, dict):
            x = self.pixel_bounds.get("x")
            y = self.pixel_bounds.get("y")
            w = self.pixel_bounds.get("width")
            h = self.pixel_bounds.get("height")
            if all(isinstance(v, (int, float)) for v in (x, y, w, h)) and float(w) > 0 and float(h) > 0:
                return (round(float(x) + float(w) / 2.0), round(float(y) + float(h) / 2.0))
        nx = float(self.rect.get("nx", 0.0))
        ny = float(self.rect.get("ny", 0.0))
        nw = float(self.rect.get("nw", 0.0))
        nh = float(self.rect.get("nh", 0.0))
        return (round((nx + nw / 2.0) * display_width), round((ny + nh / 2.0) * display_height))

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> SpatialFence:
        raw_rect = raw.get("rect") if isinstance(raw.get("rect"), dict) else {}
        rect = {
            "nx": float(raw_rect.get("nx", 0.0)),
            "ny": float(raw_rect.get("ny", 0.0)),
            "nw": float(raw_rect.get("nw", 0.0)),
            "nh": float(raw_rect.get("nh", 0.0)),
        }
        raw_px = raw.get("pixelBounds")
        pixel_bounds = (
            {
                "x": float(raw_px.get("x", 0.0)),
                "y": float(raw_px.get("y", 0.0)),
                "width": float(raw_px.get("width", 0.0)),
                "height": float(raw_px.get("height", 0.0)),
            }
            if isinstance(raw_px, dict)
            else None
        )
        return cls(
            id=str(raw.get("id") or ""),
            kind=str(raw.get("kind") or "deny"),
            rect=rect,
            pixel_bounds=pixel_bounds,
            label=str(raw["label"]) if isinstance(raw.get("label"), str) and raw.get("label") else None,
            created_at=int(raw.get("createdAt") or 0),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class SpatialDirective:
    """Read-only view of a human-drawn Sketch-to-Steer spatial directive with boxed AX controls."""

    id: str
    rect: dict[str, float]
    instruction: str
    controls_in_box: tuple[dict[str, Any], ...] = ()
    status: str = "pending"
    created_at: int = 0
    pixel_bounds: dict[str, float] | None = None
    privacy_redacted: bool = False
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    def center_pixels(self, display_width: int = 1440, display_height: int = 900) -> tuple[int, int]:
        if isinstance(self.pixel_bounds, dict):
            x = self.pixel_bounds.get("x")
            y = self.pixel_bounds.get("y")
            w = self.pixel_bounds.get("width")
            h = self.pixel_bounds.get("height")
            if all(isinstance(v, (int, float)) for v in (x, y, w, h)) and float(w) > 0 and float(h) > 0:
                return (round(float(x) + float(w) / 2.0), round(float(y) + float(h) / 2.0))
        nx = float(self.rect.get("nx", 0.0))
        ny = float(self.rect.get("ny", 0.0))
        nw = float(self.rect.get("nw", 0.0))
        nh = float(self.rect.get("nh", 0.0))
        return (round((nx + nw / 2.0) * display_width), round((ny + nh / 2.0) * display_height))

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> SpatialDirective:
        raw_rect = raw.get("rect") if isinstance(raw.get("rect"), dict) else {}
        rect = {
            "nx": float(raw_rect.get("nx", 0.0)),
            "ny": float(raw_rect.get("ny", 0.0)),
            "nw": float(raw_rect.get("nw", 0.0)),
            "nh": float(raw_rect.get("nh", 0.0)),
        }
        raw_px = raw.get("pixelBounds")
        pixel_bounds = (
            {
                "x": float(raw_px.get("x", 0.0)),
                "y": float(raw_px.get("y", 0.0)),
                "width": float(raw_px.get("width", 0.0)),
                "height": float(raw_px.get("height", 0.0)),
            }
            if isinstance(raw_px, dict)
            else None
        )
        raw_controls = raw.get("controlsInBox")
        controls = tuple(dict(c) for c in (raw_controls or ()) if isinstance(c, dict))
        return cls(
            id=str(raw.get("id") or ""),
            rect=rect,
            instruction=str(raw.get("instruction") or ""),
            controls_in_box=controls,
            status=str(raw.get("status") or "pending"),
            created_at=int(raw.get("createdAt") or 0),
            pixel_bounds=pixel_bounds,
            privacy_redacted=bool(raw.get("privacyRedacted", False)),
            raw=dict(raw),
        )


class SpatialFenceBlockedError(BatonPassError):
    """Raised when a pointer action is deterministically blocked by a host Visual Geofence."""

    def __init__(
        self,
        message: str,
        *,
        code: str | None = "SPATIAL_FENCE_BLOCKED",
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
        geofence: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            message,
            code=code,
            rpc_code=rpc_code,
            data=data,
            snapshot=snapshot,
            pending_delta=pending_delta,
        )
        geo = geofence if isinstance(geofence, dict) else (data.get("geofence") if isinstance(data, dict) and isinstance(data.get("geofence"), dict) else None)
        self.geofence: dict[str, Any] | None = dict(geo) if isinstance(geo, dict) else None
        src = geo if isinstance(geo, dict) else (data if isinstance(data, dict) else {})
        self.blocked_by: str | None = str(src["blockedBy"]) if isinstance(src.get("blockedBy"), str) else None
        self.fence_id: str | None = str(src["fenceId"]) if isinstance(src.get("fenceId"), str) else None
        self.fence_kind: str | None = str(src["fenceKind"]) if isinstance(src.get("fenceKind"), str) else None
        self.fence_label: str | None = str(src["fenceLabel"]) if isinstance(src.get("fenceLabel"), str) else None
        raw_pt = src.get("attemptedPoint")
        self.attempted_point: dict[str, float] | None = (
            {"x": float(raw_pt["x"]), "y": float(raw_pt["y"])}
            if isinstance(raw_pt, dict)
            and isinstance(raw_pt.get("x"), (int, float))
            and isinstance(raw_pt.get("y"), (int, float))
            else None
        )


class SpatialDirectiveError(BatonPassError):
    """Raised when one or more pending human Sketch-to-Steer directives require acknowledgment."""

    def __init__(
        self,
        message: str,
        *,
        directives: Sequence[SpatialDirective | dict[str, Any]] = (),
        code: str | None = "HUMAN_DIRECTIVE_PENDING",
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            message,
            code=code,
            rpc_code=rpc_code,
            data=data,
            snapshot=snapshot,
            pending_delta=pending_delta,
        )
        parsed: list[SpatialDirective] = []
        for item in directives:
            if isinstance(item, SpatialDirective):
                parsed.append(item)
            elif isinstance(item, dict):
                parsed.append(SpatialDirective.from_dict(item))
        self.directives: tuple[SpatialDirective, ...] = tuple(parsed)


@dataclass(frozen=True)
class MembraneDrop:
    """Read-only view of a host file/folder APFS-cloned into the VM sandbox inbox (strictly guestPath)."""

    id: str
    file_name: str
    guest_path: str
    is_directory: bool = False
    size_bytes: int = 0
    clone_method: str = "apfs_clone"
    status: str = "pending"
    dropped_at: int = 0
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> MembraneDrop:
        return cls(
            id=str(raw.get("id") or ""),
            file_name=str(raw.get("fileName") or ""),
            guest_path=str(raw.get("guestPath") or ""),
            is_directory=bool(raw.get("isDirectory", False)),
            size_bytes=int(raw.get("sizeBytes") or 0),
            clone_method=str(raw.get("cloneMethod") or "apfs_clone"),
            status=str(raw.get("status") or "pending"),
            dropped_at=int(raw.get("droppedAt") or 0),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class CoEditLock:
    """Read-only view of an active cross-host/VM live co-edit lock (strictly guestPath)."""

    guest_path: str
    mount_name: str
    relative_path: str
    reason: str = "recent_save"
    locked_at: int = 0
    expires_at: int = 0
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CoEditLock:
        return cls(
            guest_path=str(raw.get("guestPath") or ""),
            mount_name=str(raw.get("mountName") or ""),
            relative_path=str(raw.get("relativePath") or ""),
            reason=str(raw.get("reason") or "recent_save"),
            locked_at=int(raw.get("lockedAt") or 0),
            expires_at=int(raw.get("expiresAt") or 0),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class CoEditDiffEvent:
    """Sanitized diff notification emitted when the human edits a shared file on the host."""

    id: str
    guest_path: str
    mount_name: str
    relative_path: str
    change_type: str
    summary: str
    diff_preview: str | None = None
    privacy_redacted: bool = False
    status: str = "pending"
    captured_at: int = 0
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CoEditDiffEvent:
        raw_preview = raw.get("diffPreview")
        return cls(
            id=str(raw.get("id") or ""),
            guest_path=str(raw.get("guestPath") or ""),
            mount_name=str(raw.get("mountName") or ""),
            relative_path=str(raw.get("relativePath") or ""),
            change_type=str(raw.get("changeType") or "modified"),
            summary=str(raw.get("summary") or ""),
            diff_preview=str(raw_preview) if isinstance(raw_preview, str) and raw_preview else None,
            privacy_redacted=bool(raw.get("privacyRedacted", False)),
            status=str(raw.get("status") or "pending"),
            captured_at=int(raw.get("capturedAt") or 0),
            raw=dict(raw),
        )


class CoEditConflictError(BatonPassError):
    """Raised when `vm.exec` attempts to mutate a shared file currently locked by a host human edit."""

    def __init__(
        self,
        message: str,
        *,
        lock: CoEditLock | dict[str, Any] | None = None,
        code: str | None = "COEDIT_CONFLICT",
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            message,
            code=code,
            rpc_code=rpc_code,
            data=data,
            snapshot=snapshot,
            pending_delta=pending_delta,
        )
        raw_lock = lock
        if raw_lock is None and isinstance(data, dict):
            raw_lock = data.get("coEditLock") if isinstance(data.get("coEditLock"), dict) else data.get("lock")
        if isinstance(raw_lock, CoEditLock):
            self.lock: CoEditLock | None = raw_lock
        elif isinstance(raw_lock, dict):
            self.lock = CoEditLock.from_dict(raw_lock)
        else:
            self.lock = None
        self.guest_path: str | None = self.lock.guest_path if self.lock else None
        self.reason: str | None = self.lock.reason if self.lock else None


@dataclass(frozen=True)
class RecordedStep:
    """Sanitized semantic trajectory step recorded from human demonstration, agent, or external CUA."""

    id: str
    seq: int
    timestamp: int
    source: str
    kind: str
    summary: str
    app_name: str | None = None
    window_title: str | None = None
    target_role: str | None = None
    target_label: str | None = None
    point: dict[str, float] | None = None
    to_point: dict[str, float] | None = None
    hotkey: str | None = None
    char_count: int | None = None
    command_preview: str | None = None
    privacy_redacted: bool = False
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RecordedStep:
        def _pt(val: Any) -> dict[str, float] | None:
            if (
                isinstance(val, dict)
                and isinstance(val.get("x"), (int, float))
                and isinstance(val.get("y"), (int, float))
            ):
                return {"x": float(val["x"]), "y": float(val["y"])}
            return None

        raw_chars = raw.get("charCount")
        char_count = int(raw_chars) if isinstance(raw_chars, int) and not isinstance(raw_chars, bool) else None
        return cls(
            id=str(raw.get("id") or ""),
            seq=int(raw.get("seq") or 0),
            timestamp=int(raw.get("timestamp") or 0),
            source=str(raw.get("source") or "system"),
            kind=str(raw.get("kind") or "click"),
            summary=str(raw.get("summary") or ""),
            app_name=str(raw["appName"]) if isinstance(raw.get("appName"), str) else None,
            window_title=str(raw["windowTitle"]) if isinstance(raw.get("windowTitle"), str) else None,
            target_role=str(raw["targetRole"]) if isinstance(raw.get("targetRole"), str) else None,
            target_label=str(raw["targetLabel"]) if isinstance(raw.get("targetLabel"), str) else None,
            point=_pt(raw.get("point")),
            to_point=_pt(raw.get("toPoint")),
            hotkey=str(raw["hotkey"]) if isinstance(raw.get("hotkey"), str) else None,
            char_count=char_count,
            command_preview=str(raw["commandPreview"]) if isinstance(raw.get("commandPreview"), str) else None,
            privacy_redacted=bool(raw.get("privacyRedacted", False)),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class TimelineCheckpoint:
    """Read-only view of an APFS-backed timeline checkpoint (strictly guest paths, zero hostPath)."""

    checkpoint_id: str
    seq: int
    timestamp: int
    label: str
    trigger: str
    step_id: str | None = None
    shared_folder_snapshots: tuple[dict[str, Any], ...] = ()
    changed_file_count: int = 0
    thumbnail_base64: str | None = field(default=None, repr=False)
    privacy_redacted: bool = False
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TimelineCheckpoint:
        raw_snaps = raw.get("sharedFolderSnapshots")
        snaps = tuple(dict(s) for s in (raw_snaps or ()) if isinstance(s, dict))
        raw_thumb = raw.get("thumbnailBase64")
        return cls(
            checkpoint_id=str(raw.get("checkpointId") or ""),
            seq=int(raw.get("seq") or 0),
            timestamp=int(raw.get("timestamp") or 0),
            label=str(raw.get("label") or ""),
            trigger=str(raw.get("trigger") or "manual"),
            step_id=str(raw["stepId"]) if isinstance(raw.get("stepId"), str) else None,
            shared_folder_snapshots=snaps,
            changed_file_count=int(raw.get("changedFileCount") or 0),
            thumbnail_base64=str(raw_thumb) if isinstance(raw_thumb, str) and raw_thumb else None,
            privacy_redacted=bool(raw.get("privacyRedacted", False)),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class RewindDirective:
    """Read-only view of a human-triggered timeline rewind directive requiring agent acknowledgment."""

    rewind_id: str
    target_checkpoint_id: str
    target_seq: int
    target_label: str
    restored_mount_names: tuple[str, ...] = ()
    instruction: str | None = None
    workspace_revision: int | None = None
    status: str = "pending"
    created_at: int = 0
    acknowledged_at: int | None = None
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RewindDirective:
        raw_mounts = raw.get("restoredMountNames")
        raw_ack = raw.get("acknowledgedAt")
        ack_at = int(raw_ack) if isinstance(raw_ack, int) and not isinstance(raw_ack, bool) else None
        raw_rev = raw.get("workspaceRevision")
        workspace_rev = int(raw_rev) if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) else None
        raw_instr = raw.get("instruction")
        return cls(
            rewind_id=str(raw.get("rewindId") or ""),
            target_checkpoint_id=str(raw.get("targetCheckpointId") or ""),
            target_seq=int(raw.get("targetSeq") or 0),
            target_label=str(raw.get("targetLabel") or ""),
            restored_mount_names=tuple(str(m) for m in (raw_mounts or ()) if isinstance(m, str)),
            instruction=str(raw_instr) if isinstance(raw_instr, str) and raw_instr else None,
            workspace_revision=workspace_rev,
            status=str(raw.get("status") or "pending"),
            created_at=int(raw.get("createdAt") or 0),
            acknowledged_at=ack_at,
            raw=dict(raw),
        )


@dataclass(frozen=True)
class TimelineSummary:
    """Read-only semantic timeline summary exposed in `vm.status` / `vm.observe` (omitted during Human takeover)."""

    recording_enabled: bool
    total_steps: int
    recording_status: str = "off"
    workspace_revision: int = 0
    recovery_required: bool = False
    recent_steps: tuple[RecordedStep, ...] = ()
    checkpoints: tuple[TimelineCheckpoint, ...] = ()
    pending_rewind: RewindDirective | None = None
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TimelineSummary:
        raw_steps = raw.get("recentSteps")
        raw_cps = raw.get("checkpoints")
        raw_rewind = raw.get("pendingRewind")
        rec_enabled = bool(raw.get("recordingEnabled", False))
        raw_status = raw.get("recordingStatus")
        rec_status = (
            str(raw_status)
            if isinstance(raw_status, str) and raw_status in ("off", "on", "pending_stop", "unknown")
            else ("on" if rec_enabled else "off")
        )
        raw_rev = raw.get("workspaceRevision")
        workspace_rev = int(raw_rev) if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) and raw_rev >= 0 else 0
        return cls(
            recording_enabled=rec_enabled,
            total_steps=int(raw.get("totalSteps") or 0),
            recording_status=rec_status,
            workspace_revision=workspace_rev,
            recovery_required=bool(raw.get("recoveryRequired", False)),
            recent_steps=tuple(RecordedStep.from_dict(s) for s in (raw_steps or ()) if isinstance(s, dict)),
            checkpoints=tuple(TimelineCheckpoint.from_dict(c) for c in (raw_cps or ()) if isinstance(c, dict)),
            pending_rewind=RewindDirective.from_dict(raw_rewind) if isinstance(raw_rewind, dict) else None,
            raw=dict(raw),
        )


class RewindDirectiveError(BatonPassError):
    """Raised when the human rewound the VM timeline and the agent must acknowledge `rewind_id` before acting."""

    def __init__(
        self,
        message: str,
        *,
        directive: RewindDirective | dict[str, Any] | None = None,
        code: str | None = "REWIND_DIRECTIVE_PENDING",
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            message,
            code=code,
            rpc_code=rpc_code,
            data=data,
            snapshot=snapshot,
            pending_delta=pending_delta,
        )
        raw_dir = directive
        if raw_dir is None and isinstance(data, dict) and isinstance(data.get("pendingRewind"), dict):
            raw_dir = data["pendingRewind"]
        if isinstance(raw_dir, RewindDirective):
            self.directive: RewindDirective | None = raw_dir
        elif isinstance(raw_dir, dict):
            self.directive = RewindDirective.from_dict(raw_dir)
        else:
            self.directive = None
        self.rewind_id: str | None = self.directive.rewind_id if self.directive else None
        self.target_checkpoint_id: str | None = self.directive.target_checkpoint_id if self.directive else None
        self.target_label: str | None = self.directive.target_label if self.directive else None
        self.instruction: str | None = self.directive.instruction if self.directive else None
        self.restored_mount_names: tuple[str, ...] = (
            self.directive.restored_mount_names if self.directive else ()
        )


@dataclass(frozen=True)
class LiveHostEndpoint:
    """Verified local BatonPass host endpoint loaded from `~/.batonpass/live.json`."""

    pid: int
    socket_path: str
    token: str = field(repr=False)
    principal_id: str = "agent-default"
    policy_mode: str | None = None

    def __repr__(self) -> str:
        return (
            f"LiveHostEndpoint(pid={self.pid!r}, socket_path={self.socket_path!r}, "
            f"token='[REDACTED]', principal_id={self.principal_id!r}, policy_mode={self.policy_mode!r})"
        )


@dataclass(frozen=True)
class Screenshot:
    """Captured virtual macOS screen frame with logical display coordinates for CUA grounding."""

    mime_type: str
    base64_data: str = field(repr=False)
    display_width: int
    display_height: int
    image_width: int
    image_height: int
    scale: float

    def to_bytes(self) -> bytes:
        return base64.b64decode(self.base64_data)

    def save(self, destination: str | os.PathLike[str]) -> Path:
        dest = Path(os.path.abspath(os.path.expanduser(str(destination))))
        try:
            st = os.lstat(dest)
            if stat.S_ISLNK(st.st_mode):
                raise LiveStateSecurityError(f"Refusing to overwrite symlink screenshot path: {dest}")
        except FileNotFoundError:
            pass
        dest.parent.mkdir(parents=True, exist_ok=True)
        raw = self.to_bytes()
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(dest, flags, 0o600)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise LiveStateSecurityError(f"Refusing to overwrite symlink screenshot path: {dest}") from None
            raise
        try:
            view = memoryview(raw)
            written = 0
            while written < len(raw):
                written += os.write(fd, view[written:])
        finally:
            os.close(fd)
        return dest

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> Screenshot:
        return cls(
            mime_type=str(raw.get("mimeType") or "image/jpeg"),
            base64_data=str(raw.get("base64") or ""),
            display_width=int(raw.get("displayWidth") or 0),
            display_height=int(raw.get("displayHeight") or 0),
            image_width=int(raw.get("imageWidth") or 0),
            image_height=int(raw.get("imageHeight") or 0),
            scale=float(raw.get("scale") or 1.0),
        )


@dataclass(frozen=True)
class HumanDelta:
    """Sanitized summary of what changed inside the isolated macOS VM while the human held control."""

    delta_version: int
    seat_id: str
    seat_instance_id: str
    epoch: int
    captured_at: int
    summary: str
    before_active_app: str | None = None
    after_active_app: str | None = None
    changed_apps: tuple[str, ...] = ()
    changed_windows: tuple[str, ...] = ()
    folder_changes: tuple[dict[str, Any], ...] = ()
    total_folder_changed_count: int = 0
    before_focused: dict[str, Any] | None = None
    after_focused: dict[str, Any] | None = None
    text_changes: tuple[dict[str, Any], ...] = ()
    pinned_human_edits: tuple[str, ...] = ()
    demonstration: tuple[RecordedStep, ...] = ()
    privacy_redacted: bool = False
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> HumanDelta:
        raw_before_focused = raw.get("beforeFocused")
        raw_after_focused = raw.get("afterFocused")
        raw_text_changes = raw.get("textChanges")
        raw_pinned_edits = raw.get("pinnedHumanEdits")
        raw_demo = raw.get("demonstration")
        return cls(
            delta_version=int(raw.get("deltaVersion") or 0),
            seat_id=str(raw.get("seatId") or "vm_macos"),
            seat_instance_id=str(raw.get("seatInstanceId") or ""),
            epoch=int(raw.get("epoch") or 0),
            captured_at=int(raw.get("capturedAt") or 0),
            summary=str(raw.get("summary") or ""),
            before_active_app=raw.get("beforeActiveApp"),
            after_active_app=raw.get("afterActiveApp"),
            changed_apps=tuple(raw.get("changedApps") or ()),
            changed_windows=tuple(raw.get("changedWindows") or ()),
            folder_changes=tuple(raw.get("folderChanges") or ()),
            total_folder_changed_count=int(raw.get("totalFolderChangedCount") or 0),
            before_focused=dict(raw_before_focused) if isinstance(raw_before_focused, dict) else None,
            after_focused=dict(raw_after_focused) if isinstance(raw_after_focused, dict) else None,
            text_changes=tuple(item for item in (raw_text_changes or ()) if isinstance(item, dict)),
            pinned_human_edits=tuple(str(item) for item in (raw_pinned_edits or ())),
            demonstration=tuple(
                RecordedStep.from_dict(item) for item in (raw_demo or ()) if isinstance(item, dict)
            ),
            privacy_redacted=bool(raw.get("privacyRedacted", False)),
            raw=dict(raw),
        )


@dataclass(frozen=True)
class ExecResult:
    """Structured result from `vm.exec` inside the isolated macOS VM."""

    exit_code: int | None
    stdout: str
    stderr: str
    stdout_truncated: bool = False
    stderr_truncated: bool = False
    timed_out: bool = False
    duration_ms: int = 0
    decision: str | None = None
    risk: dict[str, Any] | None = None
    approval_tx_id: str | None = None
    epoch: int = 0
    raw: dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ExecResult:
        raw_exit = raw.get("exitCode")
        exit_code = int(raw_exit) if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
        return cls(
            exit_code=exit_code,
            stdout=str(raw.get("stdout") or ""),
            stderr=str(raw.get("stderr") or ""),
            stdout_truncated=bool(raw.get("stdoutTruncated", False)),
            stderr_truncated=bool(raw.get("stderrTruncated", False)),
            timed_out=bool(raw.get("timedOut", False)),
            duration_ms=int(raw.get("durationMs") or 0),
            decision=raw.get("decision"),
            risk=raw.get("risk") if isinstance(raw.get("risk"), dict) else None,
            approval_tx_id=raw.get("approvalTxId"),
            epoch=int(raw.get("epoch") or 0),
            raw=dict(raw),
        )


def _current_uid() -> int | None:
    return os.getuid() if hasattr(os, "getuid") else None


def _verify_private_dir(dir_path: Path) -> None:
    try:
        st = os.lstat(dir_path)
    except FileNotFoundError:
        raise HostUnavailableError(
            f"BatonPass is not running (state directory not found at {dir_path}). {LAUNCH_HINT}",
            code="HOST_UNAVAILABLE",
        )
    if stat.S_ISLNK(st.st_mode):
        raise LiveStateSecurityError(f"Refusing symlink state directory: {dir_path}", code="INVALID_LIVE_STATE")
    if not stat.S_ISDIR(st.st_mode):
        raise LiveStateSecurityError(f"State directory path is not a directory: {dir_path}", code="INVALID_LIVE_STATE")
    uid = _current_uid()
    if uid is not None and st.st_uid != uid:
        raise LiveStateSecurityError(
            f'State directory "{dir_path}" is not owned by current user (uid {st.st_uid} != {uid})',
            code="INVALID_LIVE_STATE",
        )
    if uid is not None and (st.st_mode & 0o077) != 0:
        raise LiveStateSecurityError(
            f'Refusing state directory "{dir_path}" with overly broad permissions '
            f"({_format_octal_mode(st.st_mode)}); expected 0700",
            code="INVALID_LIVE_STATE",
        )


def read_verified_live_state(
    state_path: str | os.PathLike[str] | None = None,
    *,
    verify_socket: bool = True,
) -> LiveHostEndpoint:
    """Reads and strictly verifies `~/.batonpass/live.json` (parity with `@batonpass/core`).

    Security checks:
    1. Parent directory is a non-symlink directory owned by current UID with mode `0o700`.
    2. State file is a non-symlink regular file opened with `O_NOFOLLOW`, owned by current UID,
       mode `0o600`, and size `<= 64 KiB`.
    3. JSON payload has positive integer `pid`, absolute `socketPath`, and non-empty `token`.
    4. Referenced `socketPath` is a non-symlink `AF_UNIX` socket (`S_ISSOCK`) owned by current UID
       with mode `0o600`.
    """
    resolved = (
        Path(os.path.abspath(os.path.expanduser(str(state_path))))
        if state_path is not None
        else Path(os.path.abspath(str(DEFAULT_LIVE_STATE_PATH)))
    )
    parent_dir = resolved.parent
    _verify_private_dir(parent_dir)

    try:
        lstat_entry = os.lstat(resolved)
    except FileNotFoundError:
        raise HostUnavailableError(
            f"BatonPass is not running (state file not found at {resolved}). {LAUNCH_HINT}",
            code="HOST_UNAVAILABLE",
        )

    if stat.S_ISLNK(lstat_entry.st_mode):
        raise LiveStateSecurityError(f"Refusing symlink live state file: {resolved}", code="INVALID_LIVE_STATE")
    if not stat.S_ISREG(lstat_entry.st_mode):
        raise LiveStateSecurityError(f"Refusing non-regular live state file: {resolved}", code="INVALID_LIVE_STATE")

    uid = _current_uid()
    open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd: int | None = None
    try:
        fd = os.open(resolved, open_flags)
        fstat_entry = os.fstat(fd)
        if not stat.S_ISREG(fstat_entry.st_mode):
            raise LiveStateSecurityError(f"Refusing non-regular live state file: {resolved}", code="INVALID_LIVE_STATE")
        if fstat_entry.st_size > MAX_LIVE_STATE_BYTES:
            raise LiveStateSecurityError(
                f'Live state file "{resolved}" exceeds maximum size ({MAX_LIVE_STATE_BYTES} bytes)',
                code="INVALID_LIVE_STATE",
            )
        if uid is not None and fstat_entry.st_uid != uid:
            raise LiveStateSecurityError(
                f'Live state file "{resolved}" is not owned by current user',
                code="INVALID_LIVE_STATE",
            )
        if uid is not None and (fstat_entry.st_mode & 0o077) != 0:
            raise LiveStateSecurityError(
                f'Refusing live state file "{resolved}" with overly broad permissions '
                f"({_format_octal_mode(fstat_entry.st_mode)}); expected 0600",
                code="INVALID_LIVE_STATE",
            )
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_LIVE_STATE_BYTES:
                raise LiveStateSecurityError(
                    f'Live state file "{resolved}" grew past maximum size ({MAX_LIVE_STATE_BYTES} bytes)',
                    code="INVALID_LIVE_STATE",
                )
            chunks.append(chunk)
        raw_text = b"".join(chunks).decode("utf-8")
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise LiveStateSecurityError(f"Refusing symlink live state file: {resolved}", code="INVALID_LIVE_STATE") from None
        if exc.errno == errno.ENOENT:
            raise HostUnavailableError(
                f"BatonPass is not running (state file not found at {resolved}). {LAUNCH_HINT}",
                code="HOST_UNAVAILABLE",
            ) from None
        raise HostUnavailableError(
            f"Cannot read BatonPass live state at {resolved}: {exc.strerror or exc}",
            code="HOST_UNAVAILABLE",
        ) from None
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

    try:
        parsed = json.loads(raw_text)
    except (ValueError, UnicodeDecodeError):
        raise HostUnavailableError(
            f"Corrupted JSON in live state file {resolved}. {LAUNCH_HINT}",
            code="HOST_UNAVAILABLE",
        ) from None

    if not isinstance(parsed, dict):
        raise LiveStateSecurityError(f"Invalid live state JSON object at {resolved}", code="INVALID_LIVE_STATE")

    pid = parsed.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        raise LiveStateSecurityError(f'Invalid "pid" in live state file {resolved}', code="INVALID_LIVE_STATE")

    socket_path = parsed.get("socketPath")
    if not isinstance(socket_path, str) or not socket_path.strip() or not os.path.isabs(socket_path):
        raise LiveStateSecurityError(f'Invalid "socketPath" in live state file {resolved}', code="INVALID_LIVE_STATE")

    token = parsed.get("token")
    if not isinstance(token, str) or not token.strip():
        raise LiveStateSecurityError(f'Invalid "token" in live state file {resolved}', code="INVALID_LIVE_STATE")

    principal_id = parsed.get("principalId")
    if not isinstance(principal_id, str) or not principal_id.strip():
        principal_id = "agent-default"

    policy_mode = parsed.get("policyMode")
    if not isinstance(policy_mode, str):
        policy_mode = None

    if verify_socket:
        _verify_uds_socket_path(socket_path, pid)

    return LiveHostEndpoint(
        pid=pid,
        socket_path=socket_path,
        token=token,
        principal_id=principal_id,
        policy_mode=policy_mode,
    )


def _verify_uds_socket_path(socket_path: str, pid: int | None = None) -> None:
    try:
        sock_stat = os.lstat(socket_path)
    except FileNotFoundError:
        pid_note = f" (stale state for pid {pid})" if pid is not None else ""
        raise HostUnavailableError(
            f"BatonPass IPC socket not found at {socket_path}{pid_note}. {LAUNCH_HINT}",
            code="HOST_UNAVAILABLE",
        )
    if stat.S_ISLNK(sock_stat.st_mode):
        raise LiveStateSecurityError(f"Refusing symlink IPC socket: {socket_path}", code="INVALID_LIVE_STATE")
    if not stat.S_ISSOCK(sock_stat.st_mode):
        raise LiveStateSecurityError(
            f"BatonPass IPC path is not a Unix domain socket: {socket_path}",
            code="INVALID_LIVE_STATE",
        )
    uid = _current_uid()
    if uid is not None and sock_stat.st_uid != uid:
        raise LiveStateSecurityError(
            f'BatonPass IPC socket "{socket_path}" is not owned by current user',
            code="INVALID_LIVE_STATE",
        )
    if uid is not None and (sock_stat.st_mode & 0o077) != 0:
        raise LiveStateSecurityError(
            f'Refusing IPC socket "{socket_path}" with overly broad permissions '
            f"({_format_octal_mode(sock_stat.st_mode)}); expected 0600",
            code="INVALID_LIVE_STATE",
        )


def _exchange_over_socket(
    sock: socket.socket,
    request_payload: dict[str, Any],
    token: str | None,
    timeout_seconds: float,
) -> dict[str, Any]:
    """Performs newline-delimited JSON-RPC 2.0 send/recv over a connected AF_UNIX socket."""
    sock.settimeout(timeout_seconds)
    try:
        wire = (json.dumps(request_payload, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
    except (TypeError, ValueError) as exc:
        safe = _sanitize_error_message(str(exc), token)
        raise BatonPassError(f"Invalid JSON-RPC request parameters: {safe}", code="INVALID_PARAMS") from None

    try:
        sock.sendall(wire)
    except socket.timeout:
        raise HostUnavailableError(
            f'BatonPass IPC request "{request_payload.get("method")}" timed out while writing after {timeout_seconds:.1f}s',
            code="IPC_TIMEOUT",
        ) from None
    except OSError as exc:
        safe = _sanitize_error_message(str(exc), token)
        raise HostUnavailableError(f"BatonPass IPC connection closed while writing: {safe}", code="IPC_CLOSED") from None

    buf = bytearray()
    while True:
        try:
            chunk = sock.recv(65536)
        except InterruptedError:
            continue
        except socket.timeout:
            raise HostUnavailableError(
                f'BatonPass IPC request "{request_payload.get("method")}" timed out after {timeout_seconds:.1f}s',
                code="IPC_TIMEOUT",
            ) from None
        except OSError as exc:
            safe = _sanitize_error_message(str(exc), token)
            raise HostUnavailableError(f"BatonPass IPC read error: {safe}", code="IPC_ERROR") from None

        if not chunk:
            if not buf:
                raise HostUnavailableError(
                    "BatonPass IPC connection closed before response",
                    code="IPC_CLOSED",
                )
            break

        buf.extend(chunk)
        if len(buf) > MAX_IPC_RESPONSE_BYTES:
            raise BatonPassError(
                f"BatonPass IPC response exceeded {MAX_IPC_RESPONSE_BYTES} byte limit",
                code="IPC_OVERSIZED",
            )
        nl = buf.find(b"\n")
        if nl != -1:
            line = bytes(buf[:nl]).decode("utf-8", errors="replace").strip()
            try:
                resp = json.loads(line)
            except ValueError as exc:
                safe = _sanitize_error_message(str(exc), token)
                raise BatonPassError(f"Invalid JSON-RPC response from BatonPass host: {safe}", code="IPC_PARSE_ERROR") from None
            if not isinstance(resp, dict):
                raise BatonPassError("Non-object JSON-RPC response from BatonPass host", code="IPC_PARSE_ERROR")
            return resp

    line = bytes(buf).decode("utf-8", errors="replace").strip()
    if not line:
        raise HostUnavailableError("BatonPass IPC connection closed before response", code="IPC_CLOSED")
    try:
        resp = json.loads(line)
    except ValueError as exc:
        safe = _sanitize_error_message(str(exc), token)
        raise BatonPassError(f"Invalid JSON-RPC response from BatonPass host: {safe}", code="IPC_PARSE_ERROR") from None
    if not isinstance(resp, dict):
        raise BatonPassError("Non-object JSON-RPC response from BatonPass host", code="IPC_PARSE_ERROR")
    return resp


def _uds_jsonrpc_exchange(
    endpoint: LiveHostEndpoint,
    request_payload: dict[str, Any],
    timeout_seconds: float,
) -> dict[str, Any]:
    """Performs a single authenticated newline-delimited JSON-RPC 2.0 exchange over AF_UNIX."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout_seconds)
        try:
            sock.connect(endpoint.socket_path)
        except OSError as exc:
            if exc.errno in (errno.ECONNREFUSED, errno.ENOENT):
                raise HostUnavailableError(
                    f"BatonPass host is not reachable at {endpoint.socket_path} ({errno.errorcode.get(exc.errno, exc.errno)}). {LAUNCH_HINT}",
                    code="HOST_UNAVAILABLE",
                ) from None
            safe = _sanitize_error_message(str(exc), endpoint.token)
            raise HostUnavailableError(f"Failed connecting to BatonPass IPC socket: {safe}", code="HOST_UNAVAILABLE") from None

        return _exchange_over_socket(sock, request_payload, endpoint.token, timeout_seconds)
    finally:
        try:
            sock.close()
        except OSError:
            pass


class BatonPassCuaClient:
    """Zero-dependency Python CUA client for BatonPass isolated macOS VM and Web seats.

    Quick example::

        from batonpass_cua import BatonPassCuaClient, HumanTakeoverError

        client = BatonPassCuaClient()
        client.wait_until_ready()
        shot = client.screenshot(max_width=1280)
        try:
            client.click(520, 340)
        except HumanTakeoverError:
            delta = client.wait_until_ready(auto_ack_delta=True)
            print("Human handed back:", delta.summary if delta else "")
    """

    def __init__(
        self,
        *,
        state_path: str | os.PathLike[str] | None = None,
        socket_path: str | None = None,
        token: str | None = None,
        request_timeout: float = 30.0,
        auto_sync_epoch: bool = True,
        endpoint_resolver: Callable[[], LiveHostEndpoint] | None = None,
        transport: Callable[[LiveHostEndpoint, dict[str, Any], float], dict[str, Any]] | None = None,
    ) -> None:
        if (socket_path is None) != (token is None):
            raise ValueError("Pass both socket_path and token together, or omit both to auto-discover live.json")

        self._state_path = Path(state_path).expanduser() if state_path is not None else None
        self._static_endpoint: LiveHostEndpoint | None = (
            LiveHostEndpoint(pid=0, socket_path=socket_path, token=token)
            if socket_path is not None and token is not None
            else None
        )
        self._endpoint_resolver = endpoint_resolver
        self._transport = transport or _uds_jsonrpc_exchange
        self._request_timeout = float(request_timeout)
        self._auto_sync_epoch = bool(auto_sync_epoch)
        self._next_id = 1
        self._cached_epoch: int | None = None
        self._cached_seat_instance_id: str | None = None
        self._last_timeline: TimelineSummary | None = None
        self._cached_web_floors: dict[str, tuple[int, str | None, int | None]] = {}

    def __repr__(self) -> str:
        source = (
            f"socket_path={self._static_endpoint.socket_path!r}"
            if self._static_endpoint is not None
            else f"state_path={str(self._state_path or DEFAULT_LIVE_STATE_PATH)!r}"
        )
        return f"BatonPassCuaClient({source}, epoch={self._cached_epoch!r})"

    @property
    def cached_epoch(self) -> int | None:
        return self._cached_epoch

    @property
    def cached_seat_instance_id(self) -> str | None:
        return self._cached_seat_instance_id

    @property
    def last_timeline(self) -> TimelineSummary | None:
        return self._last_timeline

    def _resolve_endpoint(self) -> LiveHostEndpoint:
        if self._endpoint_resolver is not None:
            return self._endpoint_resolver()
        if self._static_endpoint is not None:
            if self._transport is _uds_jsonrpc_exchange:
                _verify_uds_socket_path(self._static_endpoint.socket_path)
            return self._static_endpoint
        return read_verified_live_state(
            self._state_path,
            verify_socket=(self._transport is _uds_jsonrpc_exchange),
        )

    def call_rpc(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Low-level authenticated JSON-RPC call with automatic reconnect on host restart."""
        eff_timeout = float(timeout if timeout is not None else self._request_timeout)
        can_retry_discovery = self._static_endpoint is None
        attempts = 2 if can_retry_discovery else 1

        last_exc: Exception | None = None
        for attempt in range(attempts):
            endpoint = self._resolve_endpoint()
            req_id = self._next_id
            self._next_id += 1
            payload: dict[str, Any] = {
                "jsonrpc": "2.0",
                "id": req_id,
                "token": endpoint.token,
                "method": method,
            }
            if params is not None:
                payload["params"] = params

            try:
                resp = self._transport(endpoint, payload, eff_timeout)
            except HostUnavailableError as exc:
                last_exc = exc
                if attempt + 1 < attempts and exc.code in ("HOST_UNAVAILABLE", "IPC_CLOSED"):
                    time.sleep(0.05)
                    continue
                raise
            except Exception as exc:
                safe = _sanitize_error_message(str(exc), endpoint.token)
                raise BatonPassError(safe, code="IPC_ERROR") from None

            err = resp.get("error")
            if isinstance(err, dict):
                raw_msg = str(err.get("message") or f"RPC {method} failed")
                safe_msg = _sanitize_error_message(raw_msg, endpoint.token)
                rpc_code = err.get("code") if isinstance(err.get("code"), int) else None
                data = err.get("data") if isinstance(err.get("data"), dict) else {}
                err_code = data.get("errorCode") if isinstance(data.get("errorCode"), str) else None

                # If BatonPass.app restarted and rotated its bearer token between calls, re-read live.json once
                if attempt + 1 < attempts and err_code == "UNAUTHORIZED":
                    time.sleep(0.05)
                    continue

                self._raise_mapped_error(
                    safe_msg,
                    code=err_code,
                    rpc_code=rpc_code,
                    data=data,
                    snapshot=data.get("snapshot") if isinstance(data.get("snapshot"), dict) else None,
                    pending_delta=data.get("pendingDelta") if isinstance(data.get("pendingDelta"), dict) else None,
                )

            return resp.get("result")

        if last_exc is not None:
            raise last_exc
        raise HostUnavailableError("BatonPass host is unavailable", code="HOST_UNAVAILABLE")

    def _raise_mapped_error(
        self,
        message: str,
        *,
        code: str | None = None,
        rpc_code: int | None = None,
        data: dict[str, Any] | None = None,
        snapshot: dict[str, Any] | None = None,
        pending_delta: dict[str, Any] | None = None,
        decision: str | None = None,
        risk: dict[str, Any] | None = None,
        approval_tx_id: str | None = None,
        geofence: dict[str, Any] | None = None,
        directives: Sequence[dict[str, Any]] | None = None,
        co_edit_lock: dict[str, Any] | None = None,
        pending_rewind: dict[str, Any] | None = None,
    ) -> None:
        if isinstance(snapshot, dict):
            self._update_vm_floor_cache(snapshot)

        if code == "RECOVERY_REQUIRED":
            raise RecoveryRequiredError(
                message,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
            )
        if code == "REWIND_DIRECTIVE_PENDING":
            raise RewindDirectiveError(
                message,
                directive=pending_rewind,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
            )
        if code == "COEDIT_CONFLICT":
            raise CoEditConflictError(
                message,
                lock=co_edit_lock,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
            )
        if code == "SPATIAL_FENCE_BLOCKED":
            raise SpatialFenceBlockedError(
                message,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
                geofence=geofence,
            )
        if code == "HUMAN_DIRECTIVE_PENDING":
            raw_directives = (
                directives
                if directives is not None
                else (data.get("directives") if isinstance(data, dict) and isinstance(data.get("directives"), list) else ())
            )
            raise SpatialDirectiveError(
                message,
                directives=raw_directives,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
            )
        if code in _HUMAN_TAKEOVER_CODES:
            raise HumanTakeoverError(
                message,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
                pending_delta=pending_delta,
            )
        if code in _APPROVAL_DENIED_CODES:
            raise ApprovalDeniedError(
                message,
                code=code,
                decision=decision,
                risk=risk,
                approval_tx_id=approval_tx_id,
                snapshot=snapshot,
            )
        if code in _PERMISSION_DENIED_CODES:
            raise GuestPermissionError(
                message,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
            )
        if code in _HOST_UNAVAILABLE_CODES:
            raise HostUnavailableError(
                message,
                code=code,
                rpc_code=rpc_code,
                data=data,
                snapshot=snapshot,
            )
        raise BatonPassError(
            message,
            code=code,
            rpc_code=rpc_code,
            data=data,
            snapshot=snapshot,
            pending_delta=pending_delta,
        )

    def _update_vm_floor_cache(self, floor: dict[str, Any] | None) -> None:
        if not isinstance(floor, dict):
            return
        ep = floor.get("epoch")
        if isinstance(ep, int) and not isinstance(ep, bool) and ep >= 1:
            self._cached_epoch = ep
        inst = floor.get("seatInstanceId")
        if isinstance(inst, str) and inst:
            self._cached_seat_instance_id = inst

    def _ensure_vm_write_lease(
        self,
        epoch: int | None,
        seat_instance_id: str | None,
    ) -> tuple[int, str | None]:
        if epoch is not None:
            return int(epoch), seat_instance_id if seat_instance_id is not None else self._cached_seat_instance_id
        if self._cached_epoch is not None:
            return self._cached_epoch, seat_instance_id if seat_instance_id is not None else self._cached_seat_instance_id
        if not self._auto_sync_epoch:
            raise ValueError("epoch is required when auto_sync_epoch=False")

        st = self.status()
        floor = st.get("floor") if isinstance(st, dict) else None
        if isinstance(floor, dict):
            state = floor.get("state")
            if state in ("Human", "TakingOver", "Paused"):
                raise HumanTakeoverError(
                    f"Cannot act on vm_macos while floor state is {state}",
                    code="FLOOR_PREEMPTED",
                    snapshot=floor,
                )
            if state == "Reconciling":
                raise HumanTakeoverError(
                    "Human handed back control; acknowledge VmHumanDelta via wait_until_ready() or ack_delta() first",
                    code="DELTA_UNACKED",
                    snapshot=floor,
                    pending_delta=st.get("pendingDelta") if isinstance(st.get("pendingDelta"), dict) else None,
                )
        if self._cached_epoch is None:
            raise HostUnavailableError("Could not determine active vm_macos floor epoch", code="VM_UNAVAILABLE")
        return self._cached_epoch, self._cached_seat_instance_id

    # ---- Isolated macOS VM CUA API ----

    def status(self) -> dict[str, Any]:
        """Returns sanitized `vm.status` snapshot (never exposes hostPath)."""
        res = self.call_rpc("vm.status", {})
        if isinstance(res, dict):
            self._update_vm_floor_cache(res.get("floor"))
            raw_tl = res.get("timeline")
            self._last_timeline = TimelineSummary.from_dict(raw_tl) if isinstance(raw_tl, dict) else None
        return res

    def timeline(self) -> TimelineSummary | None:
        """Returns read-only semantic timeline summary (recent steps, APFS checkpoints, pending rewind).

        Returns `None` when the human currently holds control (privacy-blinded) or timeline is unavailable.
        """
        st = self.status()
        raw_tl = st.get("timeline") if isinstance(st, dict) else None
        if not isinstance(raw_tl, dict):
            return None
        parsed = TimelineSummary.from_dict(raw_tl)
        self._last_timeline = parsed
        return parsed

    def ack_rewind(self, rewind_id: str, *, want: Sequence[str] = ("focused",)) -> dict[str, Any]:
        """Acknowledges a pending human timeline rewind directive while re-observing at least one real channel (P1-4)."""
        if not isinstance(rewind_id, str) or not rewind_id.strip() or "\0" in rewind_id:
            raise ValueError("rewind_id must be a non-empty string without NUL bytes")
        clean_want = tuple(str(ch).strip() for ch in want if isinstance(ch, str) and ch.strip())
        if not clean_want:
            raise ValueError("ack_rewind requires at least one real observation channel in want (e.g. ('focused',))")
        return self.observe(want=clean_want, ack_rewind_id=rewind_id.strip())

    def spatial_fences(self) -> list[SpatialFence]:
        """Returns read-only list of active host-drawn Visual Geofences (`allow` / `deny`)."""
        st = self.status()
        raw_fences = st.get("spatialFences") if isinstance(st, dict) else None
        if not isinstance(raw_fences, list):
            return []
        return [SpatialFence.from_dict(item) for item in raw_fences if isinstance(item, dict)]

    def pending_directives(self) -> list[SpatialDirective]:
        """Returns read-only list of pending human Sketch-to-Steer directives."""
        st = self.status()
        raw_dirs = st.get("activeDirectives") if isinstance(st, dict) else None
        if not isinstance(raw_dirs, list):
            return []
        out: list[SpatialDirective] = []
        for item in raw_dirs:
            if isinstance(item, dict):
                directive = SpatialDirective.from_dict(item)
                if directive.status == "pending":
                    out.append(directive)
        return out

    def ack_directives(self, directive_ids: Sequence[str]) -> dict[str, Any]:
        """Acknowledges one or more pending human Sketch-to-Steer directives without re-capturing screenshot."""
        clean_ids = [str(d).strip() for d in directive_ids if isinstance(d, str) and d.strip()]
        if not clean_ids:
            return {"ok": True, "acknowledged": []}
        return self.observe(want=(), ack_directive_ids=clean_ids)

    def membrane_state(self) -> dict[str, Any]:
        """Returns read-only Permeable File Membrane state (sandbox drops, co-edit locks, sanitized host diffs)."""
        st = self.status()
        raw = st.get("membrane") if isinstance(st, dict) and isinstance(st.get("membrane"), dict) else {}
        raw_drops = raw.get("drops") if isinstance(raw.get("drops"), list) else []
        raw_locks = raw.get("activeLocks") if isinstance(raw.get("activeLocks"), list) else []
        raw_diffs = raw.get("recentDiffs") if isinstance(raw.get("recentDiffs"), list) else []
        return {
            "inbox_mount_name": str(raw.get("inboxMountName") or "BatonPass Inbox"),
            "inbox_guest_root": str(raw.get("inboxGuestRoot") or "/Volumes/My Shared Files/BatonPass Inbox"),
            "drops": [MembraneDrop.from_dict(item) for item in raw_drops if isinstance(item, dict)],
            "active_locks": [CoEditLock.from_dict(item) for item in raw_locks if isinstance(item, dict)],
            "recent_diffs": [CoEditDiffEvent.from_dict(item) for item in raw_diffs if isinstance(item, dict)],
        }

    def ack_membrane(
        self,
        *,
        drop_ids: Sequence[str] | None = None,
        coedit_ids: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        """Acknowledges pending sandbox drop items and/or host co-edit diff events without re-capturing screenshot."""
        clean_drops = [str(d).strip() for d in (drop_ids or ()) if isinstance(d, str) and d.strip()]
        clean_coedits = [str(c).strip() for c in (coedit_ids or ()) if isinstance(c, str) and c.strip()]
        if not clean_drops and not clean_coedits:
            return {"ok": True, "acknowledged_drops": [], "acknowledged_coedits": []}
        return self.observe(
            want=(),
            ack_drop_ids=clean_drops or None,
            ack_coedit_ids=clean_coedits or None,
        )

    def ack_delta(
        self,
        delta_version: int,
        seat_instance_id: str | None = None,
    ) -> dict[str, Any]:
        """Acknowledges `VmHumanDelta.deltaVersion` to transition `Reconciling -> Agent`."""
        params: dict[str, Any] = {"deltaVersion": int(delta_version)}
        inst = seat_instance_id or self._cached_seat_instance_id
        if inst:
            params["seatInstanceId"] = inst
        res = self.call_rpc("vm.floor.ack_delta", params)
        if isinstance(res, dict):
            floor = res.get("floor")
            self._update_vm_floor_cache(floor)
            if res.get("ok") is False:
                self._raise_mapped_error(
                    str(res.get("message") or "vm.floor.ack_delta rejected"),
                    code=res.get("code"),
                    snapshot=floor if isinstance(floor, dict) else None,
                )
        return res

    def wait_until_ready(
        self,
        *,
        poll_interval: float = 0.5,
        timeout: float | None = None,
        auto_ack_delta: bool = True,
        require_guest: bool = True,
        on_wait: Callable[[dict[str, Any]], None] | None = None,
    ) -> HumanDelta | None:
        """Waits quietly until `vm_macos` is running, connected, and in `Agent` state.

        - While the human holds control (`Human` / `TakingOver` / `Paused`), waits silently
          without ever disturbing host focus or attempting observation.
        - When the human hands back (`Reconciling`), reads the sanitized `VmHumanDelta`,
          automatically calls `vm.floor.ack_delta` if `auto_ack_delta=True`, and returns
          the `HumanDelta` so the CUA loop can immediately adapt to human edits.
        - Returns `None` if no human delta was pending.
        """
        deadline = (time.monotonic() + timeout) if timeout is not None else None
        interval = max(0.05, float(poll_interval))

        while True:
            st = self.status()
            vm_state = st.get("state")
            guest_connected = bool(st.get("guestConnected"))
            floor = st.get("floor") if isinstance(st.get("floor"), dict) else {}
            floor_state = floor.get("state")

            if vm_state == "running" and (guest_connected or not require_guest):
                if floor_state == "Agent":
                    return None

                if floor_state == "Reconciling":
                    raw_delta = st.get("pendingDelta")
                    delta = HumanDelta.from_dict(raw_delta) if isinstance(raw_delta, dict) else None
                    delta_ver = (
                        delta.delta_version
                        if delta and delta.delta_version >= 1
                        else floor.get("pendingDeltaVersion")
                    )
                    if not auto_ack_delta:
                        return delta
                    if isinstance(delta_ver, int) and delta_ver >= 1:
                        try:
                            self.ack_delta(delta_ver, floor.get("seatInstanceId"))
                        except HumanTakeoverError:
                            # Human grabbed control again mid-ack; keep waiting gracefully
                            pass
                        else:
                            return delta

            if on_wait is not None:
                on_wait(st)

            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Timed out waiting for vm_macos ready "
                    f"(vmState={vm_state!r}, guestConnected={guest_connected!r}, floorState={floor_state!r})"
                )

            sleep_for = interval
            if deadline is not None:
                sleep_for = min(sleep_for, max(0.01, deadline - time.monotonic()))
            time.sleep(sleep_for)

    def observe(
        self,
        *,
        want: Sequence[str] | None = None,
        max_width: int = 1280,
        ack_directive_ids: Sequence[str] | None = None,
        ack_drop_ids: Sequence[str] | None = None,
        ack_coedit_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        """Captures screenshot, visible windows, running apps, focused snapshot, and/or acknowledges directives/membrane/rewind."""
        params: dict[str, Any] = {}
        if want is not None:
            want_list = list(want)
            params["want"] = want_list
            if want_list:
                params["maxWidth"] = int(max_width)
        else:
            params["maxWidth"] = int(max_width)
        if ack_directive_ids is not None:
            clean_ids = [str(d).strip() for d in ack_directive_ids if isinstance(d, str) and d.strip()]
            if clean_ids:
                params["ackDirectiveIds"] = clean_ids
        if ack_drop_ids is not None:
            clean_drops = [str(d).strip() for d in ack_drop_ids if isinstance(d, str) and d.strip()]
            if clean_drops:
                params["ackDropIds"] = clean_drops
        if ack_coedit_ids is not None:
            clean_coedits = [str(c).strip() for c in ack_coedit_ids if isinstance(c, str) and c.strip()]
            if clean_coedits:
                params["ackCoEditIds"] = clean_coedits
        if ack_rewind_id is not None:
            clean_rwd = str(ack_rewind_id).strip()
            if clean_rwd:
                params["ackRewindId"] = clean_rwd
        res = self.call_rpc("vm.observe", params, timeout=45.0)
        if isinstance(res, dict):
            ep = res.get("epoch")
            inst = res.get("seatInstanceId")
            if isinstance(ep, int) and not isinstance(ep, bool) and ep >= 1:
                self._cached_epoch = ep
            if isinstance(inst, str) and inst:
                self._cached_seat_instance_id = inst
            raw_tl = res.get("timeline")
            self._last_timeline = TimelineSummary.from_dict(raw_tl) if isinstance(raw_tl, dict) else None
        return res

    def screenshot(
        self,
        *,
        max_width: int = 1280,
        save_path: str | os.PathLike[str] | None = None,
    ) -> Screenshot:
        """Captures a virtual macOS screenshot (`Screenshot`) and optionally writes it to disk."""
        obs = self.observe(want=("screenshot",), max_width=max_width)
        raw_shot = obs.get("screenshot") if isinstance(obs, dict) else None
        if not isinstance(raw_shot, dict) or not raw_shot.get("base64"):
            raise BatonPassError("vm.observe did not return screenshot data", code="INTERNAL_ERROR")
        shot = Screenshot.from_dict(raw_shot)
        if save_path is not None:
            shot.save(save_path)
        return shot

    def act(
        self,
        action: dict[str, Any],
        *,
        epoch: int | None = None,
        seat_instance_id: str | None = None,
        idempotency_key: str | None = None,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        """Executes one idempotent GUI action (`vm.act`) on the isolated macOS VM."""
        eff_epoch, eff_instance = self._ensure_vm_write_lease(epoch, seat_instance_id)
        params: dict[str, Any] = {
            "epoch": eff_epoch,
            "idempotencyKey": idempotency_key or f"cua-{uuid.uuid4().hex}",
            "action": action,
        }
        if eff_instance:
            params["seatInstanceId"] = eff_instance
        if ack_directive_ids is not None:
            clean_ids = [str(d).strip() for d in ack_directive_ids if isinstance(d, str) and d.strip()]
            if clean_ids:
                params["ackDirectiveIds"] = clean_ids
        if ack_rewind_id is not None:
            clean_rwd = str(ack_rewind_id).strip()
            if clean_rwd:
                params["ackRewindId"] = clean_rwd

        # Generous timeout for clicks/double_clicks so Stage A Spotlight Commit Card HOLD never times out early
        kind = action.get("kind")
        act_timeout = (
            max(180.0, self._request_timeout)
            if kind in ("click", "double_click", "hotkey", "drag")
            else max(45.0, self._request_timeout)
        )
        res = self.call_rpc("vm.act", params, timeout=act_timeout)
        if isinstance(res, dict):
            snap = res.get("snapshot") if isinstance(res.get("snapshot"), dict) else None
            self._update_vm_floor_cache(snap)
            if res.get("ok") is False:
                self._raise_mapped_error(
                    str(res.get("message") or f"vm.act({action.get('kind')}) failed"),
                    code=res.get("code"),
                    snapshot=snap,
                    pending_delta=res.get("pendingDelta") if isinstance(res.get("pendingDelta"), dict) else None,
                    decision=res.get("decision"),
                    risk=res.get("risk") if isinstance(res.get("risk"), dict) else None,
                    approval_tx_id=res.get("approvalTxId"),
                    geofence=res.get("geofence") if isinstance(res.get("geofence"), dict) else None,
                    directives=res.get("directives") if isinstance(res.get("directives"), list) else None,
                    pending_rewind=res.get("pendingRewind") if isinstance(res.get("pendingRewind"), dict) else None,
                )
        return res

    def click(
        self,
        x: float,
        y: float,
        *,
        button: str = "left",
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "click", "x": float(x), "y": float(y), "button": button},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def double_click(
        self,
        x: float,
        y: float,
        *,
        button: str = "left",
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "double_click", "x": float(x), "y": float(y), "button": button},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def move(
        self,
        x: float,
        y: float,
        *,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "move", "x": float(x), "y": float(y)},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def drag(
        self,
        from_x: float,
        from_y: float,
        to_x: float,
        to_y: float,
        *,
        duration_ms: int | None = None,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        action: dict[str, Any] = {
            "kind": "drag",
            "fromX": float(from_x),
            "fromY": float(from_y),
            "toX": float(to_x),
            "toY": float(to_y),
        }
        if duration_ms is not None:
            action["durationMs"] = int(duration_ms)
        return self.act(action, ack_directive_ids=ack_directive_ids, ack_rewind_id=ack_rewind_id)

    def scroll(
        self,
        x: float,
        y: float,
        *,
        delta_x: float = 0.0,
        delta_y: float = 0.0,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {
                "kind": "scroll",
                "x": float(x),
                "y": float(y),
                "deltaX": float(delta_x),
                "deltaY": float(delta_y),
            },
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def type_text(
        self,
        text: str,
        *,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "type", "text": text},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def hotkey(
        self,
        key: str,
        modifiers: Sequence[str] = (),
        *,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        action: dict[str, Any] = {"kind": "hotkey", "key": key}
        mods = list(modifiers)
        if mods:
            action["modifiers"] = mods
        return self.act(action, ack_directive_ids=ack_directive_ids, ack_rewind_id=ack_rewind_id)

    def open_app(
        self,
        name: str,
        *,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "open_app", "app": name},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def wait(
        self,
        ms: int,
        *,
        ack_directive_ids: Sequence[str] | None = None,
        ack_rewind_id: str | None = None,
    ) -> dict[str, Any]:
        return self.act(
            {"kind": "wait", "ms": int(ms)},
            ack_directive_ids=ack_directive_ids,
            ack_rewind_id=ack_rewind_id,
        )

    def exec_command(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout_ms: int = 15_000,
        epoch: int | None = None,
        seat_instance_id: str | None = None,
        idempotency_key: str | None = None,
        ack_rewind_id: str | None = None,
        ipc_timeout: float | None = None,
    ) -> ExecResult:
        """Executes a shell command inside the isolated macOS VM (`vm.exec`).

        High-risk commands pause for human Commit Card approval on the host;
        denied/rejected/cancelled/timed-out commands raise `ApprovalDeniedError`.
        """
        eff_epoch, eff_instance = self._ensure_vm_write_lease(epoch, seat_instance_id)
        clamped_ms = max(1_000, min(60_000, int(timeout_ms)))
        params: dict[str, Any] = {
            "epoch": eff_epoch,
            "idempotencyKey": idempotency_key or f"exec-{uuid.uuid4().hex}",
            "command": command,
            "timeoutMs": clamped_ms,
        }
        if eff_instance:
            params["seatInstanceId"] = eff_instance
        if cwd is not None:
            params["cwd"] = cwd
        if ack_rewind_id is not None:
            clean_rwd = str(ack_rewind_id).strip()
            if clean_rwd:
                params["ackRewindId"] = clean_rwd

        # Generous IPC timeout so human Commit Card HOLD review never prematurely times out
        eff_ipc_timeout = float(
            ipc_timeout if ipc_timeout is not None else max(300.0, (clamped_ms / 1000.0) + 240.0)
        )
        res = self.call_rpc("vm.exec", params, timeout=eff_ipc_timeout)
        if not isinstance(res, dict):
            raise BatonPassError("Unexpected non-object response from vm.exec", code="INTERNAL_ERROR")

        snap = res.get("snapshot") if isinstance(res.get("snapshot"), dict) else None
        self._update_vm_floor_cache(snap)

        if res.get("ok") is False:
            self._raise_mapped_error(
                str(res.get("message") or "vm.exec failed"),
                code=res.get("code"),
                snapshot=snap,
                pending_delta=res.get("pendingDelta") if isinstance(res.get("pendingDelta"), dict) else None,
                decision=res.get("decision"),
                risk=res.get("risk") if isinstance(res.get("risk"), dict) else None,
                approval_tx_id=res.get("approvalTxId"),
                co_edit_lock=res.get("coEditLock") if isinstance(res.get("coEditLock"), dict) else None,
                pending_rewind=res.get("pendingRewind") if isinstance(res.get("pendingRewind"), dict) else None,
            )
        return ExecResult.from_dict(res)

    # ---- Lightweight Web Seat Convenience API ----

    def web_list(self) -> list[dict[str, Any]]:
        """Lists active isolated Web seats owned by this principal."""
        res = self.call_rpc("seat.list", {})
        seats = res.get("seats") if isinstance(res, dict) else []
        if isinstance(seats, list):
            for s in seats:
                if isinstance(s, dict) and isinstance(s.get("seatId"), str) and isinstance(s.get("floor"), dict):
                    f = s["floor"]
                    if isinstance(f.get("epoch"), int):
                        self._cached_web_floors[s["seatId"]] = (
                            f["epoch"],
                            f.get("seatInstanceId"),
                            f.get("docGen") if isinstance(f.get("docGen"), int) else None,
                        )
            return seats
        return []

    def web_open(self, url: str | None = None, *, title: str | None = None) -> dict[str, Any]:
        """Opens a new isolated memory-partition Web seat."""
        params: dict[str, Any] = {}
        if url is not None:
            params["url"] = url
        if title is not None:
            params["title"] = title
        res = self.call_rpc("seat.open", params)
        seat = res.get("seat") if isinstance(res, dict) else None
        if isinstance(seat, dict) and isinstance(seat.get("seatId"), str) and isinstance(seat.get("floor"), dict):
            f = seat["floor"]
            if isinstance(f.get("epoch"), int):
                self._cached_web_floors[seat["seatId"]] = (
                    f["epoch"],
                    f.get("seatInstanceId"),
                    f.get("docGen") if isinstance(f.get("docGen"), int) else None,
                )
        return res

    def web_close(self, seat_id: str) -> dict[str, Any]:
        """Closes a Web seat and revokes its storage/proxy grant."""
        self._cached_web_floors.pop(seat_id, None)
        return self.call_rpc("seat.close", {"seatId": seat_id})

    def web_observe(
        self,
        seat_id: str,
        *,
        want: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        """Observes a Web seat (privacy-blinded while human holds control)."""
        params: dict[str, Any] = {"seatId": seat_id}
        if want is not None:
            params["want"] = list(want)
        res = self.call_rpc("observe", params, timeout=45.0)
        if isinstance(res, dict) and isinstance(res.get("epoch"), int):
            prev = self._cached_web_floors.get(seat_id)
            self._cached_web_floors[seat_id] = (
                res["epoch"],
                prev[1] if prev else None,
                res.get("docGen") if isinstance(res.get("docGen"), int) else (prev[2] if prev else None),
            )
        return res

    def web_act(
        self,
        seat_id: str,
        action: dict[str, Any],
        *,
        epoch: int | None = None,
        seat_instance_id: str | None = None,
        doc_gen: int | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Performs an idempotent action on a Web seat."""
        cached = self._cached_web_floors.get(seat_id)
        if epoch is None:
            if cached is not None:
                epoch, cached_inst, cached_doc = cached
                if seat_instance_id is None:
                    seat_instance_id = cached_inst
                if doc_gen is None:
                    doc_gen = cached_doc
            else:
                st = self.web_floor_status(seat_id)
                floor = st.get("floor") if isinstance(st, dict) else {}
                epoch = floor.get("epoch")
                seat_instance_id = seat_instance_id or floor.get("seatInstanceId")
                doc_gen = doc_gen or floor.get("docGen")
        if not isinstance(epoch, int) or epoch < 1:
            raise BatonPassError(f"Could not resolve valid epoch for Web seat {seat_id}", code="INVALID_PARAMS")

        params: dict[str, Any] = {
            "seatId": seat_id,
            "epoch": epoch,
            "idempotencyKey": idempotency_key or f"web-{uuid.uuid4().hex}",
            "action": action,
        }
        if seat_instance_id:
            params["seatInstanceId"] = seat_instance_id
        if doc_gen is not None:
            params["docGen"] = int(doc_gen)

        res = self.call_rpc("act", params, timeout=45.0)
        if isinstance(res, dict):
            snap = res.get("snapshot") if isinstance(res.get("snapshot"), dict) else None
            if snap and isinstance(snap.get("epoch"), int):
                self._cached_web_floors[seat_id] = (
                    snap["epoch"],
                    snap.get("seatInstanceId"),
                    snap.get("docGen") if isinstance(snap.get("docGen"), int) else None,
                )
            if res.get("ok") is False:
                self._raise_mapped_error(
                    str(res.get("message") or f"Web act on {seat_id} failed"),
                    code=res.get("code"),
                    snapshot=snap,
                    pending_delta=res.get("pendingDelta") if isinstance(res.get("pendingDelta"), dict) else None,
                )
        return res

    def web_floor_status(self, seat_id: str) -> dict[str, Any]:
        res = self.call_rpc("floor.status", {"seatId": seat_id})
        floor = res.get("floor") if isinstance(res, dict) else None
        if isinstance(floor, dict) and isinstance(floor.get("epoch"), int):
            self._cached_web_floors[seat_id] = (
                floor["epoch"],
                floor.get("seatInstanceId"),
                floor.get("docGen") if isinstance(floor.get("docGen"), int) else None,
            )
        return res

    def web_floor_wait(
        self,
        seat_id: str,
        *,
        after_epoch: int | None = None,
        after_delta_version: int | None = None,
        timeout_ms: int = 30_000,
    ) -> dict[str, Any]:
        clamped_ms = max(10, min(60_000, int(timeout_ms)))
        params: dict[str, Any] = {"seatId": seat_id, "timeoutMs": clamped_ms}
        if after_epoch is not None:
            params["afterEpoch"] = int(after_epoch)
        if after_delta_version is not None:
            params["afterDeltaVersion"] = int(after_delta_version)
        return self.call_rpc("floor.wait", params, timeout=(clamped_ms / 1000.0) + 10.0)

    def web_ack_delta(
        self,
        seat_id: str,
        delta_version: int,
        seat_instance_id: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"seatId": seat_id, "deltaVersion": int(delta_version)}
        if seat_instance_id:
            params["seatInstanceId"] = seat_instance_id
        return self.call_rpc("floor.ack_delta", params)

    def outbox_list(self, seat_id: str | None = None) -> list[dict[str, Any]]:
        """Read-only list of held or resolved Commit Card transactions (cannot approve)."""
        params = {"seatId": seat_id} if seat_id is not None else {}
        res = self.call_rpc("outbox.list", params)
        txs = res.get("transactions") if isinstance(res, dict) else []
        return txs if isinstance(txs, list) else []

    def outbox_get(self, tx_id: str) -> dict[str, Any] | None:
        """Read-only lookup of a single Commit Card transaction (cannot approve)."""
        res = self.call_rpc("outbox.get", {"txId": tx_id})
        tx = res.get("transaction") if isinstance(res, dict) else None
        return tx if isinstance(tx, dict) else None
