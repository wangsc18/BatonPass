#!/usr/bin/env python3
"""Zero-config visual CUA demo for BatonPass Isolated macOS VM.

Demonstrates:
1. Auto-discovering the running BatonPass.app via verified `~/.batonpass/live.json`.
2. Waiting quietly for the VM + Guest Agent (`AF_VSOCK 52910`) + Agent floor lease.
3. Capturing a clean CUA screenshot (never polluted by the host's cyan cursor overlay).
4. Driving smooth visible host-overlay cursor trajectories + read-only observations & shell command.
5. With `--interactive-tour`: experiencing instant through-the-glass human takeover
   (`HumanTakeoverError` -> silent `wait_until_ready()` -> `HumanDelta` -> seamless resume),
   glass-layer Sketch-to-Steer spatial directives (`SpatialDirectiveError` -> print human instruction &
   boxed AX controls -> `ack_directives` -> steer cursor to boxed center), and Visual Geofence
   enforcement (`SpatialFenceBlockedError` -> print fence details & safely bypass to next waypoint).

Usage:
    python3 sdk/python/examples/demo_visual_cua.py
    python3 sdk/python/examples/demo_visual_cua.py --interactive-tour
    python3 sdk/python/examples/demo_visual_cua.py --save-screenshot /tmp/vm-screen.jpg
"""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
import time

# Allow running directly without setting PYTHONPATH
SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from batonpass_cua import (  # noqa: E402
    ApprovalDeniedError,
    BatonPassCuaClient,
    CoEditConflictError,
    GuestPermissionError,
    HostUnavailableError,
    HumanTakeoverError,
    RewindDirectiveError,
    SpatialDirective,
    SpatialDirectiveError,
    SpatialFenceBlockedError,
)


def _format_wait_status(st: dict) -> str:
    vm_state = st.get("state", "unknown")
    connected = bool(st.get("guestConnected"))
    floor = st.get("floor") if isinstance(st.get("floor"), dict) else {}
    floor_state = floor.get("state", "unknown")
    return f"vm={vm_state}, guestConnected={connected}, floor={floor_state}"


def _wait_ready_verbose(client: BatonPassCuaClient, *, label: str = "等待虚拟 macOS 就绪") -> None:
    last_line = ""

    def _on_wait(st: dict) -> None:
        nonlocal last_line
        line = _format_wait_status(st)
        if line != last_line:
            print(f"  [wait] {label} ({line}) ...")
            last_line = line

    delta = client.wait_until_ready(poll_interval=0.5, auto_ack_delta=True, on_wait=_on_wait)
    if delta is not None:
        print(f"  [handoff] 人类已交还控制权 (epoch={delta.epoch}, v{delta.delta_version}): {delta.summary}")
        if delta.changed_apps:
            print(f"            应用变化: {', '.join(delta.changed_apps)}")
        if delta.pinned_human_edits:
            print(f"            人类关键改动: {' ; '.join(delta.pinned_human_edits[:4])}")
        if delta.demonstration:
            print(f"            🎬 人类单次示范轨迹 ({len(delta.demonstration)} 步):")
            for step in delta.demonstration[:6]:
                redacted = " [隐私已致盲]" if step.privacy_redacted else ""
                print(f"              #{step.seq} [{step.kind}] {step.summary}{redacted}")
            if len(delta.demonstration) > 6:
                print(f"              … (+{len(delta.demonstration) - 6} 步)")
        if delta.total_folder_changed_count > 0:
            print(f"            共享目录改动: {delta.total_folder_changed_count} 处")


def _format_control_brief(ctrl: dict) -> str:
    role = str(ctrl.get("role") or "AXElement")
    label = ctrl.get("label") or ctrl.get("title") or ""
    return f"{role}({label})" if label else role


def _handle_spatial_directives(
    client: BatonPassCuaClient,
    directives: tuple[SpatialDirective, ...] | list[SpatialDirective],
    disp_w: int,
    disp_h: int,
) -> None:
    """Prints human Sketch-to-Steer directives & boxed AX controls, acknowledges them, and steers cursor to center."""
    if not directives:
        return
    ids_to_ack: list[str] = []
    for d in directives:
        ids_to_ack.append(d.id)
        cx, cy = d.center_pixels(disp_w, disp_h)
        print(f"\n  🎯 收到人类空间指引 [{d.id}] -> 目标中心 ({cx}, {cy})：{d.instruction}")
        if d.controls_in_box:
            preview = ", ".join(_format_control_brief(c) for c in d.controls_in_box[:6])
            extra = f" (+{len(d.controls_in_box) - 6} 项)" if len(d.controls_in_box) > 6 else ""
            print(f"            框内 AX 控件 ({len(d.controls_in_box)}): {preview}{extra}")
        else:
            print("            框内 AX 控件: (无可见控件或已隐私脱敏)")

    client.ack_directives(ids_to_ack)
    target = directives[-1]
    tx, ty = target.center_pixels(disp_w, disp_h)
    print(f"  ▶ 已确认指引并平滑引导青色光标至圈选中心 ({tx}, {ty})")
    try:
        client.move(tx, ty)
    except SpatialFenceBlockedError as fence_exc:
        print(
            f"  ⛔ 圈选中心 ({tx}, {ty}) 命中电子围栏"
            f"（{fence_exc.fence_label or fence_exc.fence_kind or fence_exc.blocked_by}）：{fence_exc} — 安全绕开"
        )
    except HumanTakeoverError as takeover_exc:
        print(f"\n  ✋ 引导光标途中检测到人类接管（{takeover_exc.code or takeover_exc.floor_state}）— 静默等待交还…")
        _wait_ready_verbose(client, label="等待人类点击【交还】")


def _format_size(size_bytes: int) -> str:
    if size_bytes < 1024:
        return f"{size_bytes} B"
    kb = size_bytes / 1024.0
    if kb < 1024.0:
        return f"{kb:.1f} KB"
    return f"{kb / 1024.0:.1f} MB"


def _poll_and_ack_membrane(client: BatonPassCuaClient, seen_locks: set[str]) -> None:
    """Announces newly dropped APFS sandbox files & host co-edit diffs and acknowledges them cleanly."""
    try:
        mem = client.membrane_state()
    except (HumanTakeoverError, HostUnavailableError):
        return

    pending_drops = [d for d in mem.get("drops") or [] if d.status == "pending"]
    pending_diffs = [ev for ev in mem.get("recent_diffs") or [] if ev.status == "pending"]
    active_locks = mem.get("active_locks") or []

    for drop in pending_drops:
        kind_tag = "目录" if drop.is_directory else "文件"
        method_tag = "APFS 写时复制" if drop.clone_method == "apfs_clone" else "安全拷贝"
        print(
            f"\n  📥 收到宿主机投喂{kind_tag} [{drop.id}]: {drop.file_name} "
            f"({_format_size(drop.size_bytes)}, {method_tag})"
        )
        print(f"            沙盒路径: {drop.guest_path}")

    for diff in pending_diffs:
        redacted_tag = " [已隐私脱敏]" if diff.privacy_redacted else ""
        print(
            f"\n  ✏️ 宿主机协编变动 [{diff.id}] ({diff.change_type}){redacted_tag}: "
            f"{diff.guest_path} — {diff.summary}"
        )
        if diff.diff_preview:
            for line in diff.diff_preview.splitlines()[:4]:
                print(f"            {line}")

    current_lock_paths = {lk.guest_path for lk in active_locks}
    for lk in active_locks:
        if lk.guest_path not in seen_locks:
            reason_cn = "宿主机编辑器锁定" if lk.reason == "editor_lock" else "宿主机刚保存"
            print(f"  🔒 协编避让生效: {lk.guest_path} ({reason_cn})")
    seen_locks.clear()
    seen_locks.update(current_lock_paths)

    if pending_drops or pending_diffs:
        try:
            client.ack_membrane(
                drop_ids=[d.id for d in pending_drops] or None,
                coedit_ids=[ev.id for ev in pending_diffs] or None,
            )
        except (HumanTakeoverError, HostUnavailableError):
            pass


def _safe_step(
    client: BatonPassCuaClient,
    description: str,
    fn,
    *,
    disp_w: int = 1440,
    disp_h: int = 900,
) -> bool:
    """Runs one CUA step; handles human takeover, Sketch-to-Steer directives, and Visual Geofence blocks cleanly."""
    directive_hops = 0
    while True:
        try:
            fn()
            return True
        except HumanTakeoverError as exc:
            print(f"\n  ✋ 检测到人类接管（{exc.code or exc.floor_state}）— 立即暂停「{description}」并静默等待交还…")
            _wait_ready_verbose(client, label="等待人类点击【交还】")
            print(f"  ▶ 继续执行：{description}")
        except SpatialDirectiveError as exc:
            directive_hops += 1
            directives = exc.directives or tuple(client.pending_directives())
            _handle_spatial_directives(client, directives, disp_w, disp_h)
            if directive_hops >= 4:
                return True
        except RewindDirectiveError as exc:
            mounts = ", ".join(exc.restored_mount_names) if exc.restored_mount_names else "无共享卷变更"
            print(
                f"\n  🕒 收到人类时间轴倒带指令 [{exc.rewind_id or 'pending'}] -> "
                f"「{exc.target_label or exc.target_checkpoint_id}」（已恢复：{mounts}）"
            )
            if exc.instruction:
                print(f"            新思路指引: {exc.instruction}")
            if exc.rewind_id:
                client.ack_rewind(exc.rewind_id)
                print(f"  ▶ 已确认倒带 [{exc.rewind_id}] 并按新思路续跑：{description}")
            else:
                return False
        except SpatialFenceBlockedError as exc:
            fence_tag = exc.fence_label or exc.fence_kind or exc.blocked_by or "geofence"
            pt = exc.attempted_point
            pt_str = f" @ ({round(pt['x'])}, {round(pt['y'])})" if pt else ""
            print(f"  ⛔ 电子围栏拦截「{description}」[{fence_tag}{pt_str}]: {exc} — 安全跳过此路径点")
            return False


def run_demo(args: argparse.Namespace) -> int:
    client = BatonPassCuaClient(state_path=args.state)
    print("⬡ BatonPass Python CUA 可视化演示（零第三方依赖）")

    _wait_ready_verbose(client, label="连接 BatonPass.app 与虚拟 macOS Guest Agent")
    st = client.status()
    perms = st.get("guestPermissions") or {}
    print(
        f"  [ok] 已连接: state={st.get('state')}, epoch={client.cached_epoch}, "
        f"accessibility={perms.get('accessibility')}, screenRecording={perms.get('screenRecording')}"
    )
    shared = st.get("sharedFolders") or []
    if shared:
        mounts = ", ".join(f"{f['mountName']} ({f['mode']})" for f in shared)
        print(f"  [ok] 已授权共享目录（仅 guest 视角）: {mounts}")

    # 1. Capture clean screenshot (host cyan overlay is strictly invisible to guest capture)
    disp_w, disp_h = 1440, 900
    try:
        shot = client.screenshot(max_width=args.max_width, save_path=args.save_screenshot)
        disp_w = shot.display_width or disp_w
        disp_h = shot.display_height or disp_h
        print(
            f"  [observe] 截屏成功: logical={disp_w}x{disp_h} (@{shot.scale}x), "
            f"image={shot.image_width}x{shot.image_height}, bytes={len(shot.to_bytes())}"
        )
        if args.save_screenshot:
            print(f"            已保存至: {args.save_screenshot}")
    except GuestPermissionError as exc:
        print(f"  [warn] 截屏跳过（缺少录屏权限）: {exc}")
        ds = st.get("displaySize") or {}
        disp_w = int(ds.get("width") or disp_w)
        disp_h = int(ds.get("height") or disp_h)
    except HumanTakeoverError:
        _wait_ready_verbose(client, label="等待人类交还")

    # 2. Safe read-only app & window observation
    def _inspect_apps() -> None:
        obs = client.observe(want=("apps", "windows"))
        apps = [a.get("name", "") for a in (obs.get("apps") or []) if isinstance(a, dict)]
        print(f"  [observe] 运行中应用 ({len(apps)}): {', '.join(apps[:8])}")

    _safe_step(client, "观察当前桌面应用", _inspect_apps)

    # 3. Safe read-only shell command (ALLOW tier — no Commit Card needed)
    def _run_readonly_cmd() -> None:
        res = client.exec_command("sw_vers && uname -m", timeout_ms=10_000)
        summary = " | ".join(line.strip() for line in res.stdout.splitlines() if line.strip())
        print(f"  [exec] sw_vers && uname -m -> exit={res.exit_code} ({res.duration_ms}ms): {summary}")

    try:
        _safe_step(client, "执行只读系统信息检查", _run_readonly_cmd)
    except ApprovalDeniedError as exc:
        print(f"  [exec] 命令未获批准: {exc}")

    # 4. Visible smooth cyan cursor trajectory across safe center waypoints (zero clicks!)
    waypoints = [
        (round(disp_w * 0.30), round(disp_h * 0.32)),
        (round(disp_w * 0.70), round(disp_h * 0.32)),
        (round(disp_w * 0.70), round(disp_h * 0.66)),
        (round(disp_w * 0.30), round(disp_h * 0.66)),
        (round(disp_w * 0.50), round(disp_h * 0.48)),
    ]

    rounds = args.rounds if args.interactive_tour else 1
    seen_locks: set[str] = set()
    if args.interactive_tour:
        print("\n✨ 交互式玻璃层协同演示已开启（共 %d 轮）！" % rounds)
        print("   👉 [接管与示范] 随时直接点击虚拟 macOS 画面操作一遍，点【交还】后自动打印脱敏 1-shot 人类示范轨迹并续跑；")
        print("   👉 [时间轴倒带] 点顶栏 ⋯ → 🕒 打开操作时间轴与倒带，拖动检查点并输入新思路倒带，脚本会自动捕获 RewindDirectiveError 并确认换思路；")
        print("   👉 [指引] 按住 Option (⌥) + 拖拽/点击画面（或点顶栏 🎯 指引）画框输入批注，脚本会自动读取框内控件并转向；")
        print("   👉 [围栏] 点顶栏 ⋯ → 🚧 绿区 / ⛔ 红区 画电子围栏，路径点触碰围栏时将被宿主物理拦截并安全绕开；")
        print("   👉 [半透膜] 直接把宿主机文件拖进虚拟 macOS 画面（或拖出到桌面），或在宿主机保存共享文件，脚本实时播报。\n")
        tl = client.timeline()
        if tl is not None:
            print(f"  [timeline] 录制={'开启' if tl.recording_enabled else '暂停'}，累计步骤={tl.total_steps}，检查点={len(tl.checkpoints)}")
        _poll_and_ack_membrane(client, seen_locks)

    for r in range(1, rounds + 1):
        for idx, (x, y) in enumerate(waypoints, start=1):
            if args.interactive_tour:
                _poll_and_ack_membrane(client, seen_locks)
            label = f"第 {r}/{rounds} 轮 · 平滑移动光标至 ({x}, {y}) [{idx}/{len(waypoints)}]"
            print(f"  [act] {label}")
            try:
                _safe_step(
                    client,
                    label,
                    lambda tx=x, ty=y: client.move(tx, ty),
                    disp_w=disp_w,
                    disp_h=disp_h,
                )
            except GuestPermissionError as exc:
                print(f"  [warn] 指针动作跳过（缺少辅助功能权限）: {exc}")
                return 0
            except CoEditConflictError as exc:
                print(f"  🔒 协编防撞拦截: {exc}")
            time.sleep(args.step_delay)

    print("\n✅ 演示完成！")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="BatonPass Visual CUA Demo (Zero-Dependency Python SDK)")
    parser.add_argument("--state", default=None, help="Path to BatonPass live.json (default: ~/.batonpass/live.json)")
    parser.add_argument("--max-width", type=int, default=1280, help="Screenshot max width in pixels (320..1920)")
    parser.add_argument("--save-screenshot", default=None, help="Optional path to save captured JPEG screenshot")
    parser.add_argument(
        "--interactive-tour",
        action="store_true",
        help="Loop cursor motion across multiple rounds so you can test through-the-glass human takeover & handoff",
    )
    parser.add_argument("--rounds", type=int, default=3, help="Number of rounds in --interactive-tour mode")
    parser.add_argument("--step-delay", type=float, default=0.45, help="Pause between cursor waypoints (seconds)")
    args = parser.parse_args(argv)

    try:
        return run_demo(args)
    except HostUnavailableError as exc:
        print(f"❌ 无法连接到 BatonPass：{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\n已停止演示。")
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
