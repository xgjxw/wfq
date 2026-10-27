"""Node 核心桥接：让 Python CLI 复用桌面客户端的唯一抓取实现。

设计原则（重要）
----------------
平台抓取只有一份实现，在 ``desktop/core.cjs``。
本模块只做**协议转换**，不重复任何抓取逻辑：

    桌面界面 (IPC) ─┐
    Node CLI       ─┼─→ desktop/core.cjs  →  内置浏览器会话
    Python CLI     ─┘   （本模块经 RPC 或子进程接入）

接入顺序：
1. 客户端在运行 → 走 ``data/local_api.json`` 里的本机 RPC（同一份会话，最快的路径）；
2. 客户端没开   → 起一个 ``electron cli.cjs … --json`` 子进程（自己建会话，不影响界面）。

任一方式都返回纯 JSON，本模块把它转成 ``providers.TaskResult``。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "desktop"
PORT_FILE = ROOT / "data" / "local_api.json"

# Python 侧愿意接管的平台（其余仍按原 provider 逻辑处理）
NODE_PLATFORMS = ("1688", "gwdang", "manmanbuy")


class BridgeError(RuntimeError):
    """桥接不可用或调用失败。调用方应降级而不是崩掉。"""


def _electron_binary() -> str | None:
    """定位 electron 可执行文件。"""
    for candidate in (
        DESKTOP / "node_modules" / "electron" / "dist" / "electron.exe",
        DESKTOP / "node_modules" / "electron" / "dist" / "electron",
    ):
        if candidate.exists():
            return str(candidate)
    return shutil.which("electron")


def _read_endpoint() -> dict | None:
    try:
        data = json.loads(PORT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not data.get("port") or not data.get("token"):
        return None
    return data


def _rpc(action: str, params: dict | None = None, timeout: float = 180.0) -> object:
    """调用已运行客户端的本机 RPC。"""
    endpoint = _read_endpoint()
    if endpoint is None:
        raise BridgeError("桌面客户端未运行（找不到 local_api.json）")

    body = json.dumps({"action": action, "params": params or {}}).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{endpoint['port']}/rpc",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-WFQ-Token": str(endpoint["token"]),
        },
        method="POST",
    )

    # 本机回环，绝不走系统代理（否则会连到代理而不是客户端）
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise BridgeError(f"本机 RPC 不可用：{exc}") from None
    except ValueError as exc:
        raise BridgeError(f"本机 RPC 返回了非 JSON：{exc}") from None

    if not isinstance(payload, dict) or payload.get("ok") is not True:
        message = payload.get("error") if isinstance(payload, dict) else "未知错误"
        raise BridgeError(str(message))
    return payload.get("result")


def _run_cli(args: list[str], timeout: float = 240.0) -> object:
    """客户端没开时，起一个 electron 子进程直接跑核心。"""
    binary = _electron_binary()
    if not binary:
        raise BridgeError("找不到 electron，无法启动内置浏览器核心")

    command = [binary, str(DESKTOP / "cli.cjs"), *args, "--json"]
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}

    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=str(DESKTOP),
            shell=False,
            env=env,
        )
    except subprocess.TimeoutExpired:
        raise BridgeError(f"核心子进程超时（{timeout:.0f}s）") from None

    stdout = (completed.stdout or "").strip()
    # electron 会往 stdout 混入 Chromium 日志，只截取最后一个 JSON 对象
    start = stdout.find("{")
    if start == -1:
        stderr = (completed.stderr or "").strip()
        raise BridgeError(f"核心没有返回 JSON：{(stderr or stdout)[:400]}")
    try:
        return json.loads(stdout[start:])
    except ValueError as exc:
        raise BridgeError(f"核心返回的 JSON 无法解析：{exc}") from None


def run_passthrough(args: list[str], timeout: float = 300.0) -> int:
    """把命令原样交给 desktop/cli.cjs 执行，stdout/stderr 直接透传。

    用于 compare 这类渲染逻辑复杂的命令：展示只保留 Node 侧一份实现，
    Python 不再重写一遍排版。子进程内部自己会优先走 RPC 复用已登录会话。
    """
    binary = _electron_binary()
    if not binary:
        raise BridgeError("找不到 electron，无法启动内置浏览器核心")

    command = [binary, str(DESKTOP / "cli.cjs"), *args]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=str(DESKTOP),
            shell=False,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
    except subprocess.TimeoutExpired:
        raise BridgeError(f"核心子进程超时（{timeout:.0f}s）") from None

    # Electron 是 GUI 子系统程序，不会把 stdout 连到父进程控制台，
    # 必须捕获后自己转发，否则用户看到的是空输出。
    if completed.stdout:
        sys.stdout.write(completed.stdout)
        sys.stdout.flush()
    if completed.stderr:
        sys.stderr.write(completed.stderr)
        sys.stderr.flush()
    return completed.returncode


def call(action: str, params: dict | None = None, *, prefer_subprocess: bool = False) -> object:
    """调用核心：默认先试 RPC，失败再起子进程。"""
    if prefer_subprocess:
        return _run_cli(_action_to_args(action, params))
    try:
        return _rpc(action, params)
    except BridgeError:
        return _run_cli(_action_to_args(action, params))


def _action_to_args(action: str, params: dict | None) -> list[str]:
    params = params or {}
    if action == "login-state":
        return ["login-state"]
    if action == "platform-list":
        return ["platforms"]
    if action == "env-audit":
        args = ["audit"]
        if params.get("platform"):
            args += ["--platform", str(params["platform"])]
        return args
    if action == "fetch":
        args = ["fetch", "--keyword", str(params.get("keyword") or "")]
        platforms = params.get("platforms") or []
        if platforms:
            args += ["--platforms", ",".join(str(p) for p in platforms)]
        if params.get("limit"):
            args += ["--limit", str(params["limit"])]
        if params.get("serial"):
            args.append("--serial")
        return args
    raise BridgeError(f"不支持的动作：{action}")


# ───────────────────── 转换为 Python 侧数据契约 ─────────────────────


def _item_from_node(platform: str, row: dict):
    """把 Node 侧的 item 转成 providers.CleanItem。"""
    from wangfengqi.normalize import (CleanItem, attach_list_price_from_row,
                                      clean_title, parse_price, parse_sales)

    item_id = str(row.get("id") or "").strip()
    if not item_id:
        return None

    title, title_cleaned = clean_title(row.get("title"))
    mall = (row.get("mall") or "").strip() or None
    extra = {
        "mall": mall,
        "price_signal": (row.get("price_signal") or "").strip() or None,
        "source": "desktop-core",
    }
    image_url = row.get("image_url")
    if isinstance(image_url, str) and image_url.startswith(("http://", "https://")):
        extra["image_url"] = image_url

    return CleanItem(
        platform=platform,
        item_id=item_id,
        title=title,
        title_raw=row.get("title"),
        title_cleaned=title_cleaned,
        url=row.get("url"),
        price=attach_list_price_from_row(parse_price(row.get("price_text")), row),
        seller=mall,
        seller_raw=mall,
        seller_cleaned=False,
        sales=parse_sales(row.get("price_signal")),
        extra=extra,
    )


def task_result(platform: str, payload: dict):
    """把 Node 的单个平台结果转成 providers.TaskResult。"""
    from wangfengqi.providers import TaskResult
    from wangfengqi.status import TaskStatus

    ok = bool(payload.get("ok"))
    guard = str(payload.get("guard") or "")
    raw_items = payload.get("items") or []
    items = [it for it in (_item_from_node(platform, row) for row in raw_items if isinstance(row, dict)) if it]

    if ok and items:
        status = TaskStatus.OK
    elif ok and not items:
        status = TaskStatus.NO_RESULTS
    elif guard in ("verification", "verification-in-script", "needs-login"):
        status = TaskStatus.NEEDS_VERIFICATION
    elif guard == "throttled" or guard == "cooldown":
        status = TaskStatus.PERMISSION_DENIED
    elif guard == "timeout":
        status = TaskStatus.TIMEOUT
    elif guard in ("keyword-mismatch", "redirected-home", "empty", "blank-page"):
        status = TaskStatus.SCHEMA_CHANGED
    else:
        status = TaskStatus.SCHEMA_CHANGED

    message = payload.get("message")
    return TaskResult(
        site=platform,
        task="search",
        params={"keyword": payload.get("keyword"), "limit": len(raw_items)},
        status=status,
        items=items,
        count_raw=len(raw_items),
        message=message,
    )


def search(platform: str, keyword: str, limit: int = 10):
    """按平台拉取，返回 providers.TaskResult。失败抛 BridgeError 由调用方降级。"""
    result = call("fetch", {"platforms": [platform], "keyword": keyword, "limit": limit})
    if not isinstance(result, dict):
        raise BridgeError("核心返回结构异常")

    for row in result.get("results") or []:
        if isinstance(row, dict) and row.get("platform") == platform:
            return task_result(platform, row)
    raise BridgeError(f"核心没有返回 {platform} 的结果")


def fetch_many(platforms: list[str], keyword: str, limit: int = 10) -> dict:
    """多平台并发拉取，返回 {platform: TaskResult}。"""
    result = call("fetch", {"platforms": platforms, "keyword": keyword, "limit": limit})
    if not isinstance(result, dict):
        raise BridgeError("核心返回结构异常")

    out = {}
    for row in result.get("results") or []:
        if isinstance(row, dict) and row.get("platform"):
            out[str(row["platform"])] = task_result(str(row["platform"]), row)
    return out


def login_state() -> list[dict]:
    result = call("login-state")
    return result if isinstance(result, list) else []


def platform_list() -> list[dict]:
    result = call("platform-list")
    return result if isinstance(result, list) else []


def available() -> bool:
    """核心是否可用（客户端在跑，或者能找到 electron）。"""
    if _read_endpoint() is not None:
        return True
    return _electron_binary() is not None
