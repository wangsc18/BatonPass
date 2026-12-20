# BatonPass Python CUA SDK（零第三方依赖）

一个纯 Python 标准库实现（Python 3.10+，**零 `pip install`**）的 GUI Agent / Computer-Use Agent (CUA) 客户端，直接复用本机运行中 `BatonPass.app` 的加密本地 UDS 通道（`~/.batonpass/live.json`），同时驱动 **隔离虚拟 macOS** 与 **隔离 Web 座席**。

## 核心特性

- **零配置自动发现 + 安全校验对齐**：与 `@batonpass/core` 同等严格校验 `~/.batonpass/live.json`（`0o700` 目录、`O_NOFOLLOW`、`0o600` 属主文件、`<= 64 KiB`、`AF_UNIX` socket `S_ISSOCK` 校验、错误消息与 `repr()` 永不泄露 bearer token），支持 `BatonPass.app` 重启后自动重连。
- **宿主机青色轨迹可视化，零污染 CUA 截屏**：`click`/`move`/`drag`/`type_text`/`exec_command` 自动在宿主机穿透层绘制 60fps 青色光标与进展卡片，而 `screenshot()` 抓到的虚拟 macOS 画面始终 100% 干净。
- **3 行代码实现优雅人机协作**：人类随时直接点击虚拟 macOS 画面（穿玻璃接管）或点【接管】时，SDK 抛出 `HumanTakeoverError`；调用 `wait_until_ready(auto_ack_delta=True)` 即可静默等待，交还后自动确认 `vm.floor.ack_delta` 并返回脱敏后的 `HumanDelta` 摘要。
- **高危终端与原生点击气闸审批闭环**：`exec_command()` 与 `click()`/`double_click()` 自动分级（`ALLOW` / `HOLD` / `DENY`），高危操作在宿主机弹出聚光灯 Commit Card 等待批准或一键 `✋ 我来操作`；被拒绝/取消/禁止时抛出 `ApprovalDeniedError`（接管则抛出 `HumanTakeoverError`）。
- **玻璃层空间圈画指挥（Sketch-to-Steer）与可视化电子围栏（Visual Geofence）**：人类在宿主机玻璃层按 `Option (⌥) + 拖拽` 下发空间指引或画 `🚧 绿区` / `⛔ 红区` 围栏（100% 宿主机独占、零 MCP 写暴露）；SDK 通过 `spatial_fences()`、`pending_directives()`、`ack_directives(ids)` 读取与确认，并在 `act()` 遇未确认指引时抛出 `SpatialDirectiveError`（含 `.directives` 与框内脱敏 AX 控件）、遇围栏阻断时抛出 `SpatialFenceBlockedError`。
- **可渗透半透膜文件投喂与跨宿主机协编防撞（Permeable File Membrane）**：人类把宿主机文件拖到虚拟 macOS 画面（或点 `📥 投喂`）即经 APFS 写时复制安全投入 `/Volumes/My Shared Files/BatonPass Inbox`（宿主机原件 0 修改、0 `hostPath` 泄露）；SDK 通过 `membrane_state()` 与 `ack_membrane(drop_ids=..., coedit_ids=...)` 读取投喂清单（`MembraneDrop`）、活文件协编锁（`CoEditLock`）及脱敏 Diff（`CoEditDiffEvent`），若 `exec_command()` 企图覆写宿主机人类正编辑的文件将抛出 `CoEditConflictError`。
- **统一语义轨迹（1-Shot 示范 + 黑盒 CUA 捕获）与操作时间轴倒带（Wave 4）**：人类接管操作并点击【交还】后，`HumanDelta.demonstration` 自动携带脱敏后的 1-shot 语义示范（零明文密码、零密码长度侧信道）；SDK 通过 `timeline()`（返回 `TimelineSummary`、`RecordedStep`、`TimelineCheckpoint`、`RewindDirective`）读取只读轨迹与检查点，当人类在宿主机时间轴执行倒带并换思路时，`act()` / `exec_command()` 会抛出 `RewindDirectiveError`，调用 `ack_rewind(exc.rewind_id)` 或传入 `ack_rewind_id` 即可同步记忆并按新思路续跑。

## 快速运行可视化演示

```bash
# 确保 BatonPass.app 已启动，隔离虚拟 macOS 运行中且顶栏显示「🟢 MCP 就绪」
python3 sdk/python/examples/demo_visual_cua.py

# 交互式体验「穿玻璃接管 + ⌥ 空间圈画指挥转向 + 绿/红电子围栏 + 拖文件写时复制投喂与协编播报」
python3 sdk/python/examples/demo_visual_cua.py --interactive-tour
```

## 20 行接入主流 CUA / VLM 模型

将 `sdk/python` 加入 `PYTHONPATH`（或直接复制 `sdk/python/batonpass_cua.py` 到你的项目）：

### 1. OpenAI CUA（`computer-use-preview` / Responses API）

```python
from openai import OpenAI
from batonpass_cua import BatonPassCuaClient, HumanTakeoverError

llm, bp = OpenAI(), BatonPassCuaClient()
bp.wait_until_ready()
shot = bp.screenshot(max_width=1280)
resp = llm.responses.create(
    model="computer-use-preview",
    tools=[{"type": "computer_use_preview", "display_width": shot.display_width, "display_height": shot.display_height, "environment": "mac"}],
    input=[{"role": "user", "content": [{"type": "input_text", "text": "打开计算器并计算 128 * 37"}, {"type": "input_image", "image_url": f"data:{shot.mime_type};base64,{shot.base64_data}"}]}],
    truncation="auto",
)
for item in resp.output:
    if item.type == "computer_call":
        act = item.action
        try:
            if act.type == "click": bp.click(act.x, act.y)
            elif act.type == "type": bp.type_text(act.text)
            elif act.type == "keypress": bp.hotkey(act.keys[-1], act.keys[:-1])
        except HumanTakeoverError:
            delta = bp.wait_until_ready(auto_ack_delta=True)  # 人类交还后把 delta.summary 喂回模型
```

### 2. Anthropic Computer Use（`computer_20250124`）

```python
import anthropic
from batonpass_cua import BatonPassCuaClient, HumanTakeoverError

claude, bp = anthropic.Anthropic(), BatonPassCuaClient()
bp.wait_until_ready()
shot = bp.screenshot(max_width=1280)
msg = claude.beta.messages.create(
    model="claude-sonnet-4-20250514", max_tokens=1024, betas=["computer-use-2025-01-24"],
    tools=[{"type": "computer_20250124", "name": "computer", "display_width_px": shot.display_width, "display_height_px": shot.display_height}],
    messages=[{"role": "user", "content": [{"type": "text", "text": "帮我查看桌面上的文件"}, {"type": "image", "source": {"type": "base64", "media_type": shot.mime_type, "data": shot.base64_data}}]}],
)
for blk in msg.content:
    if blk.type == "tool_use" and blk.name == "computer":
        a, coord = blk.input.get("action"), blk.input.get("coordinate", [0, 0])
        try:
            if a == "left_click": bp.click(coord[0], coord[1])
            elif a == "double_click": bp.double_click(coord[0], coord[1])
            elif a == "type": bp.type_text(blk.input["text"])
            elif a == "screenshot": shot = bp.screenshot(max_width=1280)
        except HumanTakeoverError:
            delta = bp.wait_until_ready(auto_ack_delta=True)
```

### 3. UI-TARS / Qwen-VL（OpenAI 兼容本地或云端 VLM 接口）

```python
import json
from openai import OpenAI
from batonpass_cua import BatonPassCuaClient, HumanTakeoverError

vlm = OpenAI(base_url="http://127.0.0.1:8000/v1", api_key="local")
bp = BatonPassCuaClient()
bp.wait_until_ready()
for step in range(10):
    try:
        shot = bp.screenshot(max_width=1280)
        out = vlm.chat.completions.create(
            model="Qwen2.5-VL-72B-Instruct",  # 或 ByteDance-Seed/UI-TARS-1.5-7B
            messages=[{"role": "user", "content": [
                {"type": "text", "text": f'输出 JSON {{"action":"click|type|done","x":0,"y":0,"text":""}}，逻辑屏幕 {shot.display_width}x{shot.display_height}'},
                {"type": "image_url", "image_url": {"url": f"data:{shot.mime_type};base64,{shot.base64_data}"}},
            ]}],
        )
        cmd = json.loads(out.choices[0].message.content)
        if cmd["action"] == "done": break
        if cmd["action"] == "click": bp.click(cmd["x"], cmd["y"])
        elif cmd["action"] == "type": bp.type_text(cmd["text"])
    except HumanTakeoverError:
        delta = bp.wait_until_ready(auto_ack_delta=True)
        print("HumanDelta:", delta.summary if delta else "")
```

## 运行单元测试

```bash
python3 -m unittest discover -s sdk/python -v
```
