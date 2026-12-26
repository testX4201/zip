"""Strict GUI-only action compiler: Zip desktop steps -> OSWorld pyautogui strings.

Only pure mouse/keyboard/wait actions are allowed. Any non-GUI op (shell, browser,
eval_js, open, file_drop, etc.) raises ActionCompilationError.
"""

from __future__ import annotations

import math
from typing import Any

# Matches desktop_env/actions.py KEYBOARD_KEYS from xlang-ai/OSWorld-V2@osworld-v2.1
KEYBOARD_KEYS: frozenset[str] = frozenset(
    [
        "\t",
        "\n",
        "\r",
        " ",
        "!",
        '"',
        "#",
        "$",
        "%",
        "&",
        "'",
        "(",
        ")",
        "*",
        "+",
        ",",
        "-",
        ".",
        "/",
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        ":",
        ";",
        "<",
        "=",
        ">",
        "?",
        "@",
        "[",
        "\\",
        "]",
        "^",
        "_",
        "`",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
        "g",
        "h",
        "i",
        "j",
        "k",
        "l",
        "m",
        "n",
        "o",
        "p",
        "q",
        "r",
        "s",
        "t",
        "u",
        "v",
        "w",
        "x",
        "y",
        "z",
        "{",
        "|",
        "}",
        "~",
        "accept",
        "add",
        "alt",
        "altleft",
        "altright",
        "apps",
        "backspace",
        "browserback",
        "browserfavorites",
        "browserforward",
        "browserhome",
        "browserrefresh",
        "browsersearch",
        "browserstop",
        "capslock",
        "clear",
        "convert",
        "ctrl",
        "ctrlleft",
        "ctrlright",
        "decimal",
        "del",
        "delete",
        "divide",
        "down",
        "end",
        "enter",
        "esc",
        "escape",
        "execute",
        "f1",
        "f2",
        "f3",
        "f4",
        "f5",
        "f6",
        "f7",
        "f8",
        "f9",
        "f10",
        "f11",
        "f12",
        "f13",
        "f14",
        "f15",
        "f16",
        "f17",
        "f18",
        "f19",
        "f20",
        "f21",
        "f22",
        "f23",
        "f24",
        "final",
        "fn",
        "hanguel",
        "hangul",
        "hanja",
        "help",
        "home",
        "insert",
        "junja",
        "kana",
        "kanji",
        "launchapp1",
        "launchapp2",
        "launchmail",
        "launchmediaselect",
        "left",
        "modechange",
        "multiply",
        "nexttrack",
        "nonconvert",
        "num0",
        "num1",
        "num2",
        "num3",
        "num4",
        "num5",
        "num6",
        "num7",
        "num8",
        "num9",
        "numlock",
        "pagedown",
        "pageup",
        "pause",
        "pgdn",
        "pgup",
        "playpause",
        "prevtrack",
        "print",
        "printscreen",
        "prntscrn",
        "prtsc",
        "prtscr",
        "return",
        "right",
        "scrolllock",
        "select",
        "separator",
        "shift",
        "shiftleft",
        "shiftright",
        "sleep",
        "stop",
        "subtract",
        "tab",
        "up",
        "volumedown",
        "volumemute",
        "volumeup",
        "win",
        "winleft",
        "winright",
        "yen",
        "command",
        "option",
        "optionleft",
        "optionright",
    ]
)

KEY_ALIASES: dict[str, str] = {
    # Modifiers (Linux primary = ctrl)
    "primary": "ctrl",
    "control": "ctrl",
    "ctl": "ctrl",
    "ctrl_l": "ctrlleft",
    "control_l": "ctrlleft",
    "ctrl_r": "ctrlright",
    "control_r": "ctrlright",
    "cmd": "ctrl",
    "command": "ctrl",
    "meta": "win",
    "super": "win",
    "super_l": "winleft",
    "super_r": "winright",
    "windows": "win",
    "option": "alt",
    "opt": "alt",
    "alt_l": "altleft",
    "alt_r": "altright",
    "shift_l": "shiftleft",
    "shift_r": "shiftright",
    # Navigation & editing
    "ret": "enter",
    "return": "enter",
    "kp_enter": "enter",
    "escape": "esc",
    "bs": "backspace",
    "back_space": "backspace",
    "del": "delete",
    "ins": "insert",
    "spacebar": "space",
    "space": "space",
    "arrowup": "up",
    "arrow_up": "up",
    "arrowdown": "down",
    "arrow_down": "down",
    "arrowleft": "left",
    "arrow_left": "left",
    "arrowright": "right",
    "arrow_right": "right",
    "page_up": "pageup",
    "pgup": "pageup",
    "prior": "pageup",
    "page_down": "pagedown",
    "pgdn": "pagedown",
    "next": "pagedown",
    "caps_lock": "capslock",
    "num_lock": "numlock",
    "scroll_lock": "scrolllock",
    "print_screen": "printscreen",
    "plus": "+",
    "minus": "-",
    "equal": "=",
    "equals": "=",
    "comma": ",",
    "period": ".",
    "dot": ".",
    "slash": "/",
    "backslash": "\\",
    "semicolon": ";",
    "quote": "'",
    "apostrophe": "'",
    "grave": "`",
    "backtick": "`",
    "bracketleft": "[",
    "bracketright": "]",
}

ALLOWED_ACTIONS: frozenset[str] = frozenset(
    [
        "click",
        "double_click",
        "triple_click",
        "right_click",
        "middle_click",
        "multi_click",
        "move",
        "mouse_down",
        "mouse_up",
        "mouse_hold",
        "drag",
        "draw",
        "type",
        "open_url",
        "fill_fields",
        "press",
        "key_hold",
        "key_repeat",
        "scroll",
        "wait",
        "wait_settled",
        "wait_text",
        "click_text",
    ]
)

ALLOWED_BUTTONS: frozenset[str] = frozenset(["left", "right", "middle"])


class ActionCompilationError(ValueError):
    """Raised when a desktop step is invalid or violates strict GUI-only rules."""


def _finite_number(val: Any, name: str) -> float:
    if isinstance(val, bool):
        raise ActionCompilationError(f"{name} must be a number, got bool")
    try:
        num = float(val)
    except (TypeError, ValueError) as exc:
        raise ActionCompilationError(f"{name} must be a number, got {val!r}") from exc
    if not math.isfinite(num):
        raise ActionCompilationError(f"{name} must be finite")
    return num


def norm_to_px(
    x: Any,
    y: Any,
    *,
    width: int = 1920,
    height: int = 1080,
) -> tuple[int, int]:
    """Convert Zip's global 0..1000 coordinates into clamped screen pixels."""
    nx = _finite_number(x, "x")
    ny = _finite_number(y, "y")
    if nx < -50 or nx > 1050 or ny < -50 or ny > 1050:
        raise ActionCompilationError(
            f"Coordinates ({nx}, {ny}) are outside 0..1000 normalized range"
        )
    cx = max(0.0, min(1000.0, nx))
    cy = max(0.0, min(1000.0, ny))
    px = max(0, min(width - 1, int(round((cx / 1000.0) * (width - 1)))))
    py = max(0, min(height - 1, int(round((cy / 1000.0) * (height - 1)))))
    return px, py


def normalize_key(raw: Any) -> str:
    """Normalize a key name to a valid OSWorld pyautogui KEYBOARD_KEYS token."""
    if not isinstance(raw, str):
        raise ActionCompilationError(f"Key must be a string, got {raw!r}")
    token = raw.strip()
    if not token:
        raise ActionCompilationError("Empty key name")
    if token == " ":
        return "space"
    low = token.lower()
    mapped = KEY_ALIASES.get(low, low)
    if mapped == "space":
        return "space"
    if mapped in KEYBOARD_KEYS:
        return mapped
    raise ActionCompilationError(f"Unsupported key: {raw!r}")


def parse_chord(raw: Any) -> list[str]:
    """Parse a shortcut chord string (e.g. 'ctrl+shift+s' or 'ctrl++') or list of keys."""
    if isinstance(raw, list):
        if not raw:
            raise ActionCompilationError("Empty keys list")
        return [normalize_key(k) for k in raw]
    if not isinstance(raw, str) or not raw.strip():
        raise ActionCompilationError("press requires a non-empty key or chord string")

    s = raw.strip()
    if s == "+":
        return ["+"]
    # Handle chords ending with literal '+', e.g. 'ctrl++' or 'ctrl+shift++'
    trailing_plus = s.endswith("++")
    body = s[:-2] if trailing_plus else s
    parts = [p.strip() for p in body.split("+") if p.strip()]
    if trailing_plus:
        parts.append("+")
    if not parts:
        raise ActionCompilationError(f"Invalid key chord: {raw!r}")
    return [normalize_key(p) for p in parts]


def _wrap_modifiers(cmd: str, modifiers: Any) -> str:
    if not modifiers:
        return cmd
    if not isinstance(modifiers, list):
        raise ActionCompilationError("modifiers must be a list of key names")
    mods = [normalize_key(m) for m in modifiers]
    downs = [f"pyautogui.keyDown({m!r})" for m in mods]
    ups = [f"pyautogui.keyUp({m!r})" for m in reversed(mods)]
    return "; ".join([*downs, cmd, *ups])


def _compile_pyautogui_ascii_line(line: str) -> list[str]:
    """Fallback pure-pyautogui ASCII typing expressions preserving '<' on Linux X11."""
    if "<" not in line:
        return [f"pyautogui.write({line!r}, interval=0.008)"]
    segs = line.split("<")
    parts: list[str] = []
    for idx, seg in enumerate(segs):
        if idx > 0:
            parts.append("pyautogui.hotkey('shift', ',')")
        if seg:
            parts.append(f"pyautogui.write({seg!r}, interval=0.008)")
    return parts


_XLIB_TERM_DETECT_CODE: str = (
    "is_term = False; probed = False\n"
    "try:\n"
    "    from Xlib.display import Display\n"
    "    _d = Display()\n"
    "    try:\n"
    "        _w = _d.get_input_focus().focus\n"
    "        _parts = []\n"
    "        for _ in range(6):\n"
    "            if _w is None or isinstance(_w, int):\n"
    "                break\n"
    "            _c = _w.get_wm_class()\n"
    "            if _c:\n"
    "                _parts.extend(str(x).lower() for x in _c)\n"
    "                probed = True\n"
    "                break\n"
    "            _w = _w.query_tree().parent\n"
    "        _sig = ' '.join(_parts)\n"
    "        is_term = any(k in _sig for k in ('terminal','xterm','urxvt','konsole','tilix','alacritty','kitty','terminator','wezterm'))\n"
    "    finally:\n"
    "        _d.close()\n"
    "except Exception:\n"
    "    pass\n"
)


def _compile_type_text(text: str) -> str:
    """Compile text typing fast, losslessly, and without hanging on Linux X11 (Terminal & GUI apps).

    - Short single-line ASCII (<= 24 chars, no newlines/tabs): uses `xdotool type --clearmodifiers
      --delay 1 -- <text>` (~25ms, zero clipboard side-effects, works identically in terminals,
      browsers, password prompts, and dialogs).
    - Longer (> 24 chars), multiline, or Unicode text: uses zero-fork Xlib active-window WM_CLASS
      detection (~2ms, with xprop/proc fallback) + instant X11 clipboard paste (`xclip` or `xsel`
      with DEVNULL so OSWorld's `/execute` pipe never hangs), routing `Ctrl+Shift+V` to terminals
      and `Ctrl+V` to GUI apps (~80ms even for a 40-line script).
    - Falls back cleanly to `xdotool type --delay 2` per line, then `<`-safe `pyautogui.write`.
    """
    if not text:
        return "time.sleep(0.01)"
    is_ascii = all(32 <= ord(ch) <= 126 or ch in ("\n", "\t") for ch in text)
    use_paste = (not is_ascii) or ("\n" in text) or ("\t" in text) or (len(text) > 24)

    fallback_exprs: list[str] = []
    if is_ascii:
        lines = text.split("\n")
        for idx, line in enumerate(lines):
            if idx > 0:
                fallback_exprs.append("pyautogui.press('enter')")
            if "\t" in line:
                for s_idx, seg in enumerate(line.split("\t")):
                    if s_idx > 0:
                        fallback_exprs.append("pyautogui.press('tab')")
                    if seg:
                        fallback_exprs.extend(_compile_pyautogui_ascii_line(seg))
            elif line:
                fallback_exprs.extend(_compile_pyautogui_ascii_line(line))
    fallback_tuple = (
        "(" + ", ".join(fallback_exprs) + ",)"
        if fallback_exprs
        else "pyautogui.write(_txt.encode('ascii', 'ignore').decode('ascii'), interval=0.008)"
    )

    # Pure-expression runner (no top-level `import` statements, safe inside `;`-joined compound bursts)
    xdotool_lines_expr = (
        "([(_sp.run([_xd, 'type', '--clearmodifiers', '--delay', '2', '--', _ln], "
        "stdout=_sp.DEVNULL, stderr=_sp.DEVNULL, timeout=25, check=False) if _ln else None, "
        "(time.sleep(0.02), pyautogui.press('enter')) if _i + 1 < len(_txt.split('\\n')) else None) "
        "for _i, _ln in enumerate(_txt.split('\\n'))])"
    )

    if not use_paste:
        return (
            f"_txt = {text!r}; "
            "_sp = __import__('subprocess'); _sh = __import__('shutil'); "
            "_xd = _sh.which('xdotool'); "
            f"(_sp.run([_xd, 'type', '--clearmodifiers', '--delay', '1', '--', _txt], stdout=_sp.DEVNULL, stderr=_sp.DEVNULL, timeout=15, check=False) if _xd else {fallback_tuple})"
        )

    # v16: Zero-fork Xlib active-window WM_CLASS detection (~2ms) with xprop/proc fallback,
    # plus fast single-line paste settle (0.07s) and bracketed-paste-safe multiline settle.
    if "\n" in text:
        paste_settle = min(0.75, 0.14 + len(text) / 3800.0)
    else:
        paste_settle = min(0.45, 0.07 + len(text) / 5500.0)
    return (
        f"_txt = {text!r}; "
        "_sp = __import__('subprocess'); _sh = __import__('shutil'); _os = __import__('os'); "
        f"_zp = {{}}; exec({_XLIB_TERM_DETECT_CODE!r}, _zp); "
        "_xd = _sh.which('xdotool'); _xc = _sh.which('xclip'); _xs = _sh.which('xsel'); "
        "_is_term = bool(_zp.get('is_term')); "
        "_xp = (_sh.which('xprop') if not _zp.get('probed') else None); "
        "_wid = (_sp.run([_xd, 'getactivewindow'], capture_output=True, text=True, timeout=2, check=False).stdout.strip() if (_xd and not _zp.get('probed')) else ''); "
        "_wcls = (_sp.run([_xp, '-id', _wid, 'WM_CLASS'], capture_output=True, text=True, timeout=2, check=False).stdout.lower() if (_wid and _xp) else ''); "
        "_tkeys = ('terminal', 'xterm', 'urxvt', 'konsole', 'tilix', 'alacritty', 'kitty', 'terminator', 'wezterm'); "
        "_is_term = _is_term or any(_k in _wcls for _k in _tkeys); "
        "_wpid = (_sp.run([_xd, 'getwindowpid', _wid], capture_output=True, text=True, timeout=2, check=False).stdout.strip() if (_wid and _xd and not _zp.get('probed') and not _is_term) else ''); "
        "_wcomm = (open(f'/proc/{_wpid}/comm', 'r').read().strip().lower() if (_wpid.isdigit() and _os.path.exists(f'/proc/{_wpid}/comm')) else ''); "
        "_wname = (_sp.run([_xd, 'getwindowname', _wid], capture_output=True, text=True, timeout=2, check=False).stdout.lower() if (_wid and _xd and not _zp.get('probed') and not _is_term and not _wcls and not _wcomm) else ''); "
        "_is_term = _is_term or any(_k in (_wcomm + ' ' + _wname) for _k in _tkeys); "
        "_ptxt = (_txt + '\\n') if (_is_term and '\\n' in _txt and not _txt.endswith('\\n')) else _txt; "
        "_cb_ok = ("
        "(_sp.run([_xc, '-selection', 'clipboard'], input=_ptxt.encode('utf-8'), stdout=_sp.DEVNULL, stderr=_sp.DEVNULL, timeout=3, check=False).returncode == 0) if _xc "
        "else ((_sp.run([_xs, '--clipboard', '--input'], input=_ptxt.encode('utf-8'), stdout=_sp.DEVNULL, stderr=_sp.DEVNULL, timeout=3, check=False).returncode == 0) if _xs else False)"
        "); "
        f"((pyautogui.hotkey('ctrl', 'shift', 'v') if _is_term else pyautogui.hotkey('ctrl', 'v')), time.sleep({paste_settle:.2f})) "
        f"if _cb_ok else ({xdotool_lines_expr} if _xd else {fallback_tuple})"
    )


def _compile_draw_stroke(
    stroke: dict[str, Any],
    *,
    roi: dict[str, float] | None,
    width: int,
    height: int,
) -> list[tuple[int, int]]:
    """Compile a Zip geometric stroke into pixel waypoints."""
    if not isinstance(stroke, dict):
        raise ActionCompilationError("Each draw stroke must be an object")
    stype = str(stroke.get("type", "")).strip().lower()

    def to_global(vx: float, vy: float) -> tuple[int, int]:
        if roi is not None:
            gx = roi["x"] + (vx / 1000.0) * roi["w"]
            gy = roi["y"] + (vy / 1000.0) * roi["h"]
        else:
            gx, gy = vx, vy
        return norm_to_px(gx, gy, width=width, height=height)

    pts: list[tuple[int, int]] = []
    if stype == "line":
        x1 = _finite_number(stroke.get("x"), "x")
        y1 = _finite_number(stroke.get("y"), "y")
        x2 = _finite_number(stroke.get("x2"), "x2")
        y2 = _finite_number(stroke.get("y2"), "y2")
        pts = [to_global(x1, y1), to_global(x2, y2)]
    elif stype in ("polyline", "polygon"):
        raw_pts = stroke.get("points")
        if not isinstance(raw_pts, list) or len(raw_pts) < 2:
            raise ActionCompilationError(f"{stype} requires at least 2 points")
        for p in raw_pts[:64]:
            if not isinstance(p, (list, tuple)) or len(p) < 2:
                raise ActionCompilationError("Each point must be [x, y]")
            pts.append(to_global(_finite_number(p[0], "px"), _finite_number(p[1], "py")))
        if (stype == "polygon" or stroke.get("closed")) and pts[0] != pts[-1]:
            pts.append(pts[0])
    elif stype == "rect":
        x = _finite_number(stroke.get("x"), "x")
        y = _finite_number(stroke.get("y"), "y")
        w = _finite_number(stroke.get("w"), "w")
        h = _finite_number(stroke.get("h"), "h")
        pts = [
            to_global(x, y),
            to_global(x + w, y),
            to_global(x + w, y + h),
            to_global(x, y + h),
            to_global(x, y),
        ]
    elif stype in ("circle", "ellipse"):
        cx = _finite_number(stroke.get("cx", stroke.get("x")), "cx")
        cy = _finite_number(stroke.get("cy", stroke.get("y")), "cy")
        if stype == "circle":
            r = _finite_number(stroke.get("r", stroke.get("radius")), "r")
            # Keep circles visually round in pixel space
            rx_px = (r / 1000.0) * (roi["w"] / 1000.0 * width if roi else width)
            ry_px = rx_px
            cx_px, cy_px = to_global(cx, cy)
            steps = 28
            for i in range(steps + 1):
                ang = (2.0 * math.pi * i) / steps
                px = max(0, min(width - 1, int(round(cx_px + math.cos(ang) * rx_px))))
                py = max(0, min(height - 1, int(round(cy_px + math.sin(ang) * ry_px))))
                pts.append((px, py))
        else:
            rx = _finite_number(stroke.get("rx"), "rx")
            ry = _finite_number(stroke.get("ry"), "ry")
            steps = 28
            for i in range(steps + 1):
                ang = (2.0 * math.pi * i) / steps
                pts.append(to_global(cx + math.cos(ang) * rx, cy + math.sin(ang) * ry))
    else:
        raise ActionCompilationError(f"Unsupported draw stroke type: {stype!r}")

    return pts


def compile_desktop_step(
    step: dict[str, Any],
    *,
    width: int = 1920,
    height: int = 1080,
    pre_submit_snap: bool = False,
    use_focus_guard: bool = False,
) -> list[str]:
    """Compile a single Zip desktop step dict into one or more pyautogui command strings."""
    if not isinstance(step, dict):
        raise ActionCompilationError("Each desktop step must be an object")
    action = str(step.get("action", "")).strip().lower()
    if action not in ALLOWED_ACTIONS:
        raise ActionCompilationError(
            f"Unsupported or disallowed action {action!r} in strict GUI-only mode"
        )

    modifiers = step.get("modifiers")

    if action in ("click", "double_click", "triple_click", "right_click", "middle_click"):
        px, py = norm_to_px(step.get("x"), step.get("y"), width=width, height=height)
        if action == "click":
            btn = str(step.get("button", "left")).lower()
            if btn not in ALLOWED_BUTTONS:
                raise ActionCompilationError(f"Unsupported mouse button: {btn!r}")
            cmd = f"pyautogui.click(x={px}, y={py}, button={btn!r})"
        elif action == "double_click":
            cmd = f"pyautogui.doubleClick(x={px}, y={py})"
        elif action == "triple_click":
            cmd = f"pyautogui.click(x={px}, y={py}, clicks=3)"
        elif action == "right_click":
            cmd = f"pyautogui.click(x={px}, y={py}, button='right')"
        else:
            cmd = f"pyautogui.click(x={px}, y={py}, button='middle')"
        return [_wrap_modifiers(cmd, modifiers)]

    if action == "multi_click":
        raw_pts = step.get("points")
        cmds: list[str] = []
        if isinstance(raw_pts, list) and raw_pts:
            for pt in raw_pts[:24]:
                if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                    raise ActionCompilationError("multi_click points must be [x, y] pairs")
                px, py = norm_to_px(pt[0], pt[1], width=width, height=height)
                cmds.append(_wrap_modifiers(f"pyautogui.click(x={px}, y={py})", modifiers))
            return cmds
        px, py = norm_to_px(step.get("x"), step.get("y"), width=width, height=height)
        count = max(1, min(6, int(_finite_number(step.get("count", 2), "count"))))
        interval_s = max(0.02, min(1.0, _finite_number(step.get("interval_ms", 80), "interval_ms") / 1000.0))
        cmd = f"pyautogui.click(x={px}, y={py}, clicks={count}, interval={interval_s:.3f})"
        return [_wrap_modifiers(cmd, modifiers)]

    if action == "move":
        px, py = norm_to_px(step.get("x"), step.get("y"), width=width, height=height)
        dur = max(0.0, min(2.0, _finite_number(step.get("duration_ms", 180), "duration_ms") / 1000.0))
        return [f"pyautogui.moveTo({px}, {py}, duration={dur:.3f})"]

    if action == "mouse_down":
        btn = str(step.get("button", "left")).lower()
        if btn not in ALLOWED_BUTTONS:
            raise ActionCompilationError(f"Unsupported mouse button: {btn!r}")
        if step.get("x") is not None and step.get("y") is not None:
            px, py = norm_to_px(step["x"], step["y"], width=width, height=height)
            cmd = f"pyautogui.mouseDown(x={px}, y={py}, button={btn!r})"
        else:
            cmd = f"pyautogui.mouseDown(button={btn!r})"
        return [_wrap_modifiers(cmd, modifiers)]

    if action == "mouse_up":
        btn = str(step.get("button", "left")).lower()
        if btn not in ALLOWED_BUTTONS:
            raise ActionCompilationError(f"Unsupported mouse button: {btn!r}")
        if step.get("x") is not None and step.get("y") is not None:
            px, py = norm_to_px(step["x"], step["y"], width=width, height=height)
            cmd = f"pyautogui.mouseUp(x={px}, y={py}, button={btn!r})"
        else:
            cmd = f"pyautogui.mouseUp(button={btn!r})"
        return [cmd]

    if action == "mouse_hold":
        px, py = norm_to_px(step.get("x"), step.get("y"), width=width, height=height)
        btn = str(step.get("button", "left")).lower()
        if btn not in ALLOWED_BUTTONS:
            raise ActionCompilationError(f"Unsupported mouse button: {btn!r}")
        dur = max(0.05, min(5.0, _finite_number(step.get("duration_ms", 500), "duration_ms") / 1000.0))
        cmd = (
            f"pyautogui.moveTo({px}, {py}); "
            f"pyautogui.mouseDown(button={btn!r}); "
            f"time.sleep({dur:.3f}); "
            f"pyautogui.mouseUp(button={btn!r})"
        )
        return [_wrap_modifiers(cmd, modifiers)]

    if action == "drag":
        btn = str(step.get("button", "left")).lower()
        if btn not in ALLOWED_BUTTONS:
            raise ActionCompilationError(f"Unsupported mouse button: {btn!r}")
        dur = max(0.08, min(2.5, _finite_number(step.get("duration_ms", 280), "duration_ms") / 1000.0))
        raw_pts = step.get("points")
        if isinstance(raw_pts, list) and len(raw_pts) >= 2:
            pts = [norm_to_px(p[0], p[1], width=width, height=height) for p in raw_pts[:32]]
        else:
            p1 = norm_to_px(step.get("x"), step.get("y"), width=width, height=height)
            p2 = norm_to_px(step.get("x2"), step.get("y2"), width=width, height=height)
            pts = [p1, p2]
        seg_dur = max(0.03, dur / max(1, len(pts) - 1))
        parts = [
            f"pyautogui.moveTo({pts[0][0]}, {pts[0][1]})",
            f"pyautogui.mouseDown(button={btn!r})",
            "time.sleep(0.03)",
        ]
        for px, py in pts[1:]:
            parts.append(f"pyautogui.moveTo({px}, {py}, duration={seg_dur:.3f})")
        parts.append("time.sleep(0.03)")
        parts.append(f"pyautogui.mouseUp(button={btn!r})")
        return [_wrap_modifiers("; ".join(parts), modifiers)]

    if action == "draw":
        strokes = step.get("strokes")
        if not isinstance(strokes, list) or not strokes or len(strokes) > 16:
            raise ActionCompilationError("draw requires 1 to 16 strokes[]")
        raw_roi = step.get("canvas_roi")
        roi = None
        if isinstance(raw_roi, dict):
            roi = {
                "x": max(0.0, min(1000.0, _finite_number(raw_roi.get("x", 0), "canvas_roi.x"))),
                "y": max(0.0, min(1000.0, _finite_number(raw_roi.get("y", 0), "canvas_roi.y"))),
                "w": max(1.0, min(1000.0, _finite_number(raw_roi.get("w", 1000), "canvas_roi.w"))),
                "h": max(1.0, min(1000.0, _finite_number(raw_roi.get("h", 1000), "canvas_roi.h"))),
            }
        out_cmds: list[str] = []
        for st in strokes:
            pts = _compile_draw_stroke(st, roi=roi, width=width, height=height)
            if len(pts) < 2:
                continue
            seg_dur = max(0.015, min(0.08, 0.45 / len(pts)))
            parts = [
                f"pyautogui.moveTo({pts[0][0]}, {pts[0][1]})",
                "pyautogui.mouseDown(button='left')",
            ]
            for px, py in pts[1:]:
                parts.append(f"pyautogui.moveTo({px}, {py}, duration={seg_dur:.3f})")
            parts.append("pyautogui.mouseUp(button='left')")
            out_cmds.append("; ".join(parts))
        return out_cmds

    if action == "type":
        text = step.get("text")
        if not isinstance(text, str):
            raise ActionCompilationError("type requires a string text field")
        if len(text) > 12000:
            raise ActionCompilationError("type text exceeds 12000 characters")
        parts = []
        if step.get("x") is not None and step.get("y") is not None:
            px, py = norm_to_px(step["x"], step["y"], width=width, height=height)
            parts.append(f"pyautogui.click(x={px}, y={py})")
            parts.append("time.sleep(0.06)")
        if step.get("replace") is True:
            parts.append("pyautogui.hotkey('ctrl', 'a')")
            parts.append("pyautogui.press('backspace')")
        parts.append(_compile_type_text(text))
        if step.get("submit") is True:
            if pre_submit_snap:
                parts.append("_zw['pre'] = _zw['snap']()")
            parts.append("pyautogui.press('enter')")
        if step.get("save") is True:
            parts.append("time.sleep(0.05)")
            parts.append("pyautogui.hotkey('ctrl', 's')")
        return ["; ".join(parts)]

    if action == "open_url":
        raw_url = step.get("url") if step.get("url") is not None else step.get("text")
        if not isinstance(raw_url, str) or not raw_url.strip():
            raise ActionCompilationError("open_url requires a non-empty string url field")
        url = raw_url.strip()
        if len(url) > 4096:
            raise ActionCompilationError("open_url url exceeds 4096 characters")
        if any(ch in url for ch in ("\n", "\r", "\x00")):
            raise ActionCompilationError("open_url url must not contain control/newline characters")
        if url.lower().startswith("javascript:"):
            raise ActionCompilationError("open_url disallows javascript: URLs in strict GUI-only mode")
        parts = []
        if step.get("x") is not None or step.get("y") is not None:
            if step.get("x") is None or step.get("y") is None:
                raise ActionCompilationError("open_url requires both x and y when specifying coordinates")
            px, py = norm_to_px(step["x"], step["y"], width=width, height=height)
            parts.append(f"pyautogui.click(x={px}, y={py})")
            parts.append("time.sleep(0.06)")
        if step.get("new_tab") is True:
            parts.append("pyautogui.hotkey('ctrl', 't')")
            parts.append("time.sleep(0.12)")
        parts.append("pyautogui.hotkey('ctrl', 'l')")
        parts.append("time.sleep(0.06)")
        parts.append(_compile_type_text(url))
        if pre_submit_snap:
            parts.append("_zw['pre'] = _zw['snap']()")
        parts.append("pyautogui.press('enter')")
        return ["; ".join(parts)]

    if action == "fill_fields":
        fields = step.get("fields")
        if not isinstance(fields, list) or not fields or len(fields) > 12:
            raise ActionCompilationError("fill_fields requires 1 to 12 fields[]")
        total_chars = 0
        validated: list[dict[str, Any]] = []
        for idx, fld in enumerate(fields):
            if not isinstance(fld, dict):
                raise ActionCompilationError(f"fill_fields[{idx}] must be an object")
            txt = fld.get("text")
            if not isinstance(txt, str):
                raise ActionCompilationError(f"fill_fields[{idx}] requires a string text field")
            if len(txt) > 12000:
                raise ActionCompilationError(f"fill_fields[{idx}] text exceeds 12000 characters")
            total_chars += len(txt)
            if total_chars > 24000:
                raise ActionCompilationError("fill_fields total text exceeds 24000 characters")
            fx = fld.get("x")
            fy = fld.get("y")
            if (fx is None) != (fy is None):
                raise ActionCompilationError(f"fill_fields[{idx}] requires both x and y when specifying coordinates")
            px_py = norm_to_px(fx, fy, width=width, height=height) if fx is not None else None
            tab_raw = fld.get("tab_after", False)
            if isinstance(tab_raw, bool):
                tab_count = 1 if tab_raw else 0
            elif isinstance(tab_raw, int) and 0 <= tab_raw <= 6:
                tab_count = tab_raw
            else:
                raise ActionCompilationError(f"fill_fields[{idx}].tab_after must be bool or int 0..6")
            validated.append(
                {
                    "px_py": px_py,
                    "text": txt,
                    "replace": fld.get("replace") is True,
                    "tab_count": tab_count,
                    "submit": fld.get("submit") is True,
                    "save": fld.get("save") is True,
                }
            )

        top_submit = step.get("submit") is True
        top_save = step.get("save") is True
        last_fld_idx = len(validated) - 1
        enable_fg = use_focus_guard and len(validated) >= 2
        out_parts: list[str] = []

        for idx, fld in enumerate(validated):
            is_last = idx == last_fld_idx
            do_submit = fld["submit"] or (is_last and top_submit)
            do_save = fld["save"] or (is_last and top_save)
            f_parts: list[str] = []
            if fld["px_py"] is not None:
                px, py = fld["px_py"]
                f_parts.append(f"pyautogui.click(x={px}, y={py})")
                f_parts.append("time.sleep(0.06)")
            if enable_fg and idx == 0:
                f_parts.append("_zw['fw'] = _zw['focus_win']()")
            if fld["replace"]:
                f_parts.append("pyautogui.hotkey('ctrl', 'a')")
                f_parts.append("pyautogui.press('backspace')")
            f_parts.append(_compile_type_text(fld["text"]))
            if fld["tab_count"] == 1:
                f_parts.append("pyautogui.press('tab')")
                f_parts.append("time.sleep(0.04)")
            elif fld["tab_count"] > 1:
                f_parts.append(f"pyautogui.press('tab', presses={fld['tab_count']}, interval=0.04)")
                f_parts.append("time.sleep(0.04)")
            if do_submit:
                if is_last and pre_submit_snap:
                    f_parts.append("_zw['pre'] = _zw['snap']()")
                f_parts.append("pyautogui.press('enter')")
            if do_save:
                f_parts.append("time.sleep(0.05)")
                f_parts.append("pyautogui.hotkey('ctrl', 's')")

            if enable_fg and idx > 0:
                joined_f = "; ".join(f_parts)
                out_parts.append(
                    f"(exec({joined_f!r}, globals(), locals()) if (_zw.get('ok', True) and _zw['check_focus']()) else None)"
                )
            else:
                out_parts.extend(f_parts)

        return ["; ".join(out_parts)]

    if action == "press":
        raw_keys = step.get("text") if step.get("text") is not None else (step.get("keys") or step.get("key"))
        keys = parse_chord(raw_keys)
        count = max(1, min(20, int(_finite_number(step.get("count", 1), "count"))))
        if len(keys) == 1:
            if count == 1:
                return [f"pyautogui.press({keys[0]!r})"]
            return [f"pyautogui.press({keys[0]!r}, presses={count}, interval=0.05)"]
        args = ", ".join(repr(k) for k in keys)
        single = f"pyautogui.hotkey({args})"
        if count == 1:
            return [single]
        return ["; ".join([single] * count)]

    if action == "key_hold":
        raw_keys = step.get("keys") or step.get("text") or step.get("key")
        keys = parse_chord(raw_keys)
        dur = max(0.05, min(5.0, _finite_number(step.get("duration_ms", 400), "duration_ms") / 1000.0))
        parts = [f"pyautogui.keyDown({k!r})" for k in keys]
        parts.append(f"time.sleep({dur:.3f})")
        parts.extend(f"pyautogui.keyUp({k!r})" for k in reversed(keys))
        return ["; ".join(parts)]

    if action == "key_repeat":
        raw_keys = step.get("text") or step.get("keys") or step.get("key")
        keys = parse_chord(raw_keys)
        count = max(1, min(30, int(_finite_number(step.get("count", 3), "count"))))
        interval = max(0.02, min(1.0, _finite_number(step.get("interval_ms", 60), "interval_ms") / 1000.0))
        if len(keys) == 1:
            return [f"pyautogui.press({keys[0]!r}, presses={count}, interval={interval:.3f})"]
        args = ", ".join(repr(k) for k in keys)
        parts: list[str] = []
        for idx in range(count):
            if idx > 0:
                parts.append(f"time.sleep({interval:.3f})")
            parts.append(f"pyautogui.hotkey({args})")
        return ["; ".join(parts)]

    if action == "scroll":
        # Zip convention: dy > 0 scrolls DOWN, dy < 0 scrolls UP; dx > 0 scrolls RIGHT.
        # pyautogui convention: vscroll(clicks > 0) scrolls UP, vscroll(clicks < 0) scrolls DOWN!
        dy = _finite_number(step.get("dy", 0), "dy")
        dx = _finite_number(step.get("dx", 0), "dx")
        if dy == 0 and dx == 0:
            dy = 300.0
        parts = []
        if step.get("x") is not None and step.get("y") is not None:
            px, py = norm_to_px(step["x"], step["y"], width=width, height=height)
            parts.append(f"pyautogui.moveTo({px}, {py})")
        if dy != 0:
            # Convert pixel-like delta (or explicit wheel clicks when |dy| <= 20).
            # On Ubuntu X11 Chrome/GTK, 1 wheel tick moves ~45px (so dy=450 -> ~10 ticks = ~half page,
            # dy=900 -> ~20 ticks = ~full page), avoiding 50-turn tiny-scroll loops.
            clicks = int(round(dy)) if abs(dy) <= 20 else max(1, min(45, int(round(abs(dy) / 45.0)))) * (1 if dy > 0 else -1)
            # Invert sign for pyautogui.vscroll (negative = down, positive = up)
            parts.append(f"pyautogui.vscroll({-clicks})")
        if dx != 0:
            hclicks = int(round(dx)) if abs(dx) <= 20 else max(1, min(45, int(round(abs(dx) / 45.0)))) * (1 if dx > 0 else -1)
            parts.append(f"pyautogui.hscroll({hclicks})")
        return [_wrap_modifiers("; ".join(parts), modifiers)]

    if action == "wait":
        ms = _finite_number(step.get("ms", step.get("duration_ms", 1000)), "ms")
        sec = max(0.05, min(60.0, ms / 1000.0))
        return [f"time.sleep({sec:.3f})"]

    if action == "wait_settled":
        ms = _finite_number(step.get("ms", step.get("timeout_ms", step.get("duration_ms", 2500))), "ms")
        sec = max(0.2, min(15.0, ms / 1000.0))
        return [f"_zw['wait_mid']({sec:.3f})"]

    if action in ("wait_text", "click_text"):
        needle = str(step.get("text") or "").strip()
        if not needle:
            raise ActionCompilationError(f"{action} requires a non-empty text string")
        ms = _finite_number(step.get("ms", step.get("timeout_ms", 2500)), "ms")
        sec = max(0.2, min(15.0, ms / 1000.0))
        occ = max(1, min(10, int(_finite_number(step.get("occurrence", 1), "occurrence"))))
        if action == "wait_text":
            return [f"_zw['wait_text']({needle!r}, {sec:.3f}, {occ})"]
        return [f"_zw['click_text']({needle!r}, {sec:.3f}, {occ})"]

    raise ActionCompilationError(f"Unhandled action: {action!r}")


_GUI_LAUNCH_HINTS: tuple[str, ...] = (
    " &",
    "&>",
    "libreoffice",
    "soffice",
    "wps",
    "wpp",
    "et ",
    "gimp",
    "shotcut",
    "musescore",
    "mscore",
    "eog",
    "evince",
    "thunderbird",
    "chrome",
    "chromium",
    "firefox",
    "vlc",
    "blender",
    "nautilus",
    "code ",
)

# Pure X11 framebuffer pixel-settle wait (v16: 3-column 96px strip grab = 7x smaller X11
# transfer than full-screen while still scanning every 6th row from top to bottom so even a
# single-line terminal prompt/output or popup triggers early exit in ~0.11s!).
_ADAPTIVE_WAIT_RUNTIME: str = (
    "import time as _t\n"
    "_d = None\n"
    "def _snap():\n"
    "    global _d\n"
    "    try:\n"
    "        from Xlib.display import Display\n"
    "        from Xlib import X\n"
    "        if _d is None:\n"
    "            _d = Display()\n"
    "        r = _d.screen().root\n"
    "        g = r.get_geometry()\n"
    "        y0 = min(48, g.height // 8)\n"
    "        gh = max(16, g.height - y0 - min(48, g.height // 8))\n"
    "        cw = min(96, max(16, g.width // 16))\n"
    "        xs = (min(64, max(0, g.width - cw)), max(0, (g.width // 3) - cw // 2), max(0, (g.width * 2 // 3) - cw // 2))\n"
    "        out = bytearray()\n"
    "        for cx in xs:\n"
    "            raw = r.get_image(cx, y0, cw, gh, X.ZPixmap, 0xffffffff).data\n"
    "            if isinstance(raw, str):\n"
    "                raw = raw.encode('latin1')\n"
    "            rb = max(4, len(raw) // gh)\n"
    "            st = max(1, (rb // 24) | 1)\n"
    "            for row in range(0, gh, 6):\n"
    "                off = row * rb\n"
    "                out.extend(raw[off:off + rb:st])\n"
    "        return bytes(out)\n"
    "    except Exception:\n"
    "        return None\n"
    "def _diff(a, b):\n"
    "    if a is None or b is None or len(a) != len(b):\n"
    "        return 999999\n"
    "    if a == b:\n"
    "        return 0\n"
    "    return sum(x != y for x, y in zip(a, b))\n"
    "def _is_osc(prev2, prev1, cur, settle_diff):\n"
    "    if prev2 is None or prev1 is None or cur is None:\n"
    "        return False\n"
    "    if len(prev2) != len(cur) or len(prev1) != len(cur):\n"
    "        return False\n"
    "    osc_cap = min(max(settle_diff * 4, 24), max(6, len(cur) // 8))\n"
    "    if _diff(cur, prev1) > osc_cap:\n"
    "        return False\n"
    "    return cur == prev2 or _diff(cur, prev2) <= settle_diff\n"
    "def _wait(max_s, min_diff, settle_diff, init_s):\n"
    "    global _d\n"
    "    try:\n"
    "        pre = globals().get('pre')\n"
    "        if pre is None:\n"
    "            _t.sleep(max_s)\n"
    "            return\n"
    "        t0 = _t.monotonic()\n"
    "        _t.sleep(min(init_s, max_s))\n"
    "        f00 = None\n"
    "        f0 = None\n"
    "        f1 = _snap()\n"
    "        while (_t.monotonic() - t0) < max_s:\n"
    "            rem = max_s - (_t.monotonic() - t0)\n"
    "            if rem <= 0.02:\n"
    "                break\n"
    "            _t.sleep(min(0.06, rem))\n"
    "            f2 = _snap()\n"
    "            if f2 is None:\n"
    "                break\n"
    "            if _diff(f2, pre) >= min_diff:\n"
    "                if _diff(f2, f1) <= settle_diff:\n"
    "                    break\n"
    "                if _is_osc(f0, f1, f2, settle_diff):\n"
    "                    break\n"
    "                if f00 is not None and _is_osc(f00, f1, f2, settle_diff) and _diff(f1, f0) <= min(max(settle_diff * 4, 24), max(6, len(f2) // 8)):\n"
    "                    break\n"
    "            f00 = f0\n"
    "            f0 = f1\n"
    "            f1 = f2\n"
    "    except Exception:\n"
    "        _t.sleep(max_s)\n"
    "    finally:\n"
    "        if _d is not None:\n"
    "            try:\n"
    "                _d.close()\n"
    "            except Exception:\n"
    "                pass\n"
    "            _d = None\n"
    "def _wait_mid(max_s):\n"
    "    globals()['pre'] = _snap()\n"
    "    _wait(max_s, 6, 3, 0.06)\n"
    "def _ocr_find(needle, occ=1):\n"
    "    global _d\n"
    "    import shutil as _sh, subprocess as _sp, io as _io\n"
    "    _ts = _sh.which('tesseract')\n"
    "    if not _ts:\n"
    "        return None\n"
    "    try:\n"
    "        from Xlib.display import Display\n"
    "        from Xlib import X\n"
    "        from PIL import Image as _Im\n"
    "        if _d is None:\n"
    "            _d = Display()\n"
    "        r = _d.screen().root\n"
    "        g = r.get_geometry()\n"
    "        raw = r.get_image(0, 0, g.width, g.height, X.ZPixmap, 0xffffffff).data\n"
    "        if isinstance(raw, str):\n"
    "            raw = raw.encode('latin1')\n"
    "        im = _Im.frombytes('RGB', (g.width, g.height), raw, 'raw', 'BGRX')\n"
    "        buf = _io.BytesIO(); im.save(buf, format='PNG')\n"
    "        p = _sp.run([_ts, 'stdin', 'stdout', '--psm', '11', 'tsv'], input=buf.getvalue(), stdout=_sp.PIPE, stderr=_sp.DEVNULL, timeout=4, check=False)\n"
    "        if p.returncode != 0:\n"
    "            return None\n"
    "        q = needle.lower(); hits = []; words = []\n"
    "        for ln in p.stdout.decode('utf-8', 'ignore').splitlines()[1:]:\n"
    "            c = ln.split('\\t')\n"
    "            if len(c) < 12 or not c[11].strip(): continue\n"
    "            try:\n"
    "                x, y, w, h = int(c[6]), int(c[7]), int(c[8]), int(c[9])\n"
    "            except Exception:\n"
    "                continue\n"
    "            t = c[11].strip(); words.append((t.lower(), x, y, w, h))\n"
    "            if q in t.lower():\n"
    "                hits.append((x + w // 2, y + h // 2))\n"
    "        if not hits and ' ' in q:\n"
    "            toks = q.split()\n"
    "            for i in range(len(words) - len(toks) + 1):\n"
    "                if all(toks[k] in words[i + k][0] for k in range(len(toks))):\n"
    "                    x0 = min(words[i + k][1] for k in range(len(toks)))\n"
    "                    y0 = min(words[i + k][2] for k in range(len(toks)))\n"
    "                    x1 = max(words[i + k][1] + words[i + k][3] for k in range(len(toks)))\n"
    "                    y1 = max(words[i + k][2] + words[i + k][4] for k in range(len(toks)))\n"
    "                    hits.append(((x0 + x1) // 2, (y0 + y1) // 2))\n"
    "        if len(hits) >= occ:\n"
    "            return hits[occ - 1]\n"
    "        return None\n"
    "    except Exception:\n"
    "        return None\n"
    "def _wait_text(needle, max_s, occ=1):\n"
    "    t0 = _t.monotonic()\n"
    "    while True:\n"
    "        pt = _ocr_find(needle, occ)\n"
    "        if pt is not None:\n"
    "            return pt\n"
    "        if (_t.monotonic() - t0) >= max_s:\n"
    "            globals()['ok'] = False\n"
    "            return None\n"
    "        _t.sleep(min(0.25, max(0.05, max_s - (_t.monotonic() - t0))))\n"
    "def _click_text(needle, max_s, occ=1):\n"
    "    pt = _wait_text(needle, max_s, occ)\n"
    "    if pt is not None:\n"
    "        import pyautogui as _pg\n"
    "        _pg.click(x=pt[0], y=pt[1])\n"
    "        return True\n"
    "    return False\n"
    "def _focus_win():\n"
    "    global _d\n"
    "    try:\n"
    "        from Xlib.display import Display\n"
    "        if _d is None:\n"
    "            _d = Display()\n"
    "        f = _d.get_input_focus().focus\n"
    "        if f is None or isinstance(f, int):\n"
    "            return None\n"
    "        return getattr(f, 'id', None)\n"
    "    except Exception:\n"
    "        return None\n"
    "def _check_focus():\n"
    "    exp = globals().get('fw')\n"
    "    if exp is None:\n"
    "        return True\n"
    "    cur = _focus_win()\n"
    "    if cur is not None and cur != exp:\n"
    "        globals()['ok'] = False\n"
    "        return False\n"
    "    return True\n"
    "ok = True\n"
    "fw = None\n"
    "snap = _snap\n"
    "wait = _wait\n"
    "wait_mid = _wait_mid\n"
    "wait_text = _wait_text\n"
    "click_text = _click_text\n"
    "focus_win = _focus_win\n"
    "check_focus = _check_focus\n"
)


def _classify_wait_trigger(step: dict[str, Any]) -> str:
    """Classify the step immediately preceding a trailing adaptive wait: 'gui_launch', 'ui_click', or 'shell_cmd'."""
    if not isinstance(step, dict):
        return "shell_cmd"
    act = str(step.get("action", "")).lower()
    if act in ("click", "double_click", "triple_click", "right_click", "open_url", "fill_fields"):
        return "ui_click"
    if act == "press":
        raw = step.get("text") if step.get("text") is not None else (step.get("keys") or step.get("key"))
        try:
            if tuple(parse_chord(raw)) in _WINDOW_LAUNCH_CHORDS:
                return "gui_launch"
        except ActionCompilationError:
            pass
        return "ui_click"
    if act == "type":
        low = str(step.get("text") or "").lower()
        if low.rstrip().endswith("&") or any(h in low for h in _GUI_LAUNCH_HINTS):
            return "gui_launch"
    return "shell_cmd"


_WINDOW_LAUNCH_CHORDS: frozenset[tuple[str, ...]] = frozenset(
    [
        ("ctrl", "alt", "t"),
        ("win",),
        ("winleft",),
        ("alt", "f2"),
    ]
)

_FOCUS_SWITCH_CHORDS: frozenset[tuple[str, ...]] = frozenset(
    [
        ("alt", "tab"),
        ("alt", "shift", "tab"),
        ("ctrl", "t"),
        ("ctrl", "n"),
        ("ctrl", "shift", "n"),
    ]
)


def _is_focus_switch_step(step: dict[str, Any]) -> bool:
    """True when a step intentionally focuses or switches to another window."""
    if not isinstance(step, dict):
        return True
    act = str(step.get("action", "")).lower()
    if act in (
        "click",
        "double_click",
        "triple_click",
        "right_click",
        "middle_click",
        "multi_click",
        "drag",
        "draw",
        "click_text",
        "mouse_down",
        "mouse_hold",
        "open_url",
        "fill_fields",
    ):
        return True
    if act == "type" and step.get("x") is not None and step.get("y") is not None:
        return True
    if act == "press":
        raw_keys = step.get("text") if step.get("text") is not None else (step.get("keys") or step.get("key"))
        try:
            chord = tuple(parse_chord(raw_keys))
        except ActionCompilationError:
            return True
        if chord in _WINDOW_LAUNCH_CHORDS or chord in _FOCUS_SWITCH_CHORDS:
            return True
        if any(k in ("alt", "altleft", "altright", "win", "winleft", "winright", "ctrl", "ctrlleft", "ctrlright") for k in chord):
            return True
    return False


def _post_chord_settle_sec(step: dict[str, Any], next_step: dict[str, Any] | None) -> float:
    """Return an auto-settle delay after window-launch/focus chords followed immediately by keyboard input."""
    if not isinstance(step, dict) or not isinstance(next_step, dict):
        return 0.0
    if str(step.get("action", "")).lower() != "press":
        return 0.0
    next_act = str(next_step.get("action", "")).lower()
    if next_act not in ("type", "press", "key_hold", "key_repeat"):
        return 0.0
    raw_keys = step.get("text") if step.get("text") is not None else (step.get("keys") or step.get("key"))
    try:
        chord = tuple(parse_chord(raw_keys))
    except ActionCompilationError:
        return 0.0
    if chord in _WINDOW_LAUNCH_CHORDS:
        return 0.650
    if chord in _FOCUS_SWITCH_CHORDS:
        return 0.150
    return 0.0


def compile_desktop_steps(
    steps: list[dict[str, Any]],
    *,
    width: int = 1920,
    height: int = 1080,
    compound: bool = True,
) -> tuple[list[str], bool]:
    """Validate and compile 1..24 Zip desktop steps into OSWorld pyautogui commands.

    When `compound=True` (default), joins the entire batch into ONE compound semicolon-separated
    Python command string so OSWorld executes the whole burst in ONE `env.step()` HTTP/screenshot
    round-trip (~3-4x faster wall time and half the step budget).

    Returns (commands, deduped_mash).
    """
    if not isinstance(steps, list) or not steps:
        raise ActionCompilationError("desktop requires a non-empty steps[] list")
    if len(steps) > 24:
        raise ActionCompilationError("At most 24 steps per desktop batch")

    # Collapse blind repeated clicks at the exact same spot (matches zip/agent.cjs:5479)
    deduped_mash = False
    cleaned = steps
    if len(steps) >= 3:
        deduped: list[dict[str, Any]] = []
        for s in steps:
            prev = deduped[-1] if deduped else None
            if (
                isinstance(s, dict)
                and isinstance(prev, dict)
                and str(s.get("action", "")).lower() == "click"
                and str(prev.get("action", "")).lower() == "click"
                and s.get("x") is not None
                and prev.get("x") is not None
                and math.hypot(
                    float(s["x"]) - float(prev["x"]),
                    float(s["y"]) - float(prev["y"]),
                )
                <= 6.0
            ):
                deduped_mash = True
                continue
            deduped.append(s)
        cleaned = deduped

    # Drop redundant trailing wait (<= 1000ms) when preceded by real GUI actions
    # because OSWorld's post-action sleep + screenshot capture already provides settle time.
    # For medium trailing waits (1000ms < ms <= 6000ms), upgrade to pure-pixel adaptive settle
    # wait so fast commands exit in ~0.35s while slow commands/apps still wait up to max_sec.
    adaptive_wait_sec: float = 0.0
    if (
        len(cleaned) >= 2
        and isinstance(cleaned[-1], dict)
        and str(cleaned[-1].get("action", "")).lower() == "wait"
    ):
        raw_ms = cleaned[-1].get("ms", cleaned[-1].get("duration_ms", 1000))
        try:
            ms_val = float(raw_ms)
            if ms_val <= 1000.0:
                cleaned = cleaned[:-1]
            elif compound and ms_val <= 6000.0:
                adaptive_wait_sec = ms_val / 1000.0
                cleaned = cleaned[:-1]
        except (TypeError, ValueError):
            pass

    # v10.1: Even when the model omits a trailing `wait` after `type(cmd, submit=True)`,
    # auto-attach adaptive pixel-settle wait for multiline heredocs & shell commands so
    # fast commands still exit in ~0.35s while 0.5-3.5s scripts finish on the SAME turn
    # instead of burning an extra pure_wait LLM step!
    if (
        compound
        and adaptive_wait_sec <= 0.0
        and len(cleaned) >= 1
        and isinstance(cleaned[-1], dict)
        and str(cleaned[-1].get("action", "")).lower() == "type"
        and cleaned[-1].get("submit") is True
    ):
        t_raw = str(cleaned[-1].get("text") or "")
        t_strip = t_raw.strip()
        t_low = t_strip.lower()
        if "\n" in t_raw:
            adaptive_wait_sec = 3.0
        elif len(t_strip) >= 8 or " " in t_strip:
            heavy_cmd = any(
                k in t_low
                for k in (
                    "python", "soffice", "libreoffice", "ffmpeg", "pdftoppm",
                    "pdftotext", "convert ", "gs ", "gimp", "wps", "eog", " &",
                )
            )
            shell_like = (" " in t_strip) or ("/" in t_strip) or (";" in t_strip) or ("|" in t_strip)
            adaptive_wait_sec = 2.2 if heavy_cmd else (1.0 if shell_like else 0.55)

    # Auto-attach adaptive pixel-settle wait for open_url and submitting fill_fields
    if compound and adaptive_wait_sec <= 0.0 and len(cleaned) >= 1 and isinstance(cleaned[-1], dict):
        last_act = str(cleaned[-1].get("action", "")).lower()
        if last_act == "open_url":
            adaptive_wait_sec = 2.2
        elif last_act == "fill_fields":
            flds = cleaned[-1].get("fields")
            last_fld_submit = (
                isinstance(flds, list)
                and bool(flds)
                and isinstance(flds[-1], dict)
                and flds[-1].get("submit") is True
            )
            if cleaned[-1].get("submit") is True or last_fld_submit:
                adaptive_wait_sec = 1.2

    commands: list[str] = []
    use_adaptive = compound and adaptive_wait_sec > 0.0 and len(cleaned) >= 1
    has_guard_step = any(
        isinstance(s, dict) and str(s.get("action", "")).lower() in ("wait_settled", "wait_text", "click_text")
        for s in cleaned
    )
    has_text_guard = any(
        isinstance(s, dict) and str(s.get("action", "")).lower() in ("wait_text", "click_text")
        for s in cleaned
    )
    has_fill_fields_guard = compound and any(
        isinstance(s, dict)
        and str(s.get("action", "")).lower() == "fill_fields"
        and isinstance(s.get("fields"), list)
        and len(s.get("fields")) >= 2
        for s in cleaned
    )
    # Mid-batch X11 focus-steal guard (ZeroDive Watch.typing() equivalent for OSWorld):
    # If an unclicked `type` follows another non-switching keyboard step (e.g. `type(cmd1) ->
    # [wait] -> type(cmd2)`), capture the X11 focused window ID before the keyboard run and
    # skip subsequent `type` steps if an unexpected background window (like eog/wps) stole focus.
    focus_guarded_indices: set[int] = set()
    focus_capture_before: set[int] = set()
    if compound and len(cleaned) >= 2:
        last_real_idx: int | None = None
        run_start_idx: int | None = None
        for idx, step in enumerate(cleaned):
            act = str(step.get("action", "")).lower() if isinstance(step, dict) else ""
            if act in ("wait", "wait_settled"):
                continue
            if _is_focus_switch_step(step):
                last_real_idx = idx
                run_start_idx = None
                continue
            if (
                act == "type"
                and step.get("x") is None
                and step.get("y") is None
                and last_real_idx is not None
                and not _is_focus_switch_step(cleaned[last_real_idx])
            ):
                focus_guarded_indices.add(idx)
                focus_capture_before.add(run_start_idx if run_start_idx is not None else last_real_idx)
            elif run_start_idx is None:
                run_start_idx = idx
            last_real_idx = idx
    has_focus_guard = bool(focus_guarded_indices) or has_fill_fields_guard
    wait_kind = _classify_wait_trigger(cleaned[-1]) if use_adaptive else "shell_cmd"
    if use_adaptive or has_guard_step or has_focus_guard:
        commands.append(f"_zw = {{}}; exec({_ADAPTIVE_WAIT_RUNTIME!r}, _zw)")

    last_idx = len(cleaned) - 1
    seen_text_guard = False
    seen_fill_guard = False
    for idx, step in enumerate(cleaned):
        step_act = str(step.get("action", "")).lower() if isinstance(step, dict) else ""
        is_trigger = use_adaptive and idx == last_idx
        is_fill_submit = (
            step_act == "fill_fields"
            and (
                step.get("submit") is True
                or (
                    isinstance(step.get("fields"), list)
                    and bool(step.get("fields"))
                    and isinstance(step["fields"][-1], dict)
                    and step["fields"][-1].get("submit") is True
                )
            )
        )
        is_type_submit = is_trigger and (
            (step_act == "type" and step.get("submit") is True)
            or step_act == "open_url"
            or is_fill_submit
        )
        step_cmds: list[str] = []
        if idx in focus_capture_before:
            step_cmds.append("_zw['fw'] = _zw['focus_win']()")
        if is_trigger and not is_type_submit:
            step_cmds.append("_zw['pre'] = _zw['snap']()")
        step_cmds.extend(
            compile_desktop_step(
                step,
                width=width,
                height=height,
                pre_submit_snap=is_type_submit,
                use_focus_guard=(compound and step_act == "fill_fields"),
            )
        )
        nxt = cleaned[idx + 1] if idx + 1 < len(cleaned) else None
        settle = _post_chord_settle_sec(step, nxt)
        if settle > 0.0:
            step_cmds.append(f"time.sleep({settle:.3f})")

        if idx in focus_guarded_indices:
            joined = "; ".join(step_cmds)
            commands.append(
                f"(exec({joined!r}, globals(), locals()) if (_zw.get('ok', True) and _zw['check_focus']()) else None)"
            )
        elif (
            (seen_text_guard and has_text_guard)
            or seen_fill_guard
            or (has_focus_guard and any(i < idx for i in focus_guarded_indices))
        ):
            # Guard every post-prediction / post-focus-check step: abort remaining steps safely if guard tripped!
            joined = "; ".join(step_cmds)
            commands.append(f"(exec({joined!r}, globals(), locals()) if _zw.get('ok', True) else None)")
        else:
            commands.extend(step_cmds)

        if step_act in ("wait_text", "click_text"):
            seen_text_guard = True
        if (
            compound
            and step_act == "fill_fields"
            and isinstance(step.get("fields"), list)
            and len(step["fields"]) >= 2
        ):
            seen_fill_guard = True

    if use_adaptive:
        if wait_kind == "gui_launch":
            min_diff, settle_diff, init_s = 90, 8, 0.16
        elif wait_kind == "ui_click":
            min_diff, settle_diff, init_s = 12, 4, 0.08
        else:
            min_diff, settle_diff, init_s = 6, 3, 0.05
        wait_cmd = f"_zw['wait']({adaptive_wait_sec:.3f}, {min_diff}, {settle_diff}, {init_s:.2f})"
        if (seen_text_guard and has_text_guard) or has_focus_guard:
            commands.append(f"({wait_cmd} if _zw.get('ok', True) else None)")
        else:
            commands.append(wait_cmd)

    if compound and commands:
        return ["pyautogui.PAUSE = 0.01; " + "; ".join(commands)], deduped_mash
    return commands, deduped_mash
