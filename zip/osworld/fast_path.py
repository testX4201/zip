"""Precision-first zero-LLM & hybrid fast-path classifier and text-only AI content pipeline.

Designed strictly for OSWorld 2.1 GUI-only execution:
- ZERO miscategorizations: multi-step, conditional, file/app-specific, destructive, or
  ambiguous instructions ALWAYS return `None` -> full VLM GUI loop.
- Tier A (`kind="zero_llm"`): strictly unambiguous, single-action, reversible GUI commands
  that compile directly to pure `pyautogui` steps (0 LLM calls, NEVER emits "DONE" blindly).
- Tier B (`kind="hybrid_content"`): deterministic GUI execution + ONE ultra-lean text-only
  LLM call (`reasoning_effort="none"`, no screenshots, no tool schemas) for pure single-target
  prose composition or text transformation into the active focused input.
- VLM-delegated fast fill (`generate_ai_fill_text`): lets the main VLM actor delegate long
  text generation inside `desktop(type / fill_fields)` via `ai_prompt` while compiling strictly
  to pure `pyautogui` paste in ONE `env.step()`.
"""

from __future__ import annotations

import re
from typing import Any, Callable, Optional

FAST_CONTENT_SYSTEM_PROMPT = (
    "You generate clean, ready-to-paste text for a desktop input field. "
    "Output ONLY the exact requested text — no preamble, no explanation, no surrounding quotes, "
    "and no markdown code fences unless explicitly asked for code. Be concise, accurate, and natural."
)

FAST_AI_FILL_SYSTEM_PROMPT = (
    "You write clean, ready-to-paste content for a single desktop form field, document, email body, "
    "or editor buffer. Output ONLY the exact text to paste — zero preamble, zero commentary, and no "
    "outer markdown fences unless code was explicitly requested. Follow every fact and constraint in Context."
)

# Exact canonical Tier A phrases that would otherwise collide with broad word guards
# (e.g. "all", "track", or "/" in "play/pause"). ONLY exact full-string matches are exempted.
_EXACT_SAFE_EXEMPTIONS: frozenset[str] = frozenset(
    {
        "select all",
        "highlight all",
        "play/pause",
        "next track",
        "previous track",
        "prev track",
        "skip track",
        "mute audio",
        "exit fullscreen",
    }
)

# Single-URL navigation regex (strictly one clean web URL, no trailing clauses)
_SINGLE_URL_RE = re.compile(
    r"^(?:please\s+)?(?:go\s+to|navigate\s+to|open)\s+(https?://[^\s<>'\"`]+)\s*[.!]?$",
    re.IGNORECASE,
)

# File extensions that indicate a downloadable file or local document rather than a plain web page
_URL_DOWNLOAD_EXT_RE = re.compile(
    r"\.(?:pdf|zip|tar|gz|bz2|xz|7z|rar|csv|tsv|xlsx?|ods|docx?|odt|pptx?|odp|"
    r"png|jpe?g|gif|bmp|svg|webp|mp4|mkv|avi|mov|mp3|wav|exe|deb|rpm|AppImage|sh|py|js|json|xml)(?:[?#].*)?$",
    re.IGNORECASE,
)

_ANY_URL_RE = re.compile(r"https?://[^\s<>'\"`]+", re.IGNORECASE)

# Sequencing, conditional, quantifier, and multi-step disqualifiers
_MULTI_STEP_RE = re.compile(
    r"\b(?:"
    r"and|then|after|before|if|when|while|until|unless|otherwise|else|"
    r"either|neither|both|all|every|each|except|instead|without|also|"
    r"first|second|third|finally|next\s+step|followed\s+by|as\s+well\s+as|"
    r"make\s+sure|ensure|verify|check\s+(?:if|whether|that)"
    r")\b",
    re.IGNORECASE,
)

_FROM_TO_RE = re.compile(r"\bfrom\b.+\bto\b", re.IGNORECASE)

# File paths, extensions, and email addresses
_FILE_PATH_RE = re.compile(
    r"(?:file://|(?:^|[\s'\"(])(?:~/|/(?:home|tmp|etc|usr|var|opt|root|mnt|media|srv|bin)/|\.\.?/)|[a-zA-Z]:\\|\S+/\S+)",
    re.IGNORECASE,
)

_FILE_EXT_RE = re.compile(
    r"\b[\w-]+\.(?:"
    r"txt|py|js|ts|jsx|tsx|json|csv|tsv|xlsx?|ods|docx?|odt|pptx?|odp|pdf|"
    r"png|jpe?g|gif|bmp|svg|webp|xcf|mp4|mkv|avi|mov|mp3|wav|flac|"
    r"zip|tar|gz|bz2|xz|7z|rar|html?|css|scss|md|rst|sh|bash|zsh|"
    r"conf|cfg|ini|ya?ml|xml|sql|db|sqlite|mbox|eml|blend|kicad_\w+|slvs|mscz|tex|log|env"
    r")\b",
    re.IGNORECASE,
)

_EMAIL_ADDR_RE = re.compile(r"\b[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}\b")

# OSWorld apps, OS services, and app-scoped workflow targets
_OSWORLD_APP_RE = re.compile(
    r"\b(?:"
    r"libreoffice|calc|writer|impress|gimp|vscode|vs\s*code|visual\s+studio|"
    r"thunderbird|vlc|shotcut|blender|musescore|audacity|inkscape|nautilus|"
    r"terminal|bash|shell|chrome|chromium|firefox|wps|evince|eog|docker|"
    r"git|github|gitlab|sqlite|postgres|postgresql|mysql|flask|django|jupyter|"
    r"python3?|node|npm|pip|apt|sudo|systemd|crontab|ssh|scp|curl|wget|"
    r"ubuntu|gnome|system\s+settings|control\s+center|gmail|outlook|slack|discord|notion"
    r")\b",
    re.IGNORECASE,
)

# Domain/workflow nouns that always indicate a multi-step or target-specific GUI/OSWorld task
_WORKFLOW_NOUN_RE = re.compile(
    r"\b(?:"
    r"desktop|downloads|documents|directory|folder|file|files|"
    r"spreadsheet|workbook|worksheet|cell|cells|column|columns|row|rows|formula|pivot|chart|graph|plot|"
    r"slide|slides|presentation|deck|layer|layers|canvas|image|photo|picture|video|audio|clip|"
    r"inbox|attachment|attachments|calendar|event|meeting\s+invite|"
    r"repository|repo|branch|commit|pull\s+request|package|extension|plugin|"
    r"bookmark|bookmarks|history|cookie|cookies|cache|profile|proxy|vpn|firewall|"
    r"permission|permissions|database|table|query|script|program|function|class|module|"
    r"bug|error|test|tests|form|forms|checkbox|dropdown|"
    r"setting|settings|preference|preferences|wallpaper|theme|shortcut|hotkey|account|password"
    r")\b",
    re.IGNORECASE,
)

# Destructive, mutating, send/submit, or complex workflow verbs (NEVER auto-run in fast path!)
_UNSAFE_VERB_RE = re.compile(
    r"\b(?:"
    r"delete|remove|erase|trash|clear|wipe|destroy|kill|terminate|"
    r"shutdown|shut\s+down|reboot|restart|power\s+off|logout|log\s+out|lock|"
    r"close|quit|exit|send|submit|publish|post|pay|buy|purchase|order|checkout|transfer|"
    r"attach|upload|download|install|uninstall|configure|export|import|convert|"
    r"compress|extract|unzip|rename|move|save|overwrite|replace\s+all|"
    r"book|reserve|schedule|enroll|register|login|log\s+in|sign\s+in|sign\s+up|"
    r"create|edit|modify|update|change|set\s+up|setup|debug|refactor|compile|build|"
    r"execute|run|inspect|analyze|compare|calculate|compute|sort|filter|"
    r"crop|rotate|resize|watermark|trim|split|merge|concat|fill|click|double[- ]click|right[- ]click|drag"
    r")\b",
    re.IGNORECASE,
)


def _normalize_command(raw: str) -> str:
    """Normalize whitespace, optional polite 'please' prefix, and single trailing '.' or '!'."""
    s = re.sub(r"\s+", " ", raw.strip())
    s = re.sub(r"^please\s+", "", s, flags=re.IGNORECASE)
    if s.endswith(".") or s.endswith("!"):
        s = s[:-1].strip()
    return s.lower()


def _extract_single_safe_url(raw: str) -> Optional[str]:
    """Return a clean web URL ONLY when the entire instruction is a single-step navigation."""
    s = re.sub(r"\s+", " ", raw.strip())
    m = _SINGLE_URL_RE.match(s)
    if not m:
        return None
    url = m.group(1).rstrip(".,;)")
    if not url or len(url) > 2048:
        return None
    # Reject download/document URLs or embedded whitespace/control chars
    if _URL_DOWNLOAD_EXT_RE.search(url):
        return None
    # Require a plausible host after http(s):// without embedded credentials
    host_part = re.sub(r"^https?://", "", url, flags=re.IGNORECASE).split("/", 1)[0]
    if not host_part or "@" in host_part:
        return None
    if "." not in host_part and not re.match(r"^localhost(?::\d+)?$", host_part, re.IGNORECASE):
        return None
    return url


def is_safe_fast_candidate(instruction: str) -> bool:
    """Deterministic Zero-Miscategorization Guard.

    Returns True ONLY if `instruction` is a short, single-sentence, non-destructive,
    non-conditional, app/file-agnostic candidate safe to consider for Tier A or Tier B.
    Any complex OSWorld multi-step workflow, file path, named app, conditional, or
    destructive/send/save action returns False immediately.
    """
    if not isinstance(instruction, str):
        return False
    raw = instruction.strip()
    if not raw or len(raw) > 220:
        return False
    if "\n" in raw or "\r" in raw or "\t" in raw:
        return False
    # Questions are never blind fast-path commands
    if "?" in raw:
        return False

    norm = _normalize_command(raw)
    if norm in _EXACT_SAFE_EXEMPTIONS:
        return True

    # Explicit single-step web URL navigation (e.g. "go to https://example.com")
    if _extract_single_safe_url(raw) is not None:
        return True

    # If the prompt contains a URL alongside other words/tasks, reject immediately
    if _ANY_URL_RE.search(raw):
        return False

    # Reject multi-sentence / multi-clause delimiters
    if ";" in raw:
        return False
    # Strip a single trailing period/exclamation before checking internal sentence breaks
    body = raw[:-1].strip() if raw.endswith((".", "!")) else raw
    if re.search(r"[.!]\s+\S", body):
        return False
    if len(body.split()) > 32:
        return False

    # Reject sequencing, conditional, quantifier, and range clauses
    if _MULTI_STEP_RE.search(body):
        return False
    if _FROM_TO_RE.search(body):
        return False

    # Reject file paths, file extensions, email addresses, named apps, workflow nouns, unsafe verbs
    if _FILE_PATH_RE.search(body):
        return False
    if _FILE_EXT_RE.search(body):
        return False
    if _EMAIL_ADDR_RE.search(body):
        return False
    if _OSWORLD_APP_RE.search(body):
        return False
    if _WORKFLOW_NOUN_RE.search(body):
        return False
    if _UNSAFE_VERB_RE.search(body):
        return False

    return True


# ---------------------------------------------------------------------------
# Tier A: Pure Zero-LLM Deterministic Reversible GUI Shortcuts
# ---------------------------------------------------------------------------

_TIER_A_EXACT: dict[str, tuple[str, str, list[dict[str, Any]]]] = {
    # Scroll & pagination
    "scroll down": ("scroll", "Scroll down", [{"action": "scroll", "dy": 450}]),
    "scroll down a bit": ("scroll", "Scroll down slightly", [{"action": "scroll", "dy": 270}]),
    "scroll down slightly": ("scroll", "Scroll down slightly", [{"action": "scroll", "dy": 270}]),
    "scroll down more": ("scroll", "Scroll down further", [{"action": "scroll", "dy": 900}]),
    "scroll down a lot": ("scroll", "Scroll down further", [{"action": "scroll", "dy": 900}]),
    "scroll up": ("scroll", "Scroll up", [{"action": "scroll", "dy": -450}]),
    "scroll up a bit": ("scroll", "Scroll up slightly", [{"action": "scroll", "dy": -270}]),
    "scroll up slightly": ("scroll", "Scroll up slightly", [{"action": "scroll", "dy": -270}]),
    "scroll up more": ("scroll", "Scroll up further", [{"action": "scroll", "dy": -900}]),
    "scroll up a lot": ("scroll", "Scroll up further", [{"action": "scroll", "dy": -900}]),
    "scroll left": ("scroll", "Scroll left", [{"action": "scroll", "dx": -270}]),
    "scroll right": ("scroll", "Scroll right", [{"action": "scroll", "dx": 270}]),
    "page down": ("scroll", "Page down", [{"action": "press", "text": "pagedown"}]),
    "next page": ("scroll", "Page down", [{"action": "press", "text": "pagedown"}]),
    "page up": ("scroll", "Page up", [{"action": "press", "text": "pageup"}]),
    "previous page": ("scroll", "Page up", [{"action": "press", "text": "pageup"}]),
    # Zoom
    "zoom in": ("zoom", "Zoom in", [{"action": "press", "text": "ctrl++"}]),
    "zoom out": ("zoom", "Zoom out", [{"action": "press", "text": "ctrl+-"}]),
    "reset zoom": ("zoom", "Reset zoom", [{"action": "press", "text": "ctrl+0"}]),
    "default zoom": ("zoom", "Reset zoom", [{"action": "press", "text": "ctrl+0"}]),
    "actual size": ("zoom", "Reset zoom", [{"action": "press", "text": "ctrl+0"}]),
    # Browser & navigation
    "go back": ("browser", "Go back", [{"action": "press", "text": "alt+left"}]),
    "navigate back": ("browser", "Go back", [{"action": "press", "text": "alt+left"}]),
    "browser back": ("browser", "Go back", [{"action": "press", "text": "alt+left"}]),
    "go forward": ("browser", "Go forward", [{"action": "press", "text": "alt+right"}]),
    "navigate forward": ("browser", "Go forward", [{"action": "press", "text": "alt+right"}]),
    "browser forward": ("browser", "Go forward", [{"action": "press", "text": "alt+right"}]),
    "reload": ("browser", "Reload page", [{"action": "press", "text": "ctrl+r"}]),
    "reload page": ("browser", "Reload page", [{"action": "press", "text": "ctrl+r"}]),
    "reload the page": ("browser", "Reload page", [{"action": "press", "text": "ctrl+r"}]),
    "refresh": ("browser", "Refresh page", [{"action": "press", "text": "ctrl+r"}]),
    "refresh page": ("browser", "Refresh page", [{"action": "press", "text": "ctrl+r"}]),
    "refresh the page": ("browser", "Refresh page", [{"action": "press", "text": "ctrl+r"}]),
    "hard reload": ("browser", "Hard reload page", [{"action": "press", "text": "ctrl+shift+r"}]),
    "hard refresh": ("browser", "Hard refresh page", [{"action": "press", "text": "ctrl+shift+r"}]),
    "new tab": ("browser", "Open new tab", [{"action": "press", "text": "ctrl+t"}]),
    "open new tab": ("browser", "Open new tab", [{"action": "press", "text": "ctrl+t"}]),
    "open a new tab": ("browser", "Open new tab", [{"action": "press", "text": "ctrl+t"}]),
    "reopen closed tab": ("browser", "Reopen closed tab", [{"action": "press", "text": "ctrl+shift+t"}]),
    "reopen last tab": ("browser", "Reopen closed tab", [{"action": "press", "text": "ctrl+shift+t"}]),
    "reopen the last closed tab": ("browser", "Reopen closed tab", [{"action": "press", "text": "ctrl+shift+t"}]),
    "next tab": ("browser", "Switch to next tab", [{"action": "press", "text": "ctrl+tab"}]),
    "switch to next tab": ("browser", "Switch to next tab", [{"action": "press", "text": "ctrl+tab"}]),
    "switch to the next tab": ("browser", "Switch to next tab", [{"action": "press", "text": "ctrl+tab"}]),
    "previous tab": ("browser", "Switch to previous tab", [{"action": "press", "text": "ctrl+shift+tab"}]),
    "prev tab": ("browser", "Switch to previous tab", [{"action": "press", "text": "ctrl+shift+tab"}]),
    "switch to previous tab": ("browser", "Switch to previous tab", [{"action": "press", "text": "ctrl+shift+tab"}]),
    "switch to the previous tab": ("browser", "Switch to previous tab", [{"action": "press", "text": "ctrl+shift+tab"}]),
    "focus address bar": ("browser", "Focus address bar", [{"action": "press", "text": "ctrl+l"}]),
    "focus the address bar": ("browser", "Focus address bar", [{"action": "press", "text": "ctrl+l"}]),
    "focus url bar": ("browser", "Focus address bar", [{"action": "press", "text": "ctrl+l"}]),
    # Reversible clipboard & edit shortcuts
    "undo": ("clipboard", "Undo", [{"action": "press", "text": "ctrl+z"}]),
    "undo that": ("clipboard", "Undo", [{"action": "press", "text": "ctrl+z"}]),
    "undo last action": ("clipboard", "Undo", [{"action": "press", "text": "ctrl+z"}]),
    "redo": ("clipboard", "Redo", [{"action": "press", "text": "ctrl+shift+z"}]),
    "redo that": ("clipboard", "Redo", [{"action": "press", "text": "ctrl+shift+z"}]),
    "copy": ("clipboard", "Copy selection", [{"action": "press", "text": "ctrl+c"}]),
    "copy that": ("clipboard", "Copy selection", [{"action": "press", "text": "ctrl+c"}]),
    "copy selection": ("clipboard", "Copy selection", [{"action": "press", "text": "ctrl+c"}]),
    "copy selected text": ("clipboard", "Copy selection", [{"action": "press", "text": "ctrl+c"}]),
    "paste": ("clipboard", "Paste clipboard", [{"action": "press", "text": "ctrl+v"}]),
    "paste here": ("clipboard", "Paste clipboard", [{"action": "press", "text": "ctrl+v"}]),
    "paste clipboard": ("clipboard", "Paste clipboard", [{"action": "press", "text": "ctrl+v"}]),
    "select all": ("clipboard", "Select all", [{"action": "press", "text": "ctrl+a"}]),
    "highlight all": ("clipboard", "Select all", [{"action": "press", "text": "ctrl+a"}]),
    # Media & volume
    "play": ("media", "Toggle media playback", [{"action": "press", "text": "playpause"}]),
    "pause": ("media", "Toggle media playback", [{"action": "press", "text": "playpause"}]),
    "play pause": ("media", "Toggle media playback", [{"action": "press", "text": "playpause"}]),
    "play/pause": ("media", "Toggle media playback", [{"action": "press", "text": "playpause"}]),
    "toggle playback": ("media", "Toggle media playback", [{"action": "press", "text": "playpause"}]),
    "next track": ("media", "Next media track", [{"action": "press", "text": "nexttrack"}]),
    "next song": ("media", "Next media track", [{"action": "press", "text": "nexttrack"}]),
    "skip track": ("media", "Next media track", [{"action": "press", "text": "nexttrack"}]),
    "skip song": ("media", "Next media track", [{"action": "press", "text": "nexttrack"}]),
    "previous track": ("media", "Previous media track", [{"action": "press", "text": "prevtrack"}]),
    "prev track": ("media", "Previous media track", [{"action": "press", "text": "prevtrack"}]),
    "previous song": ("media", "Previous media track", [{"action": "press", "text": "prevtrack"}]),
    "volume up": ("media", "Volume up", [{"action": "press", "text": "volumeup", "count": 2}]),
    "increase volume": ("media", "Volume up", [{"action": "press", "text": "volumeup", "count": 2}]),
    "turn up volume": ("media", "Volume up", [{"action": "press", "text": "volumeup", "count": 2}]),
    "turn up the volume": ("media", "Volume up", [{"action": "press", "text": "volumeup", "count": 2}]),
    "volume down": ("media", "Volume down", [{"action": "press", "text": "volumedown", "count": 2}]),
    "decrease volume": ("media", "Volume down", [{"action": "press", "text": "volumedown", "count": 2}]),
    "turn down volume": ("media", "Volume down", [{"action": "press", "text": "volumedown", "count": 2}]),
    "turn down the volume": ("media", "Volume down", [{"action": "press", "text": "volumedown", "count": 2}]),
    "mute": ("media", "Toggle mute", [{"action": "press", "text": "volumemute"}]),
    "mute audio": ("media", "Toggle mute", [{"action": "press", "text": "volumemute"}]),
    "mute volume": ("media", "Toggle mute", [{"action": "press", "text": "volumemute"}]),
    "unmute": ("media", "Toggle mute", [{"action": "press", "text": "volumemute"}]),
    "toggle mute": ("media", "Toggle mute", [{"action": "press", "text": "volumemute"}]),
    # Window snap & switching (reversible Ubuntu GNOME shortcuts)
    "maximize": ("window", "Maximize window", [{"action": "press", "text": "alt+f10"}]),
    "maximize window": ("window", "Maximize window", [{"action": "press", "text": "alt+f10"}]),
    "maximize the window": ("window", "Maximize window", [{"action": "press", "text": "alt+f10"}]),
    "minimize": ("window", "Minimize window", [{"action": "press", "text": "win+h"}]),
    "minimize window": ("window", "Minimize window", [{"action": "press", "text": "win+h"}]),
    "minimize the window": ("window", "Minimize window", [{"action": "press", "text": "win+h"}]),
    "snap left": ("window", "Snap window left", [{"action": "press", "text": "win+left"}]),
    "snap window left": ("window", "Snap window left", [{"action": "press", "text": "win+left"}]),
    "tile left": ("window", "Snap window left", [{"action": "press", "text": "win+left"}]),
    "tile window left": ("window", "Snap window left", [{"action": "press", "text": "win+left"}]),
    "snap right": ("window", "Snap window right", [{"action": "press", "text": "win+right"}]),
    "snap window right": ("window", "Snap window right", [{"action": "press", "text": "win+right"}]),
    "tile right": ("window", "Snap window right", [{"action": "press", "text": "win+right"}]),
    "tile window right": ("window", "Snap window right", [{"action": "press", "text": "win+right"}]),
    "switch window": ("window", "Switch window", [{"action": "press", "text": "alt+tab"}]),
    "next window": ("window", "Switch window", [{"action": "press", "text": "alt+tab"}]),
    "fullscreen": ("window", "Toggle fullscreen", [{"action": "press", "text": "f11"}]),
    "toggle fullscreen": ("window", "Toggle fullscreen", [{"action": "press", "text": "f11"}]),
    "enter fullscreen": ("window", "Toggle fullscreen", [{"action": "press", "text": "f11"}]),
    "exit fullscreen": ("window", "Toggle fullscreen", [{"action": "press", "text": "f11"}]),
}


# ---------------------------------------------------------------------------
# Tier B: Pure Single-Target Hybrid Fast AI Content Patterns
# ---------------------------------------------------------------------------

_IN_PLACE_CUE_RE = re.compile(
    r"\b(?:here|in\s+this\s+(?:box|field|input|editor|text\s*box)|"
    r"in\s+the\s+(?:current|active)\s+(?:box|field|input|editor)|at\s+the\s+cursor)\b",
    re.IGNORECASE,
)

# Reject code/data/long-form/recipient-addressed/app-targeted phrasing in Tier B
_TIER_B_FORBIDDEN_WORDS_RE = re.compile(
    r"\b(?:code|json|yaml|xml|html|css|markdown|regex|algorithm|equation|proof|essay|report|paper)\b",
    re.IGNORECASE,
)
_TIER_B_RECIPIENT_RE = re.compile(
    r"(?:\bto\s+[A-Z][a-z]+|\bto\s+(?:my|the)\s+(?:boss|manager|professor|teacher|instructor|colleague|client|team|group|hr|support|admin|sender|author)\b)"
)
_TIER_B_EXTERNAL_APP_RE = re.compile(r"\b(?:in|on|using|via|inside|within)\s+[A-Z][a-zA-Z0-9._-]+")

_COMPOSE_ACTIVE_RE = re.compile(
    r"^(?:please\s+)?(?P<verb>write|draft|compose|generate|type)\s+"
    r"(?:a|an|one)?\s*"
    r"(?:(?:short|brief|quick|concise|polite|friendly|formal|casual|professional|simple|warm|kind)\s+)*"
    r"(?P<noun>reply|response|message|note|paragraph|sentence|bio|greeting|apology|"
    r"thank[- ]you(?:\s+(?:note|message|reply))?|"
    r"email\s+(?:draft|body|reply)|"
    r"out[- ]of[- ]office(?:\s+(?:message|reply))?|"
    r"status\s+update|haiku|poem|caption|blurb|introduction|intro|comment)\b"
    r"(?P<rest>.*)$",
    re.IGNORECASE,
)

_TRANSFORM_INLINE_RE = re.compile(
    r"^(?:please\s+)?(?P<op>"
    r"fix\s+(?:the\s+)?grammar|proofread|polish|"
    r"rewrite(?:\s+(?:more\s+)?(?:formally|casually|professionally|concisely|politely|clearly))?|"
    r"shorten|condense|expand|"
    r"make\s+(?:more\s+)?(?:formal|casual|concise|polite|professional)|"
    r"translate\s+to\s+[a-zA-Z]+"
    r")\s*:\s*(?P<payload>.+)$",
    re.IGNORECASE,
)

_TRANSFORM_SELECTION_RE = re.compile(
    r"^(?:please\s+)?(?P<op>"
    r"fix\s+(?:the\s+)?grammar(?:\s+of)?|proofread|polish|"
    r"rewrite(?:\s+(?:more\s+)?(?:formally|casually|professionally|concisely|politely|clearly))?|"
    r"shorten|condense|expand|"
    r"make|translate"
    r")\s+(?:the\s+)?(?P<target>selection|selected\s+text|clipboard|my\s+clipboard|this(?:\s+text)?)"
    r"(?P<tail>(?:\s+(?:more\s+)?(?:formally|casually|professionally|concisely|politely|clearly|"
    r"formal|casual|concise|polite|professional|to\s+[a-zA-Z]+))?)\s*[.!]?$",
    re.IGNORECASE,
)


def classify_fast_path(instruction: str) -> Optional[dict[str, Any]]:
    """Classify an instruction into Tier A (`zero_llm`), Tier B (`hybrid_content`), or `None`.

    Precision-first contract: ANY multi-step, conditional, ambiguous, destructive, or
    OSWorld-style task returns `None` so the full VLM GUI agent handles it with full vision.
    """
    if not is_safe_fast_candidate(instruction):
        return None

    raw = re.sub(r"\s+", " ", instruction.strip())

    # 1. Tier A: Single-URL navigation ("go to https://...")
    single_url = _extract_single_safe_url(raw)
    if single_url is not None:
        return {
            "kind": "zero_llm",
            "category": "browser",
            "description": f"Navigate to {single_url}",
            "steps": [{"action": "open_url", "url": single_url}],
            "confirm_next_obs": True,
        }

    # 2. Tier A: Exact unambiguous reversible GUI shortcut
    norm = _normalize_command(raw)
    if norm in _TIER_A_EXACT:
        category, description, steps = _TIER_A_EXACT[norm]
        return {
            "kind": "zero_llm",
            "category": category,
            "description": description,
            "steps": [dict(s) for s in steps],
            "confirm_next_obs": True,
        }

    # 3. Tier B: Inline text transformation ("fix grammar: She dont like apples")
    m_inline = _TRANSFORM_INLINE_RE.match(raw)
    if m_inline:
        op = m_inline.group("op").strip()
        payload = m_inline.group("payload").strip()
        if payload and len(payload) <= 180:
            return {
                "kind": "hybrid_content",
                "mode": "transform_inline",
                "transform": op.lower(),
                "description": f"Transform text ({op.lower()})",
                "prompt": f"{op}: {payload}",
                "inline_text": payload,
                "requires_source_text": False,
                "replace_selection": False,
                "confirm_next_obs": True,
            }

    # 4. Tier B: Selection / clipboard transformation ("fix grammar of the selected text")
    m_sel = _TRANSFORM_SELECTION_RE.match(raw)
    if m_sel:
        op = m_sel.group("op").strip().lower()
        target = m_sel.group("target").strip().lower()
        tail = (m_sel.group("tail") or "").strip().lower()
        # Require a qualifier for bare "make" / "translate"
        if op == "make" and not tail:
            return None
        if op == "translate" and not tail.startswith("to "):
            return None
        transform_label = f"{op} {tail}".strip() if tail else op
        return {
            "kind": "hybrid_content",
            "mode": "transform_selection",
            "transform": transform_label,
            "target": "clipboard" if "clipboard" in target else "selection",
            "description": f"Transform {target} ({transform_label})",
            "prompt": raw,
            "requires_source_text": True,
            "replace_selection": "clipboard" not in target,
            "confirm_next_obs": True,
        }

    # 5. Tier B: Pure single-target active-input composition
    m_comp = _COMPOSE_ACTIVE_RE.match(raw)
    if m_comp:
        if (
            _TIER_B_FORBIDDEN_WORDS_RE.search(raw)
            or _TIER_B_RECIPIENT_RE.search(raw)
            or _TIER_B_EXTERNAL_APP_RE.search(raw)
        ):
            return None
        verb = m_comp.group("verb").lower()
        has_in_place = bool(_IN_PLACE_CUE_RE.search(raw))
        # Require explicit in-place focus cue ("here", "in this box", etc.) OR pure draft/compose verb
        if not has_in_place and verb not in ("draft", "compose"):
            return None
        return {
            "kind": "hybrid_content",
            "mode": "compose_active",
            "description": "Draft content into active input",
            "prompt": raw,
            "requires_source_text": False,
            "replace_selection": False,
            "confirm_next_obs": True,
        }

    return None


def _strip_outer_fences(text: str) -> str:
    """Strip a single wrapping markdown code fence if the model accidentally added one."""
    s = text.strip()
    if s.startswith("```") and s.endswith("```"):
        lines = s.splitlines()
        if len(lines) >= 3 and lines[0].startswith("```") and lines[-1].strip() == "```":
            return "\n".join(lines[1:-1]).strip()
    return s


def generate_fast_content(
    plan: dict[str, Any],
    client_fn: Callable[[dict[str, Any]], dict[str, Any]],
    model: str,
    *,
    source_text: Optional[str] = None,
    max_tokens: int = 768,
) -> str:
    """Run ONE lean text-only LLM call (reasoning_effort='none', 0 images, 0 tools).

    Produces clean, ready-to-paste text for deterministic GUI pasting via `_compile_type_text`.
    """
    if not isinstance(plan, dict) or plan.get("kind") != "hybrid_content":
        raise ValueError("plan must be a valid hybrid_content dict from classify_fast_path")
    mode = str(plan.get("mode") or "")
    if plan.get("requires_source_text"):
        src = (source_text or "").strip()
        if not src:
            raise ValueError("source_text is required for selection/clipboard transform plans")
        user_prompt = (
            f"Task: {plan.get('transform') or plan.get('prompt')}\n"
            f"Text to transform:\n{src[:8000]}"
        )
    elif mode == "transform_inline":
        user_prompt = (
            f"Task: {plan.get('transform')}\n"
            f"Text to transform:\n{str(plan.get('inline_text') or '')[:4000]}"
        )
    else:
        user_prompt = str(plan.get("prompt") or "").strip()[:2000]
        if not user_prompt:
            raise ValueError("hybrid_content plan is missing a prompt")

    body: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": FAST_CONTENT_SYSTEM_PROMPT},
            {"role": "user", "content": user_prompt},
        ],
        "max_tokens": max(64, min(2048, int(max_tokens))),
        "reasoning_effort": "none",
        "stream": False,
    }
    resp = client_fn(body)
    msg = (resp.get("choices") or [{}])[0].get("message") or {}
    raw_out = msg.get("content")
    if not isinstance(raw_out, str) or not raw_out.strip():
        raise ValueError("Fast content generation returned empty text")
    cleaned = _strip_outer_fences(raw_out)
    if not cleaned:
        raise ValueError("Fast content generation returned blank text after cleanup")
    return cleaned[:12000]


def generate_ai_fill_text(
    ai_prompt: str,
    client_fn: Callable[[dict[str, Any]], dict[str, Any]],
    model: str,
    *,
    context: str = "",
    max_tokens: int = 1024,
) -> str:
    """Resolve an `ai_prompt` field inside `desktop(type / fill_fields)` via ONE fast text-only call.

    Uses `reasoning_effort="none"`, ZERO images, and ZERO tool schemas (~350ms), returning
    clean text ready for strict GUI-only `pyautogui` clipboard paste.
    """
    prompt_clean = str(ai_prompt or "").strip()
    if not prompt_clean:
        raise ValueError("ai_prompt must be a non-empty string")
    user_parts = []
    if context and context.strip():
        user_parts.append(f"Context:\n{context.strip()[:2000]}")
    user_parts.append(f"Content to write:\n{prompt_clean[:2000]}")
    body: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": FAST_AI_FILL_SYSTEM_PROMPT},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ],
        "max_tokens": max(64, min(4096, int(max_tokens))),
        "reasoning_effort": "none",
        "stream": False,
    }
    resp = client_fn(body)
    msg = (resp.get("choices") or [{}])[0].get("message") or {}
    raw_out = msg.get("content")
    if not isinstance(raw_out, str) or not raw_out.strip():
        raise ValueError("ai_prompt generation returned empty text")
    cleaned = _strip_outer_fences(raw_out)
    if not cleaned:
        raise ValueError("ai_prompt generation returned blank text after cleanup")
    return cleaned[:12000]


def build_fast_content_steps(plan: dict[str, Any], generated_text: str) -> list[dict[str, Any]]:
    """Build deterministic strict GUI-only steps to paste generated content into the focused input."""
    if not isinstance(generated_text, str) or not generated_text:
        raise ValueError("generated_text must be a non-empty string")
    step: dict[str, Any] = {"action": "type", "text": generated_text}
    if plan.get("replace_all") is True:
        step["replace"] = True
    return [step]
