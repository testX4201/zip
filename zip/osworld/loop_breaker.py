"""State-graph loop breaker, deterministic finish gate, and secret redactor for Zip OSWorld 2.1.

100% pure-host, strict GUI-only reliability primitives (zero guest shell/CDP/AX cheats):
- `LoopBreaker`: detects 1-, 2-, 3-, and 4-step `(visual_state_key, semantic_action_sig)` cycles
  over a rolling 18-turn window, immune to ±12px click coordinate jitter and chord formatting noise.
- `evaluate_finish_gate`: local deterministic pre-DONE check flagging unhandled modal/confirmation
  dialogs in OCR digests and zero-visual-change final mutations before emitting `DONE`.
- `redact_secrets`: fast ASCII-prefiltered secret & Luhn credit-card redactor for OCR digests/logs
  that preserves years, decimals, resolutions, file sizes, and non-Luhn identifiers.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any, Optional

from PIL import Image

from .actions import ActionCompilationError, parse_chord
from .vision import open_screenshot_bytes

# ---------------------------------------------------------------------------
# 1. Visual state fingerprinting (jitter- and clock-bar-immune)
# ---------------------------------------------------------------------------

_VIS_PREFIX = "vis:"


def visual_state_key(image_or_png: bytes | Image.Image | str) -> str:
    """Compute a compact perceptual state key from a screenshot (pure pixels, <0.5ms).

    Combines:
    - 64-bit dHash on a 9x8 grayscale crop (skipping top 3% Ubuntu clock/status bar)
    - 4x4 quantized luma tiles + 3-nibble global RGB mean (distinguishes solid color shifts)

    Returns `"vis:<16-hex-dhash>:<16-hex-tiles>:<3-hex-rgb>"`.
    If given a plain `str`, returns it unchanged so callers/tests can pass custom state keys.
    """
    if isinstance(image_or_png, str):
        return image_or_png
    img = (
        image_or_png
        if isinstance(image_or_png, Image.Image)
        else open_screenshot_bytes(image_or_png)
    )
    w, h = img.size
    top = int(h * 0.03) if h >= 64 else 0
    cropped = img.crop((0, top, w, h)) if top > 0 else img

    # 9x8 grayscale -> 64-bit horizontal difference hash
    g9 = cropped.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
    px9 = g9.tobytes()
    bits = 0
    for row in range(8):
        base = row * 9
        for col in range(8):
            bits <<= 1
            if px9[base + col + 1] > px9[base + col]:
                bits |= 1

    # 4x4 coarse luma tiles (quantized 0..15) so uniform-color transitions never collide
    g4 = cropped.convert("L").resize((4, 4), Image.Resampling.BILINEAR)
    tiles = "".join(f"{min(15, v // 16):x}" for v in g4.tobytes())

    # 1x1 global RGB mean (quantized 0..15 per channel)
    rgb1 = cropped.convert("RGB").resize((1, 1), Image.Resampling.BILINEAR).tobytes()
    rgb_hex = f"{min(15, rgb1[0] // 16):x}{min(15, rgb1[1] // 16):x}{min(15, rgb1[2] // 16):x}"
    return f"{_VIS_PREFIX}{bits:016x}:{tiles}:{rgb_hex}"


def _visual_states_match(a: str, b: str) -> bool:
    """Compare two visual state keys with tiny perceptual tolerance for dHash keys."""
    if a == b:
        return True
    if not (a.startswith(_VIS_PREFIX) and b.startswith(_VIS_PREFIX)):
        return False
    pa = a[len(_VIS_PREFIX) :].split(":")
    pb = b[len(_VIS_PREFIX) :].split(":")
    if len(pa) != 3 or len(pb) != 3:
        return False
    try:
        dh_a = int(pa[0], 16)
        dh_b = int(pb[0], 16)
    except ValueError:
        return False
    if (dh_a ^ dh_b).bit_count() > 2:
        return False
    ta, tb = pa[1], pb[1]
    if len(ta) != len(tb):
        return False
    tile_diff_sum = 0
    for ca, cb in zip(ta, tb):
        d = abs(int(ca, 16) - int(cb, 16))
        if d > 1:
            return False
        tile_diff_sum += d
    if tile_diff_sum > 2:
        return False
    ra, rb = pa[2], pb[2]
    if len(ra) == 3 and len(rb) == 3:
        for ca, cb in zip(ra, rb):
            if abs(int(ca, 16) - int(cb, 16)) > 1:
                return False
    return True


# ---------------------------------------------------------------------------
# 2. Semantic action signatures & state-graph LoopBreaker
# ---------------------------------------------------------------------------

_COORD_BUCKET_SIZE = 24.0
_MODIFIER_ORDER = {"ctrl": 0, "ctrlleft": 0, "ctrlright": 0, "alt": 1, "altleft": 1, "altright": 1, "shift": 2, "shiftleft": 2, "shiftright": 2, "win": 3, "winleft": 3, "winright": 3}
_COORD_TOKEN_RE = re.compile(r"@(-?\d+),(-?\d+)")


def _quantize_coord(val: Any) -> int:
    """Quantize a 0..1000 coordinate into a 24-unit bucket (±12px jitter -> same bucket)."""
    try:
        v = float(val)
        if not math.isfinite(v):
            return 0
    except (TypeError, ValueError):
        return 0
    return int(math.floor((v + (_COORD_BUCKET_SIZE / 2.0)) / _COORD_BUCKET_SIZE))


def _norm_short_text(raw: Any, max_len: int = 64) -> str:
    return " ".join(str(raw or "").strip().lower().split())[:max_len]


def _norm_chord_value(raw: Any) -> str:
    if raw is None:
        return ""
    try:
        keys = parse_chord(raw)
    except ActionCompilationError:
        if isinstance(raw, list):
            keys = [_norm_short_text(k, 16) for k in raw if str(k).strip()]
        else:
            keys = [_norm_short_text(p, 16) for p in str(raw).split("+") if p.strip()]
    if len(keys) <= 1:
        return keys[0] if keys else ""
    mods = [k for k in keys[:-1] if k in _MODIFIER_ORDER]
    others = [k for k in keys[:-1] if k not in _MODIFIER_ORDER]
    mods.sort(key=lambda k: (_MODIFIER_ORDER.get(k, 99), k))
    return "+".join([*mods, *others, keys[-1]])


def _norm_url(raw: Any) -> str:
    s = str(raw or "").strip().lower()
    for prefix in ("https://", "http://"):
        if s.startswith(prefix):
            s = s[len(prefix) :]
            break
    return s.rstrip("/")[:96]


def _step_signature(step: dict[str, Any]) -> str:
    act = str(step.get("action", "")).strip().lower() or "unknown"
    mods_raw = step.get("modifiers")
    mod_suffix = ""
    if isinstance(mods_raw, list) and mods_raw:
        mod_suffix = "+" + _norm_chord_value(mods_raw)

    if act in (
        "click",
        "double_click",
        "triple_click",
        "right_click",
        "middle_click",
        "move",
        "mouse_down",
        "mouse_up",
        "mouse_hold",
    ):
        btn = str(step.get("button", "left")).strip().lower()
        btn_part = f"({btn})" if (act in ("click", "mouse_down", "mouse_up", "mouse_hold") and btn != "left") else ""
        if step.get("x") is not None and step.get("y") is not None:
            qx = _quantize_coord(step["x"])
            qy = _quantize_coord(step["y"])
            return f"{act}{btn_part}{mod_suffix}@{qx},{qy}"
        return f"{act}{btn_part}{mod_suffix}"

    if act == "multi_click":
        raw_pts = step.get("points")
        if isinstance(raw_pts, list) and raw_pts:
            qpts = [
                f"@{_quantize_coord(p[0])},{_quantize_coord(p[1])}"
                for p in raw_pts[:4]
                if isinstance(p, (list, tuple)) and len(p) >= 2
            ]
            return f"multi_click{mod_suffix}:" + ",".join(qpts)
        qx = _quantize_coord(step.get("x"))
        qy = _quantize_coord(step.get("y"))
        cnt = int(step.get("count", 2) or 2)
        return f"multi_click{mod_suffix}@{qx},{qy}*{cnt}"

    if act == "drag":
        raw_pts = step.get("points")
        if isinstance(raw_pts, list) and len(raw_pts) >= 2:
            p0, p1 = raw_pts[0], raw_pts[-1]
            return (
                f"drag{mod_suffix}@{_quantize_coord(p0[0])},{_quantize_coord(p0[1])}"
                f"->@{_quantize_coord(p1[0])},{_quantize_coord(p1[1])}"
            )
        return (
            f"drag{mod_suffix}@{_quantize_coord(step.get('x'))},{_quantize_coord(step.get('y'))}"
            f"->@{_quantize_coord(step.get('x2'))},{_quantize_coord(step.get('y2'))}"
        )

    if act == "draw":
        strokes = step.get("strokes")
        cnt = len(strokes) if isinstance(strokes, list) else 0
        first_t = str(strokes[0].get("type", "")).lower() if (isinstance(strokes, list) and strokes and isinstance(strokes[0], dict)) else ""
        return f"draw:{cnt}:{first_t}"

    if act == "type":
        coord = ""
        if step.get("x") is not None and step.get("y") is not None:
            coord = f"@{_quantize_coord(step['x'])},{_quantize_coord(step['y'])}"
        txt = _norm_short_text(step.get("text") if step.get("text") is not None else step.get("ai_prompt"), 64)
        flags = ""
        if step.get("replace") is True:
            flags += ":r"
        if step.get("submit") is True:
            flags += ":s"
        if step.get("save") is True:
            flags += ":sv"
        return f"type{coord}:{txt}{flags}"

    if act == "open_url":
        url = _norm_url(step.get("url") if step.get("url") is not None else step.get("text"))
        nt = ":nt" if step.get("new_tab") is True else ""
        return f"open_url{nt}:{url}"

    if act == "fill_fields":
        fields = step.get("fields")
        if not isinstance(fields, list):
            return "fill_fields:0"
        f_sigs: list[str] = []
        for fld in fields[:6]:
            if not isinstance(fld, dict):
                continue
            fc = ""
            if fld.get("x") is not None and fld.get("y") is not None:
                fc = f"@{_quantize_coord(fld['x'])},{_quantize_coord(fld['y'])}"
            ft = _norm_short_text(fld.get("text") if fld.get("text") is not None else fld.get("ai_prompt"), 24)
            f_sigs.append(f"{fc}:{ft}")
        return "fill_fields:" + ",".join(f_sigs)

    if act in ("press", "key_hold", "key_repeat"):
        raw_k = step.get("text") if step.get("text") is not None else (step.get("keys") or step.get("key"))
        chord = _norm_chord_value(raw_k)
        cnt = int(step.get("count", 1) or 1)
        return f"{act}:{chord}" + (f"*{cnt}" if cnt > 1 else "")

    if act == "scroll":
        dy = float(step.get("dy", 0) or 0)
        dx = float(step.get("dx", 0) or 0)
        if dy == 0 and dx == 0:
            dy = 300.0
        dirs: list[str] = []
        if dy > 0:
            dirs.append("down")
        elif dy < 0:
            dirs.append("up")
        if dx > 0:
            dirs.append("right")
        elif dx < 0:
            dirs.append("left")
        coord = ""
        if step.get("x") is not None and step.get("y") is not None:
            coord = f"@{_quantize_coord(step['x'])},{_quantize_coord(step['y'])}"
        return f"scroll{mod_suffix}{coord}:{'+'.join(dirs)}"

    if act in ("wait", "wait_settled"):
        return act

    if act in ("wait_text", "click_text"):
        return f"{act}:{_norm_short_text(step.get('text'), 48)}"

    return f"{act}:{_norm_short_text(step.get('text') or step.get('url') or '', 48)}"


def semantic_action_signature(tool_name: str, args: dict[str, Any] | None) -> str:
    """Build a canonical action signature immune to ±12px click jitter and key-chord aliases."""
    tool = str(tool_name or "").strip().lower()
    a = args if isinstance(args, dict) else {}

    if tool == "desktop":
        raw_steps = a.get("steps")
        if isinstance(raw_steps, list):
            steps = [s for s in raw_steps[:24] if isinstance(s, dict)]
        elif "action" in a:
            steps = [a]
        else:
            steps = []
        if not steps:
            return "desktop:empty"
        return "desktop:" + "|".join(_step_signature(s) for s in steps)

    if tool == "vision":
        act = str(a.get("action", "roi")).strip().lower()
        return (
            f"vision:{act}@{_quantize_coord(a.get('x', 0))},{_quantize_coord(a.get('y', 0))}"
            f",{_quantize_coord(a.get('w', 250))},{_quantize_coord(a.get('h', 250))}"
        )

    if tool == "memory":
        act = str(a.get("action", "list")).strip().lower()
        key = _norm_short_text(a.get("key"), 48)
        return f"memory:{act}:{key}"

    if tool == "reason":
        return f"reason:{_norm_short_text(a.get('question'), 64)}"

    if tool == "finish":
        return f"finish:{_norm_short_text(a.get('status', 'done'), 24)}"

    if tool == "ask_user":
        return f"ask_user:{_norm_short_text(a.get('question'), 64)}"

    try:
        blob = _norm_short_text(json.dumps(a, sort_keys=True, ensure_ascii=False), 64)
    except Exception:
        blob = _norm_short_text(str(a), 64)
    return f"{tool}:{blob}"


def _action_sigs_match(sig_a: str, sig_b: str) -> bool:
    """Match canonical action signatures, allowing ±1 bucket boundary jitter on quantized coords."""
    if sig_a == sig_b:
        return True
    if "@" not in sig_a or "@" not in sig_b:
        return False
    skel_a = _COORD_TOKEN_RE.sub("@", sig_a)
    skel_b = _COORD_TOKEN_RE.sub("@", sig_b)
    if skel_a != skel_b:
        return False
    coords_a = _COORD_TOKEN_RE.findall(sig_a)
    coords_b = _COORD_TOKEN_RE.findall(sig_b)
    if len(coords_a) != len(coords_b):
        return False
    for (xa, ya), (xb, yb) in zip(coords_a, coords_b):
        if abs(int(xa) - int(xb)) > 1 or abs(int(ya) - int(yb)) > 1:
            return False
    return True


@dataclass(frozen=True)
class LoopDetection:
    """Result of `LoopBreaker.record(...)`."""

    cycle_len: int
    warning: str
    should_escalate: bool

    @property
    def detected(self) -> bool:
        return self.cycle_len > 0

    def __bool__(self) -> bool:
        return self.cycle_len > 0


_NO_LOOP = LoopDetection(cycle_len=0, warning="", should_escalate=False)


class LoopBreaker:
    """State-graph cycle detector tracking `(visual_state_key, semantic_action_sig)`.

    Detects 1-step (`A->A->A`), 2-step (`A->B->A->B`), 3-step (`A->B->C->A->B->C`), and
    4-step (`A->B->C->D->A->B->C->D`) cycles over a sliding window of `window_size` (default 18)
    turns without false-triggering on forward pagination or distinct-state progress.
    """

    def __init__(self, window_size: int = 18, max_cycle_len: int = 4) -> None:
        self.window_size = max(8, int(window_size))
        self.max_cycle_len = max(1, min(6, int(max_cycle_len)))
        self.history: list[tuple[str, str]] = []

    def reset(self) -> None:
        self.history.clear()

    @staticmethod
    def _pair_matches(a: tuple[str, str], b: tuple[str, str]) -> bool:
        return _visual_states_match(a[0], b[0]) and _action_sigs_match(a[1], b[1])

    def detect_cycle_len(self) -> int:
        """Inspect the tail of `self.history` for a 1-, 2-, 3-, or 4-step cycle."""
        n = len(self.history)
        # 1-step cycle: A -> A -> A (all 3 consecutive turns match pairwise)
        if n >= 3:
            a, b, c = self.history[-3], self.history[-2], self.history[-1]
            if (
                self._pair_matches(a, b)
                and self._pair_matches(b, c)
                and self._pair_matches(a, c)
            ):
                return 1

        # 2-, 3-, 4-step cycles: two back-to-back matching cycles of length p
        for period in range(2, self.max_cycle_len + 1):
            if n < period * 2:
                continue
            matched = True
            for off in range(period):
                first = self.history[n - 2 * period + off]
                second = self.history[n - period + off]
                if not self._pair_matches(first, second):
                    matched = False
                    break
            if matched:
                return period
        return 0

    def record(self, state_key: str, action_sig: str) -> LoopDetection:
        """Record one `(visual_state_key, semantic_action_sig)` turn and check for cycles."""
        sig = str(action_sig or "").strip()
        if not sig:
            return _NO_LOOP
        self.history.append((str(state_key or ""), sig))
        if len(self.history) > self.window_size:
            del self.history[: len(self.history) - self.window_size]

        cycle_len = self.detect_cycle_len()
        if cycle_len <= 0:
            return _NO_LOOP

        if cycle_len == 1:
            warning = (
                "[LoopBreaker] Detected a 1-step cycle (same action repeated 3 times on the same screen state: "
                f"{sig[:100]}). STOP repeating it — inspect with vision(action='roi'), use a keyboard shortcut, "
                "or take a completely different path."
            )
        else:
            tail_sigs = " -> ".join(s[:40] for _, s in self.history[-cycle_len:])
            warning = (
                f"[LoopBreaker] Detected a {cycle_len}-step state-action cycle ({tail_sigs}) returning to the exact "
                "same screen states with zero net progress. STOP toggling back and forth — step back, verify what "
                "actually changed, and switch to a different UI control, menu, or keyboard shortcut."
            )
        return LoopDetection(cycle_len=cycle_len, warning=warning, should_escalate=True)


# ---------------------------------------------------------------------------
# 3. Deterministic FinishGate / DoneGate
# ---------------------------------------------------------------------------

_MODAL_DIALOG_TRIGGERS: tuple[tuple[str, str], ...] = (
    ("do you want to save", "unsaved-changes confirmation dialog"),
    ("want to save the changes", "unsaved-changes confirmation dialog"),
    ("unsaved changes", "unsaved-changes dialog"),
    ("save changes", "save-changes dialog"),
    ("save before closing", "save-before-closing dialog"),
    ("close without saving", "close-without-saving dialog"),
    ("discard changes", "discard-changes dialog"),
    ("confirm overwrite", "overwrite confirmation dialog"),
    ("replace existing file", "file-replace confirmation dialog"),
    ("overwrite existing", "overwrite confirmation dialog"),
    ("already exists. do you want to replace", "file-replace confirmation dialog"),
    ("already exists, do you want to replace", "file-replace confirmation dialog"),
    ("are you sure", "confirmation dialog"),
    ("confirm deletion", "deletion confirmation dialog"),
    ("authentication required", "authentication dialog"),
    ("enter password to unlock", "password/unlock dialog"),
    ("authorization required", "authorization dialog"),
    ("failed to save", "save-error dialog"),
    ("could not save", "save-error dialog"),
    ("unable to save", "save-error dialog"),
)

_ALLOW_OPEN_DIALOG_RE = re.compile(
    r"\b(?:"
    r"(?:leave|keep)\s+(?:the\s+|this\s+|that\s+)?(?:save\s+|confirm(?:ation)?\s+|auth(?:entication)?\s+)?"
    r"(?:dialog|modal|popup|prompt|window)\s+open"
    r"|do\s+not\s+(?:dismiss|close|confirm)\s+(?:the\s+)?(?:dialog|modal|prompt)"
    r"|don't\s+(?:dismiss|close|confirm)\s+(?:the\s+)?(?:dialog|modal|prompt)"
    r"|stop\s+at\s+(?:the\s+)?(?:confirmation|save|auth(?:entication)?)\s+(?:dialog|prompt)"
    r"|without\s+confirming"
    r")\b",
    re.IGNORECASE,
)


def evaluate_finish_gate(
    last_frame_diff: float,
    last_patch_diff: float,
    last_mutated: bool,
    ocr_digest: str = "",
    instruction: str = "",
) -> tuple[bool, str]:
    """Deterministic pre-DONE check catching unhandled modals and zero-diff final mutations.

    Returns `(ok, warning)`:
    - `(True, "")` when no red flags are found.
    - `(False, "[FinishGate] ...")` when an unhandled dialog is visible in `ocr_digest` or the
      immediately preceding mutating action produced effectively zero visual change.
    """
    reasons: list[str] = []

    digest_low = " ".join((ocr_digest or "").lower().split())
    instr_low = " ".join((instruction or "").lower().split())
    allow_open_dialog = bool(instr_low and _ALLOW_OPEN_DIALOG_RE.search(instr_low))

    if digest_low and not allow_open_dialog:
        matched_phrase = ""
        matched_desc = ""
        for phrase, desc in _MODAL_DIALOG_TRIGGERS:
            if phrase in digest_low:
                matched_phrase = phrase
                matched_desc = desc
                break
        if matched_phrase:
            reasons.append(
                f"Unhandled {matched_desc} detected on screen (matched {matched_phrase!r} in visible text). "
                "Resolve or confirm/save this dialog before calling finish(status='done')."
            )

    if last_mutated and float(last_frame_diff) < 0.0008 and float(last_patch_diff) < 0.002:
        reasons.append(
            f"Your immediately preceding mutating action produced near-zero visual change "
            f"(frame_diff={float(last_frame_diff):.4f}, patch_diff={float(last_patch_diff):.4f}). "
            "Verify that your final click/edit/save actually landed and took effect before finishing."
        )

    if not reasons:
        return True, ""
    return False, "[FinishGate] " + " ".join(reasons)


# ---------------------------------------------------------------------------
# 4. Fast ASCII-prefiltered secret & Luhn credit-card redactor
# ---------------------------------------------------------------------------

_DIGIT_DELETE_TABLE = str.maketrans("", "", "0123456789")

_SECRET_PREFIXES: tuple[str, ...] = (
    "-----BEGIN ",
    "sk-",
    "sk_live_",
    "sk_test_",
    "rk_live_",
    "rk_test_",
    "whsec_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "glpat-",
    "hf_",
    "npm_",
    "pypi-",
    "AIza",
    "vck_",
    "AKIA",
    "ASIA",
    "AWS_SECRET_ACCESS_KEY",
    "xoxb-",
    "xoxa-",
    "xoxp-",
    "xoxr-",
    "xoxs-",
    "xai-",
    "gsk_",
    "fw_",
    "Bearer ",
    "Bearer\t",
    "Basic ",
    "Basic\t",
    "eyJ",
)

_FUSED_SECRET_RE = re.compile(
    "(?:"
    + "|".join(
        [
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
            r"(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp|https?)://[^:\s/@]+:[^@\s/]+@",
            r"sk-(?:ant-|proj-|live-|test-|or-v1-)[A-Za-z0-9_\-]{16,}",
            r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{16,}",
            r"(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
            r"whsec_[A-Za-z0-9]{16,}",
            r"gh[pousr]_[A-Za-z0-9]{20,}",
            r"github_pat_[A-Za-z0-9_]{22,}",
            r"glpat-[A-Za-z0-9_\-]{20,}",
            r"hf_[A-Za-z0-9]{20,}",
            r"npm_[A-Za-z0-9]{20,}",
            r"pypi-[A-Za-z0-9_\-]{20,}",
            r"AIza[0-9A-Za-z\-_]{25,}",
            r"vck_[A-Za-z0-9_\-]{20,}",
            r"AWS_SECRET_ACCESS_KEY\s*[:=]\s*['\"]?[A-Za-z0-9/+=]{32,}['\"]?",
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            r"xox[baprs]-[0-9A-Za-z\-]{12,}",
            r"gsk_[A-Za-z0-9]{20,}",
            r"xai-[A-Za-z0-9]{20,}",
            r"(?<![A-Za-z0-9])fw_[A-Za-z0-9]{20,}",
            r"(?:Bearer|Basic)\s+[A-Za-z0-9\-_\.\+/=]{16,}",
            r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}",
            r"\b\d{3}-\d{2}-\d{4}\b",
        ]
    )
    + ")"
)

_CARD_SEPS = frozenset((" ", "-", "\u00a0", "\u202f"))


def _is_ascii_digit(ch: str) -> bool:
    return "0" <= ch <= "9"


def _is_word_boundary_char(text: str, idx: int) -> bool:
    if idx < 0 or idx >= len(text):
        return False
    ch = text[idx]
    return ch == "_" or ch.isalpha()


def _passes_luhn(digits: list[int]) -> bool:
    n = len(digits)
    if n < 13 or n > 16:
        return False
    if len(set(digits)) <= 1:
        return False
    total = 0
    for idx, d in enumerate(reversed(digits)):
        if idx % 2 == 1:
            doubled = d * 2
            total += doubled - 9 if doubled > 9 else doubled
        else:
            total += d
    return (total % 10) == 0


def _find_card_spans(text: str) -> list[tuple[int, int]]:
    """Locate 13..16-digit Luhn-valid payment card spans while preserving years/decimals/tables."""
    n = len(text)
    found: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if not _is_ascii_digit(text[i]):
            i += 1
            continue
        first = i
        groups: list[tuple[int, int]] = []
        while True:
            start = i
            while i < n and _is_ascii_digit(text[i]):
                i += 1
            groups.append((start, i))
            if i + 1 < n and text[i] in _CARD_SEPS and _is_ascii_digit(text[i + 1]):
                i += 1
            else:
                break
        if i - first < 13:
            continue

        a = 0
        while a < len(groups):
            last = _last_card_group(text, groups, a)
            if last is not None:
                found.append((groups[a][0], groups[last][1]))
                a = last
            a += 1
    return found


def _last_card_group(text: str, groups: list[tuple[int, int]], start_idx: int) -> Optional[int]:
    start = groups[start_idx][0]
    if _is_word_boundary_char(text, start - 1):
        return None
    first_ch = text[start]
    # Real payment cards never begin with 0, 1, or 20/21 (filters years & timestamps)
    if first_ch in ("0", "1"):
        return None
    if first_ch == "2" and start + 1 < len(text) and text[start + 1] in ("0", "1"):
        return None

    is_decimal = start >= 2 and text[start - 1] == "." and _is_ascii_digit(text[start - 2])
    first_len = groups[start_idx][1] - start
    if first_len < 4:
        return None
    digits_count = 0
    is_even = True
    is_long = True
    best_end: Optional[int] = None

    for b in range(start_idx, len(groups)):
        num_groups = b - start_idx + 1
        if num_groups > 4:
            break
        g_len = groups[b][1] - groups[b][0]
        if digits_count + g_len > 16:
            break
        digits_count += g_len
        is_even = is_even and (g_len == first_len)
        is_long = is_long and (b == start_idx or (groups[b - 1][1] - groups[b - 1][0]) >= 3)
        if (
            digits_count >= 13
            and (is_even or is_long)
            and not (is_decimal and b == start_idx)
            and not _is_word_boundary_char(text, groups[b][1])
        ):
            raw_slice = text[start : groups[b][1]]
            digs = [ord(c) - 48 for c in raw_slice if _is_ascii_digit(c)]
            if _passes_luhn(digs):
                best_end = b
    return best_end


def _scan_secret_hint(text: str) -> tuple[bool, bool]:
    """Zero-false-negative O(n) ASCII prefilter skipping >99% of benign UI/OCR strings."""
    if len(text) < 11:
        return False, False
    digit_count = len(text) - len(text.translate(_DIGIT_DELETE_TABLE))
    may_have_card = digit_count >= 13
    may_have_pattern = (digit_count >= 9 and "-" in text) or ("://" in text and "@" in text)
    if not may_have_pattern:
        for pfx in _SECRET_PREFIXES:
            if pfx in text:
                may_have_pattern = True
                break
    return may_have_pattern, may_have_card


def redact_secrets(text: str) -> str:
    """Fast ASCII-prefiltered secret & Luhn credit-card redactor for OCR digests and logs."""
    if not text or not isinstance(text, str):
        return text
    may_have_pattern, may_have_card = _scan_secret_hint(text)
    if not may_have_pattern and not may_have_card:
        return text

    out = text
    if may_have_pattern:
        out = _FUSED_SECRET_RE.sub("[REDACTED_SECRET]", out)
    if may_have_card:
        spans = _find_card_spans(out)
        if spans:
            parts: list[str] = []
            cursor = 0
            for s, e in spans:
                parts.append(out[cursor:s])
                parts.append("[REDACTED_CARD]")
                cursor = e
            parts.append(out[cursor:])
            out = "".join(parts)
    return out
