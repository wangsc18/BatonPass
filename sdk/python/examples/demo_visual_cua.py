#!/usr/bin/env python3
"""Zero-config visual CUA demo for BatonPass Isolated macOS VM.

Demonstrates:
1. Auto-discovering the running BatonPass.app via verified `~/.batonpass/live.json`.
2. Waiting quietly for the VM + Guest Agent (`AF_VSOCK 52910`) + Agent floor lease.
3. Capturing a clean CUA screenshot (never polluted by the host's cyan cursor overlay).
4. Driving smooth visible host-overlay cursor trajectories + read-only observations & shell command.
5. With `--interactive-tour`: experiencing instant through-the-glass human takeover
   (`HumanTakeoverError` -> silent `wait_until_ready()` -> `HumanDelta` -> seamless resume).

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
    GuestPermissionError,
    HostUnavailableError,
    HumanTakeoverError,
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
        if delta.total_folder_changed_count > 0:
            print(f"            共享目录改动: {delta.total_folder_changed_count} 处")


def _safe_step(client: BatonPassCuaClient, description: str, fn) -> bool:
    """Runs one CUA step; if human clicks through the glass mid-step, waits & resumes cleanly."""
    while True:
        try:
            fn()
            return True
        except HumanTakeoverError as exc:
            print(f"\n  ✋ 检测到人类接管（{exc.code or exc.floor_state}）— 立即暂停「{description}」并静默等待交还…")
            _wait_ready_verbose(client, label="等待人类点击【交还】")
            print(f"  ▶ 继续执行：{description}")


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
    if args.interactive_tour:
        print("\n✨ 交互式穿玻璃接管演示已开启（共 %d 轮）！" % rounds)
        print("   👉 随时在宿主机直接点击虚拟 macOS 画面，青色光标会立刻消失、边框变琥珀色 ○ YOU；")
        print("   👉 操作完点顶栏【交还】后，本脚本会自动收到 HumanDelta 并无缝续跑。\n")

    for r in range(1, rounds + 1):
        for idx, (x, y) in enumerate(waypoints, start=1):
            label = f"第 {r}/{rounds} 轮 · 平滑移动光标至 ({x}, {y}) [{idx}/{len(waypoints)}]"
            print(f"  [act] {label}")
            try:
                _safe_step(client, label, lambda tx=x, ty=y: client.move(tx, ty))
            except GuestPermissionError as exc:
                print(f"  [warn] 指针动作跳过（缺少辅助功能权限）: {exc}")
                return 0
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
