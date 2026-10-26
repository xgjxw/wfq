"""Read-only platform tasks over the local OpenCLI browser bridge.

Each call maps one site task to normalised items plus a task status.
A failing site must not abort the others.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from wangfengqi import policy, sessions
from wangfengqi.normalize import (CleanItem, attach_list_price_from_row, clean_seller,
                                  clean_title, parse_price, parse_sales)
from wangfengqi.status import TaskStatus

TZ = timezone(timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[2]
DEFAULT_TIMEOUT = 180

# Platforms this tool can actually query. Anything else must report UNSUPPORTED
# instead of surfacing a confusing schema error from a non-existent adapter.
SUPPORTED_SEARCH_PLATFORMS = ("1688", "taobao", "jd", "smzdm", "manmanbuy", "gwdang")


@dataclass(frozen=True)
class RetailSourceSpec:
    name: str
    display_name: str
    covers: tuple[str, ...]
    min_interval_seconds: int
    requires_login: bool
    status: str  # "available" | "research" | "blocked"
    note: str


RETAIL_SOURCES: dict[str, RetailSourceSpec] = {
    "manmanbuy": RetailSourceSpec(
        name="manmanbuy",
        display_name="慢慢买",
        covers=("京东商城", "天猫", "淘宝", "拼多多", "苏宁"),
        min_interval_seconds=15,
        requires_login=False,
        status="available",
        note="公开查价聚合站，带历史价格信号与明确商城标签",
    ),
    "smzdm": RetailSourceSpec(
        name="smzdm",
        display_name="什么值得买",
        covers=("天猫", "京东商城", "拼多多", "唯品会", "亚马逊"),
        min_interval_seconds=15,
        requires_login=False,
        status="available",
        note="公开好价与消费社区聚合，带券后到手条件",
    ),
    "gwdang": RetailSourceSpec(
        name="gwdang",
        display_name="购物党",
        covers=("淘宝", "京东商城", "拼多多", "抖音商城"),
        min_interval_seconds=20,
        requires_login=False,
        status="available",
        note="公开比价聚合站，支持拼多多与抖音商城查价及价格曲线",
    ),
    "jd": RetailSourceSpec(
        name="jd",
        display_name="京东直连",
        covers=("京东商城",),
        min_interval_seconds=60,
        requires_login=True,
        status="blocked",
        note="按账号安全策略禁止直连自动化，改用慢慢买或什么值得买间接取价",
    ),
}


@dataclass
class TaskResult:
    site: str
    task: str
    params: dict
    status: TaskStatus
    items: list[CleanItem] = field(default_factory=list)
    count_raw: int = 0
    message: str | None = None
    error_code: str | None = None

    @property
    def ok(self) -> bool:
        return self.status in (TaskStatus.OK, TaskStatus.PARTIAL)


def now() -> datetime:
    return datetime.now(TZ)


# cmd.exe treats these as metacharacters. A URL such as
# ".../result?c=discount&keyword=保温杯" gets truncated at "&", and "%E4" is
# expanded as a variable reference. Never route arguments through cmd.exe when
# they may contain them.
_CMD_METACHARS = ("&", "|", ">", "<", "^", "%", "\n", "\r")


def _node_opencli_entry() -> Path | None:
    appdata = os.environ.get("APPDATA")
    if not appdata:
        return None
    entry = (Path(appdata) / "npm" / "node_modules" / "@jackwener" / "opencli"
             / "dist" / "src" / "main.js")
    return entry if entry.exists() else None


def _opencli_command(args: list[str]) -> list[str]:
    """Build an argv that does not pass through cmd.exe.

    The npm shim ends in .cmd, so calling it means cmd.exe, which silently
    truncates arguments containing & | > < ^ % or newlines. Prefer node plus the
    package entry point; only fall back to the shim when no argv-safe route
    exists, and refuse arguments that the fallback would corrupt.
    """
    entry = _node_opencli_entry()
    node = shutil.which("node")
    if entry is not None and node:
        return [node, str(entry), *args]

    found = shutil.which("opencli")
    if found and not found.lower().endswith((".cmd", ".bat")):
        return [found, *args]

    for arg in args:
        if any(ch in arg for ch in _CMD_METACHARS):
            raise RuntimeError(
                "无法安全执行 opencli：只有 cmd.exe 兜底路径可用，而参数中含有 cmd.exe "
                f"元字符，会被截断或改写。请安装 node 并确认 opencli 包存在：{arg[:120]}"
            )
    found = found or shutil.which("opencli.cmd")
    if not found:
        raise RuntimeError("未找到 opencli，请先安装：npm install -g @jackwener/opencli")
    return ["cmd.exe", "/c", found, *args]


def execute(args: list[str], timeout: int = DEFAULT_TIMEOUT) -> tuple[str, str, int]:
    """Run opencli and return (stdout, stderr, exit_code) without parsing.

    Some commands return a bare string rather than JSON — for example
    `browser <session> eval location.href`. Callers expecting JSON use
    run_opencli; callers wanting raw text use run_opencli_text.
    """
    try:
        completed = subprocess.run(
            _opencli_command(args),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
            shell=False,
            cwd=str(ROOT),
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
    except subprocess.TimeoutExpired:
        return "", f"timeout after {timeout}s", 124

    return ((completed.stdout or "").strip(), (completed.stderr or "").strip(),
            completed.returncode)


def run_opencli(args: list[str], timeout: int = DEFAULT_TIMEOUT) -> tuple[object | None, str | None, int]:
    """Return (parsed_json, error_message, exit_code). Never raises on site errors."""
    stdout, stderr, code = execute(args, timeout=timeout)

    if stdout.startswith("[") or stdout.startswith("{"):
        try:
            payload = json.loads(stdout)
        except json.JSONDecodeError as exc:
            return None, f"invalid json: {exc}", code
        if code != 0 or (isinstance(payload, dict) and (payload.get("ok") is False or payload.get("error"))):
            return None, (stderr or json.dumps(payload, ensure_ascii=False))[:600], code
        return payload, None, code

    combined = "\n".join(part for part in (stdout, stderr) if part)
    return None, combined[:600] or f"exit {code}", code


def run_opencli_text(args: list[str], timeout: int = DEFAULT_TIMEOUT) -> tuple[str | None, str | None]:
    """Return (stdout_text, error_message) for commands whose output is not JSON."""
    stdout, stderr, code = execute(args, timeout=timeout)
    if code != 0 or (not stdout and stderr):
        combined = "\n".join(part for part in (stdout, stderr) if part)
        return None, combined[:600] or f"exit {code}"
    if not stdout:
        return None, "empty output"
    return stdout, None


def _classify_error(message: str | None) -> TaskStatus:
    text = (message or "").lower()
    if not text:
        return TaskStatus.SCHEMA_CHANGED
    if any(mark in text for mark in ("captcha", "验证", "bound_tab", "stale page", "navigation rejected")):
        return TaskStatus.NEEDS_VERIFICATION
    if "auth_required" in text or "log in" in text or "登录" in text:
        return TaskStatus.NEEDS_LOGIN
    if "permission" in text or "403" in text:
        return TaskStatus.PERMISSION_DENIED
    if "timeout" in text or "timed out" in text:
        return TaskStatus.TIMEOUT
    if "ambiguous_option" in text or "did not match" in text or "collapsed" in text:
        return TaskStatus.NEEDS_VERIFICATION
    if "detached" in text or "navigation" in text:
        return TaskStatus.NEEDS_VERIFICATION
    return TaskStatus.SCHEMA_CHANGED


def human_error_message(site: str, status: TaskStatus, raw_message: str | None = None) -> str:
    """Format four major failure kinds into unambiguous, actionable messages (R4)."""
    raw = (raw_message or "").strip()
    if status in (TaskStatus.NEEDS_VERIFICATION, TaskStatus.NEEDS_LOGIN):
        return f"{site} 需要验证或登录失效：请在日常 Chrome 完成验证/登录后继续，未发重试请求。"
    if status == TaskStatus.NO_RESULTS:
        return f"{site} 返回空结果。不要自动重试：连续空结果可能是风控信号，请人工确认站点状态。"
    if status == TaskStatus.PERMISSION_DENIED:
        return raw or f"{site} 已按策略或限流拒绝访问，避免形成密集请求特征。"
    if status == TaskStatus.SCHEMA_CHANGED:
        return f"{site} 页面结构可能已变化，未取得有效数据。"
    if status == TaskStatus.TIMEOUT:
        return f"{site} 访问超时，已停止。"
    return raw or f"{site} 任务状态：{status.value}"


def _public_image_url(row: dict) -> str | None:
    """Keep only http(s) image URLs. Never treat cookies or data URIs as images."""
    candidates: list = []
    for key in ("image_url", "image", "pic_url"):
        candidates.append(row.get(key))
    images = row.get("main_images")
    if isinstance(images, list):
        candidates.extend(images)
    for raw in candidates:
        if not isinstance(raw, str):
            continue
        url = raw.strip().split()[0] if raw.strip() else ""
        if url.startswith("//"):
            url = "https:" + url
        if url.startswith("https://") or url.startswith("http://"):
            if url.lower().startswith("javascript:"):
                continue
            return url
    return None


def _item_from_row(platform: str, row: dict) -> CleanItem | None:
    if not isinstance(row, dict):
        return None
    id_keys = {
        "1688": ("offer_id",),
        "taobao": ("item_id", "id"),
        "jd": ("sku", "item_id"),
        "smzdm": ("url",),
    }.get(platform, ("item_id", "id"))
    item_id = None
    for key in id_keys:
        value = row.get(key)
        if value:
            item_id = str(value).strip()
            break
    if item_id is None:
        url_guess = str(row.get("url") or "")
        if "id=" in url_guess:
            item_id = url_guess.split("id=")[-1].split("&")[0]
    if not item_id:
        return None

    title_raw = row.get("title") or row.get("name")
    title, title_cleaned = clean_title(title_raw)
    seller_raw = row.get("seller_name") or row.get("shop") or row.get("mall") or row.get("seller")
    seller, seller_cleaned = clean_seller(seller_raw)
    price_raw = row.get("price_text") or row.get("price")
    sales_raw = row.get("sales_text") or row.get("sales")

    extra = {
        key: row.get(key)
        for key in ("rank", "badges", "region", "location", "updated_at", "comments",
                    "zhi_count", "buzhi_count", "favorite_count", "moq_text",
                    "image_url", "main_images", "image")
        if row.get(key) is not None
    }
    image_url = _public_image_url(row)
    if image_url:
        extra["image_url"] = image_url
    return CleanItem(
        platform=platform,
        item_id=item_id,
        title=title,
        title_raw=title_raw,
        title_cleaned=title_cleaned,
        url=row.get("item_url") or row.get("url"),
        price=attach_list_price_from_row(parse_price(price_raw), row),
        seller=seller,
        seller_raw=seller_raw,
        seller_cleaned=seller_cleaned,
        sales=parse_sales(sales_raw),
        extra=extra,
    )


def _task_access(site: str, task: str, params: dict) -> tuple[tuple[list[str], list[str]], TaskResult | None]:
    """Shared policy and binding gate for BOTH search and detail.

    Returns ((global_flags, command_flags), denial). opencli needs global options
    before the site subcommand and adapter options after it.
    """
    flags = ([], ["--window", "foreground", "--keep-tab", "true"])
    decision = policy.check(site, record=False)
    if decision.allowed and site in sessions.BOUND_SITES:
        bound = sessions.check_binding(site)
        if not bound.ready or bound.binding is None:
            return ([], []), TaskResult(site=site, task=task, params=params,
                                        status=TaskStatus.NEEDS_VERIFICATION,
                                        message=bound.message)
        flags = sessions.adapter_flags(bound.binding)
    if decision.allowed:
        # Only consume the rate-limit slot once all preflight checks passed.
        decision = policy.check(site, record=True)
    if not decision.allowed:
        message = decision.reason or "已按策略拒绝访问"
        if decision.price_via:
            message += f" 可改用公开查价源：{', '.join(decision.price_via)}。"
        return ([], []), TaskResult(site=site, task=task, params=params,
                                    status=TaskStatus.PERMISSION_DENIED, message=message)
    return flags, None


# Platforms whose search is executed by the desktop core (desktop/core.cjs).
# These have **no** Python implementation any more: the desktop core owns the
# persistent browser session, fingerprint hardening and behaviour injection.
# Adding a new platform means writing a Node extractor only.
NODE_ENGINE_PLATFORMS = ("1688", "gwdang", "manmanbuy")

# Set WFQ_ENGINE=legacy to force the old OpenCLI path (debugging / tests).
def uses_node_engine(site: str) -> bool:
    if site not in NODE_ENGINE_PLATFORMS:
        return False
    if os.environ.get("WFQ_ENGINE", "").lower() == "legacy":
        return False
    from wangfengqi import nodebridge

    return nodebridge.available()


def search(site: str, keyword: str, limit: int = 10) -> TaskResult:
    """Keyword search on one site.

    A policy-blocked platform is never contacted. An empty result is reported as
    NO_RESULTS and the caller must not auto-retry it: repeated empty responses
    are a possible risk-control signal.

    For platforms in NODE_ENGINE_PLATFORMS the actual fetch happens in the
    desktop core; this function is only a thin router so that CLI and UI share
    one implementation.
    """
    if site not in SUPPORTED_SEARCH_PLATFORMS:
        return TaskResult(
            site=site, task="search", params={"keyword": keyword, "limit": limit},
            status=TaskStatus.UNSUPPORTED,
            message=(f"{site} 尚未接入。当前可用："
                     f"{', '.join(SUPPORTED_SEARCH_PLATFORMS)}。"))

    params = {"keyword": keyword, "limit": limit}

    # ── 桌面核心路径：策略/绑定/冷却/页面守卫都在 core.cjs 内部完成 ──
    if uses_node_engine(site):
        from wangfengqi import nodebridge

        try:
            return nodebridge.search(site, keyword, limit)
        except nodebridge.BridgeError as exc:
            return TaskResult(
                site=site, task="search", params=params,
                status=TaskStatus.UNSUPPORTED,
                message=(f"{site} 由桌面核心负责，但核心不可用：{exc}。"
                         "请先启动桌面客户端（start_desktop.bat），或用 "
                         "WFQ_ENGINE=legacy 走旧链路。"),
            )

    flags, denied = _task_access(site, "search", params)
    if denied is not None:
        return denied
    global_flags, command_flags = flags

    if site == "smzdm":
        args = [*global_flags, "smzdm", "search", keyword, "--limit", str(limit),
                "-f", "json"]
    else:
        args = [*global_flags, site, "search", keyword, "--limit", str(limit),
                "-f", "json", *command_flags]

    payload, error, _code = run_opencli(args)
    params = {"keyword": keyword, "limit": limit}
    if error or payload is None:
        status = _classify_error(error)
        return TaskResult(site=site, task="search", params=params,
                          status=status, message=human_error_message(site, status, error))
    if not isinstance(payload, list):
        return TaskResult(site=site, task="search", params=params,
                          status=TaskStatus.SCHEMA_CHANGED,
                          message=human_error_message(site, TaskStatus.SCHEMA_CHANGED, f"unexpected payload {type(payload).__name__}"))
    if not payload:
        policy.record_outcome(site, "empty")
        return TaskResult(site=site, task="search", params=params,
                          status=TaskStatus.NO_RESULTS, count_raw=0,
                          message=human_error_message(site, TaskStatus.NO_RESULTS, None))

    items = [it for it in (_item_from_row(site, row) for row in payload) if it is not None]
    policy.record_outcome(site, "ok" if items else "unparsed")
    status = TaskStatus.OK if items else TaskStatus.SCHEMA_CHANGED
    if items and len(items) < len(payload):
        status = TaskStatus.PARTIAL
    return TaskResult(site=site, task="search", params=params, status=status,
                      items=items, count_raw=len(payload),
                      message=None if items else "rows present but no usable item id")


def detail(site: str, item_id: str, timeout: int = DEFAULT_TIMEOUT) -> TaskResult:
    """Fetch a detail page. Returns field/value pairs, not a shopping action."""
    if site not in ("1688", "taobao", "jd"):
        return TaskResult(site=site, task="detail", params={"item_id": item_id},
                          status=TaskStatus.UNSUPPORTED,
                          message=f"detail not wired for {site}")
    params = {"item_id": item_id}
    flags, denied = _task_access(site, "detail", params)
    if denied is not None:
        return denied
    global_flags, command_flags = flags
    args = [*global_flags, site, "detail" if site != "1688" else "item", item_id,
            "-f", "json", *command_flags]
    payload, error, _code = run_opencli(args, timeout=timeout)
    if error or payload is None:
        return TaskResult(site=site, task="detail", params=params,
                          status=_classify_error(error), message=error)
    rows = payload if isinstance(payload, list) else [payload]
    fields: dict[str, str] = {}
    for row in rows:
        if isinstance(row, dict) and "field" in row:
            fields[str(row.get("field"))] = str(row.get("value"))
    extra: dict = {}
    if not fields:
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("title"), str):
                fields["商品名称"] = row["title"]
                if row.get("price_text"):
                    fields["价格"] = str(row["price_text"])
                image_url = _public_image_url(row)
                if image_url:
                    extra["image_url"] = image_url
                if isinstance(row.get("main_images"), list):
                    extra["main_images"] = row["main_images"]
    if not fields:
        return TaskResult(site=site, task="detail", params=params,
                          status=TaskStatus.SCHEMA_CHANGED, message="no fields parsed")
    price_raw = fields.get("价格")
    price = attach_list_price_from_row(parse_price(price_raw), fields)
    extra["fields"] = fields
    return TaskResult(
        site=site, task="detail", params=params, status=TaskStatus.OK,
        items=[CleanItem(
            platform=site, item_id=item_id,
            title=fields.get("商品名称"), title_raw=fields.get("商品名称"),
            title_cleaned=False, url=fields.get("链接"), price=price,
            seller=fields.get("店铺"), seller_raw=fields.get("店铺"),
            seller_cleaned=False, sales=parse_sales(fields.get("评价标签")),
            extra=extra,
        )],
    )
