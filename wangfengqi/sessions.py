"""Explicit 1688 tab binding, using the installed OpenCLI 1.8.8 bridge protocol.

No browser is launched. No cookies are requested. Metadata checks use only the
loopback daemon and tabs/list (which does not create a tab in extension 1.0.24).
IMPORTANT: adapter and browser surfaces have separate leases. Bind the adapter
surface site:1688, not `browser site:1688 bind`, which binds a different lease.
"""
from __future__ import annotations

import json
import re
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
STATE_PATH = ROOT / "data" / "browser_bindings.json"
DAEMON_URL = "http://127.0.0.1:19825"
SUPPORTED_DAEMON_VERSION = "1.8.8"
SUPPORTED_EXTENSION_VERSION = "1.0.24"
BOUND_SITES = frozenset({"1688"})


class BindingError(RuntimeError):
    """Actionable error without raw browser URLs, titles or credential contents."""


@dataclass(frozen=True)
class Binding:
    site: str
    context_id: str
    page: str
    session: str
    surface: str
    bound_at: str


@dataclass(frozen=True)
class BindingCheck:
    ready: bool
    message: str
    binding: Binding | None = None


def _request(path: str, body: dict | None = None) -> dict:
    request = Request(
        DAEMON_URL + path,
        data=None if body is None else json.dumps(body).encode("utf-8"),
        headers={"X-OpenCLI": "1", "Content-Type": "application/json"},
        method="GET" if body is None else "POST",
    )
    # Local-only; never send tab metadata through a configured HTTP proxy.
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=15) as response:
            raw = response.read(1024 * 1024 + 1)
    except HTTPError as exc:
        raise BindingError(f"浏览器桥拒绝请求（HTTP {exc.code}），已停止；不会自动重试。") from None
    except (URLError, TimeoutError, OSError):
        raise BindingError("浏览器桥不可用或超时。请先运行 doctor 并确认扩展已连接；不会启动新浏览器。") from None
    if len(raw) > 1024 * 1024:
        raise BindingError("浏览器桥响应过大，已停止。")
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeError):
        raise BindingError("浏览器桥返回了无法识别的响应，已停止。") from None
    if not isinstance(result, dict) or result.get("ok") is not True:
        code = result.get("errorCode", "unknown") if isinstance(result, dict) else "unknown"
        code = code if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9_]{1,80}", code) else "unknown"
        raise BindingError(f"浏览器桥操作失败（{code}），已停止；不会自动重试。")
    return result


def _status(context_id: str | None = None) -> dict:
    suffix = "?" + urlencode({"contextId": context_id}) if context_id else ""
    result = _request("/status" + suffix)
    if result.get("daemonVersion") != SUPPORTED_DAEMON_VERSION:
        raise BindingError("OpenCLI 版本与已核对的 1.8.8 不一致，先核对会话协议再使用；不会降级为临时窗口。")
    return result


def connected_profiles() -> list[dict]:
    result = _status()
    return [p for p in result.get("profiles", [])
            if isinstance(p, dict) and p.get("extensionConnected") is True
            and isinstance(p.get("contextId"), str)]


def _profile(context_id: str | None = None) -> str:
    result = _status(context_id)
    profiles = [p for p in result.get("profiles", []) if isinstance(p, dict)
                and p.get("extensionConnected") is True and isinstance(p.get("contextId"), str)]
    if context_id:
        profiles = [p for p in profiles if p["contextId"] == context_id]
    if len(profiles) != 1:
        raise BindingError("未找到唯一已连接的 Chrome 用户目录。多目录时用 session profiles 查看，再用 --context-id 明确指定。")
    profile = profiles[0]
    if profile.get("extensionVersion") != SUPPORTED_EXTENSION_VERSION:
        raise BindingError("扩展版本不是已核对的 1.0.24，暂不绑定；请先核对兼容性。")
    return profile["contextId"]


def _command(action: str, context_id: str, site: str, **params) -> dict:
    return _request("/command", {
        "id": "wfq_" + uuid.uuid4().hex,
        "action": action, "contextId": context_id,
        "session": f"site:{site}", "surface": "adapter",
        "timeout": 10, **params,
    })


def _read_state() -> dict:
    if not STATE_PATH.exists():
        return {}
    try:
        state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise BindingError("本地绑定记录不可读。请检查记录后重新绑定，不会切换临时窗口。") from None
    if not isinstance(state, dict):
        raise BindingError("本地绑定记录格式异常，请重新绑定。")
    return state


def _write_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temp = STATE_PATH.with_name(STATE_PATH.name + ".tmp")
    try:
        temp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(STATE_PATH)
    except OSError:
        raise BindingError("无法保存本地绑定记录，尚不能开始查询。") from None


def _supported(site: str) -> None:
    if site not in BOUND_SITES:
        raise BindingError("当前只为 1688 开放显式标签绑定。京东禁用策略不变。")


def _site_url(url: object) -> bool:
    if not isinstance(url, str):
        return False
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        return (parsed.scheme in ("http", "https") and not parsed.username and not parsed.password
                and (host == "1688.com" or host.endswith(".1688.com")))
    except ValueError:
        return False


def _login_url(url: str) -> bool:
    parsed = urlsplit(url)
    return any(mark in ((parsed.hostname or "") + parsed.path).lower()
               for mark in ("passport", "login", "account.1688.com", "_____tmd_____", "punish"))


def _save_binding(binding: Binding) -> None:
    state = _read_state()
    state[binding.site] = asdict(binding)
    _write_state(state)


def _apply_bind(site: str, context_id: str) -> Binding:
    """Attach the adapter lease to the focused tab. Does not navigate or search."""
    result = _command("bind", context_id, site)
    data = result.get("data")
    url = data.get("url") if isinstance(data, dict) else None
    page = result.get("page")
    if not _site_url(url) or not isinstance(page, str) or not page:
        raise BindingError("当前焦点标签不是 1688。请点一下已登录的 1688 标签；未开临时窗口，也没有搜索。")
    if _login_url(url):
        raise BindingError("当前是登录或验证页面，请自行完成后再查；未开临时窗口。")
    return Binding(site, context_id, page, f"site:{site}", "adapter",
                   datetime.now(timezone.utc).isoformat())


def bind_active(site: str = "1688", context_id: str | None = None) -> BindingCheck:
    """First-time permit: pin this Chrome user directory for 1688 queries."""
    _supported(site)
    context_id = _profile(context_id)
    binding = _apply_bind(site, context_id)
    _save_binding(binding)
    return BindingCheck(
        True,
        "1688 已绑定到当前 Chrome 用户目录（查询会在 1688 标签里导航，不新开临时窗口）。",
        binding,
    )


def load_binding(site: str = "1688") -> Binding | None:
    _supported(site)
    raw = _read_state().get(site)
    if raw is None:
        return None
    try:
        binding = Binding(**raw)
    except (TypeError, ValueError):
        raise BindingError("绑定记录格式异常，请重新 bind。") from None
    if (binding.site != site or binding.surface != "adapter" or binding.session != f"site:{site}"
            or not all(isinstance(x, str) and x for x in (binding.context_id, binding.page, binding.bound_at))):
        raise BindingError("绑定记录不匹配，已停止。请重新 bind。")
    return binding


def _usable_tabs(tabs: object) -> list[dict]:
    rows = []
    if not isinstance(tabs, list):
        return rows
    for tab in tabs:
        if not isinstance(tab, dict):
            continue
        page = tab.get("page")
        url = tab.get("url")
        if isinstance(page, str) and page and _site_url(url) and not _login_url(url):
            rows.append(tab)
    return rows


def check_binding(site: str = "1688") -> BindingCheck:
    """A prior bind authorizes the Chrome user directory, not one ephemeral tab id.

    If the debugger target id drifted or the old tab closed, re-attach to the
    focused 1688 tab in that same directory. Never opens an ephemeral window.
    """
    try:
        binding = load_binding(site)
        if binding is None:
            return BindingCheck(
                False,
                "1688 尚未授权这个 Chrome 用户目录。请在日常 Chrome 打开已登录的 1688，"
                "选中该标签后 bind --confirm-active-tab（只需第一次）。不会启动临时窗口。",
            )
        _profile(binding.context_id)
        result = _command("tabs", binding.context_id, site, op="list")
        usable = _usable_tabs(result.get("data"))
        if usable:
            chosen = next((tab for tab in usable if tab.get("page") == binding.page), usable[0])
            if chosen.get("page") != binding.page:
                binding = Binding(
                    binding.site, binding.context_id, chosen["page"],
                    binding.session, binding.surface,
                    datetime.now(timezone.utc).isoformat(),
                )
                _save_binding(binding)
            return BindingCheck(
                True,
                "1688 已挂到现有标签（同一 Chrome 用户目录；未开临时窗口）。",
                binding,
            )
        try:
            binding = _apply_bind(site, binding.context_id)
        except BindingError:
            return BindingCheck(
                False,
                "已记住你的 Chrome 用户目录，但当前焦点不是可用的 1688 页面。"
                "请点一下已登录的 1688 标签后再查，不必重新授权。未开临时窗口。",
            )
        _save_binding(binding)
        return BindingCheck(
            True,
            "1688 标签已自动重新挂上（同一 Chrome 用户目录，未开临时窗口）。",
            binding,
        )
    except BindingError as exc:
        return BindingCheck(False, str(exc))


def adapter_flags(binding: Binding) -> tuple[list[str], list[str]]:
    """Return (global_flags, command_flags) in the order opencli requires.

    `--profile` is registered on the root program, so it MUST precede the site
    subcommand; `--site-session`, `--window` and `--keep-tab` are options of the
    adapter subcommand, so they must follow it. Passing `--profile` after the
    subcommand fails with "unknown option '--profile'".
    """
    return (["--profile", binding.context_id],
            ["--site-session", "persistent", "--window", "foreground",
             "--keep-tab", "true"])


def forget_binding(site: str = "1688") -> None:
    """Revoke the local query permit only. Never closes or navigates a user tab."""
    _supported(site)
    state = _read_state()
    state.pop(site, None)
    _write_state(state)
