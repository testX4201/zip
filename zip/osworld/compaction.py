"""Long-horizon image pruning and trajectory compaction for OSWorld 2.1 (100-500 steps).

Preserves Fireworks/DeepSeek prefix caching on messages[0..1], keeps tool_call/tool
pairs strictly intact, retains the persistent memory ledger, and caps active screenshots
so multi-hundred-step trajectories never overflow context or suffer goal amnesia.
"""

from __future__ import annotations

import json
from typing import Any, Callable, Optional

from .vision import ROI_NOTE_PREFIX, SCREEN_NOTE

OCR_DIGEST_HEADER = "[Earlier screen text (host OCR)]"


def count_active_images(messages: list[dict[str, Any]]) -> int:
    total = 0
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, list):
            total += sum(1 for p in content if isinstance(p, dict) and p.get("type") == "image_url")
    return total


def prune_old_images(
    messages: list[dict[str, Any]],
    *,
    keep_full: int = 4,
    max_images: int = 10,
    trigger_images: Optional[int] = None,
    digest_fn: Optional[Callable[[dict[str, Any]], str]] = None,
) -> int:
    """Strip base64 images from older visual messages while keeping recent screenshots & active ROIs.

    Supports hysteresis batch pruning via `trigger_images`: when provided, pruning is skipped
    completely until active image count exceeds `trigger_images`, then prunes in ONE batch down to
    `keep_full` so consecutive turns keep prefix KV caches warm without mutating older messages.

    When `digest_fn(msg)` returns non-empty host OCR text for a pruned screenshot, preserves it as
    an `[Earlier screen text (host OCR)]` block so older terminals, emails, and PDF pages never vanish.

    Returns the number of image blocks removed.
    """
    if trigger_images is not None and count_active_images(messages) <= int(trigger_images):
        return 0

    eff_keep = max(1, int(keep_full))
    newest_img_count = 0
    for msg in reversed(messages):
        content = msg.get("content")
        if isinstance(content, list):
            cnt = sum(1 for p in content if isinstance(p, dict) and p.get("type") == "image_url")
            if cnt > 0:
                newest_img_count = cnt
                has_roi = any(
                    isinstance(p, dict)
                    and isinstance(p.get("text"), str)
                    and ROI_NOTE_PREFIX in p["text"]
                    for p in content
                )
                if has_roi:
                    eff_keep = max(eff_keep, 3)
                break

    seen_msgs = 0
    seen_imgs = 0
    cap_imgs = max(max_images, newest_img_count)
    removed = 0

    for idx in range(len(messages) - 1, -1, -1):
        msg = messages[idx]
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        cnt = sum(1 for p in content if isinstance(p, dict) and p.get("type") == "image_url")
        if cnt == 0:
            continue
        seen_msgs += 1
        if seen_msgs <= eff_keep and seen_imgs + cnt <= cap_imgs:
            seen_imgs += cnt
            continue
        kept_parts = [p for p in content if not (isinstance(p, dict) and p.get("type") == "image_url")]
        removed += cnt

        digest_text = ""
        if callable(digest_fn):
            try:
                digest_text = str(digest_fn(msg) or "").strip()
            except Exception:
                digest_text = ""

        # NEVER overwrite messages[1] (original task instruction) or any message carrying real
        # instruction/user/macro/stagnation text! Only replace pure boilerplate image-caption parts.
        if idx <= 1:
            if not kept_parts:
                kept_parts = [{"type": "text", "text": "[initial screenshot omitted]"}]
            if digest_text:
                kept_parts.append({"type": "text", "text": f"{OCR_DIGEST_HEADER}\n{digest_text}"})
            msg["content"] = kept_parts
            continue
        only_boilerplate = not kept_parts or (
            len(kept_parts) == 1
            and isinstance(kept_parts[0], dict)
            and isinstance(kept_parts[0].get("text"), str)
            and (
                kept_parts[0]["text"].strip() == SCREEN_NOTE
                or kept_parts[0]["text"].strip().startswith(ROI_NOTE_PREFIX)
            )
        )
        if only_boilerplate:
            if digest_text:
                msg["content"] = [{"type": "text", "text": f"{OCR_DIGEST_HEADER}\n{digest_text}"}]
            else:
                msg["content"] = [{"type": "text", "text": "[earlier screenshot omitted]"}]
        else:
            if digest_text:
                kept_parts.append({"type": "text", "text": f"{OCR_DIGEST_HEADER}\n{digest_text}"})
            msg["content"] = kept_parts

    return removed


def _summarize_message(msg: dict[str, Any]) -> str:
    role = msg.get("role", "")
    if role == "assistant":
        tcs = msg.get("tool_calls") or []
        parts: list[str] = []
        txt = (msg.get("content") or "").strip()
        if txt:
            parts.append(txt[:420].replace("\n", " "))
        for tc in tcs:
            fn = tc.get("function") or {}
            name = fn.get("name", "?")
            raw_args = fn.get("arguments", "")
            try:
                args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
            except Exception:
                args = {}
            if name == "desktop" and isinstance(args, dict):
                note = str(args.get("note") or "").strip()
                observed = str(args.get("current_screen_facts") or args.get("observed") or "").strip()
                steps = args.get("steps") or []
                acts = []
                for s in steps[:6]:
                    if not isinstance(s, dict):
                        continue
                    a = s.get("action", "?")
                    if a in ("click", "double_click", "right_click", "move") and s.get("x") is not None:
                        acts.append(f"{a}({s.get('x')},{s.get('y')})")
                    elif a == "type":
                        acts.append(f"type({str(s.get('text', ''))[:40]!r})")
                    elif a == "press":
                        acts.append(f"press({s.get('text') or s.get('keys')})")
                    elif a == "drag":
                        acts.append(f"drag({s.get('x')},{s.get('y')}->{s.get('x2')},{s.get('y2')})")
                    else:
                        acts.append(str(a))
                desc = ", ".join(acts)
                if note:
                    desc = f"{note} [{desc}]"
                if observed:
                    parts.append(f"SEEN: {observed[:850].replace(chr(10), ' ')}")
                parts.append(f"desktop: {desc}")
            elif name == "vision" and isinstance(args, dict):
                parts.append(
                    f"vision(roi {args.get('x')},{args.get('y')} {args.get('w')}x{args.get('h')})"
                )
            elif name == "memory" and isinstance(args, dict):
                parts.append(f"memory({args.get('action')} {args.get('key', '')}={str(args.get('value', ''))[:120]})")
            elif name == "reason" and isinstance(args, dict):
                parts.append(f"reason({str(args.get('question', ''))[:100]})")
            elif name == "ask_user" and isinstance(args, dict):
                parts.append(f"ask_user({str(args.get('question', ''))[:100]})")
            elif name == "finish" and isinstance(args, dict):
                parts.append(f"finish({args.get('status')})")
            else:
                parts.append(f"{name}(...)")
        return "ACT: " + " | ".join(parts) if parts else ""

    if role == "tool":
        txt = str(msg.get("content") or "").strip().replace("\n", " ")
        if "ERROR" in txt or "Loop guard" in txt or "Stagnation" in txt:
            return "ERR/WARN: " + txt[:260]
        if len(txt) > 160 and ("Saved memory" not in txt and "Dispatched" not in txt):
            return "TOOL: " + txt[:420]
        return "OBS: " + txt[:140]

    if role == "user":
        content = msg.get("content")
        if isinstance(content, str):
            txt = content.strip().replace("\n", " ")
        elif isinstance(content, list):
            txt = " ".join(
                str(p.get("text", "")).strip()
                for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            ).replace("\n", " ")
        else:
            txt = ""
        if not txt or txt == "[earlier screenshot omitted]" or txt == SCREEN_NOTE:
            return ""
        if OCR_DIGEST_HEADER in txt:
            idx = txt.find(OCR_DIGEST_HEADER)
            prefix = txt[:idx].replace(SCREEN_NOTE, "").strip()
            digest_body = txt[idx + len(OCR_DIGEST_HEADER) :].strip()
            head = prefix[:140] + " | " if prefix else ""
            return "SCREEN: " + head + digest_body[:680]
        if (
            "User response:" in txt
            or "Stagnation" in txt
            or "Loop guard" in txt
            or "Final verification" in txt
            or "Background macro plan" in txt
            or "Milestone check" in txt
            or "Budget check" in txt
            or "Final-stretch budget check" in txt
            or "CRITICAL DEADLINE" in txt
            or "Treadmill guard" in txt
        ):
            return "NOTE: " + txt[:360]
    return ""


def _find_clean_cut_index(messages: list[dict[str, Any]], target_idx: int) -> int:
    """Find an index >= target_idx that starts on a clean turn boundary (never inside tool responses)."""
    n = len(messages)
    idx = max(2, min(n, target_idx))
    while idx < n and messages[idx].get("role") == "tool":
        idx += 1
    while idx < n and messages[idx].get("role") not in ("user", "assistant"):
        idx += 1
    return idx


def compact_trajectory(
    messages: list[dict[str, Any]],
    memory: dict[str, str],
    *,
    max_messages: int = 480,
    keep_recent: int = 210,
    max_ledger_lines: int = 120,
    summarizer_fn: Any = None,
    digest_fn: Optional[Callable[[dict[str, Any]], str]] = None,
) -> bool:
    """Compact older middle messages into a single structured rolling ledger in-place.

    When `summarizer_fn(prior_ledger_text, evicted_lines_text, memory)` is supplied, uses an
    LLM call to distill concrete extracted facts (IDs, dates, times, file paths, completed edits,
    errors learned, remaining checklist) instead of keeping only raw action titles.

    Guarantees:
    - messages[0] (system) and messages[1] (initial instruction) are never touched.
    - Never splits an assistant tool_calls message from its following role="tool" replies.
    - Embeds the current `memory` store so long-horizon facts never vanish.
    Returns True if compaction occurred.
    """
    if len(messages) <= max_messages:
        return False

    prior_ledger = ""
    prior_lines: list[str] = []
    start_idx = 2
    if (
        len(messages) > 2
        and messages[2].get("role") == "user"
        and isinstance(messages[2].get("content"), str)
        and messages[2]["content"].startswith("[Compacted trajectory ledger]")
    ):
        prior_ledger = messages[2]["content"]
        for ln in prior_ledger.splitlines()[1:]:
            stripped = ln.strip()
            if stripped and not stripped.startswith("Current memory:") and not stripped.startswith("- "):
                prior_lines.append(stripped)
            elif stripped.startswith("ACT:") or stripped.startswith("ERR/WARN:") or stripped.startswith("NOTE:"):
                prior_lines.append(stripped)
        start_idx = 3

    desired_cut = max(start_idx + 4, len(messages) - keep_recent)
    cut_idx = _find_clean_cut_index(messages, desired_cut)
    if cut_idx <= start_idx + 2 or cut_idx >= len(messages) - 2:
        return False

    new_lines: list[str] = []
    last_screen_sig = ""
    for msg in messages[start_idx:cut_idx]:
        line = _summarize_message(msg)
        if not line and msg.get("role") == "user" and callable(digest_fn):
            try:
                dig = str(digest_fn(msg) or "").strip().replace("\n", " ")
            except Exception:
                dig = ""
            if dig:
                line = "SCREEN: " + dig[:680]
        if line:
            if line.startswith("SCREEN: "):
                sig = line[:180]
                if sig == last_screen_sig:
                    continue
                last_screen_sig = sig
            new_lines.append(line)

    llm_summary = ""
    if callable(summarizer_fn) and new_lines:
        try:
            llm_summary = str(summarizer_fn(prior_ledger, "\n".join(new_lines), memory) or "").strip()
        except Exception:
            llm_summary = ""

    ledger_parts = ["[Compacted trajectory ledger]"]
    if llm_summary:
        ledger_parts.append(llm_summary[:3400])
    else:
        merged = (prior_lines + new_lines)[-max_ledger_lines:]
        if merged:
            ledger_parts.extend(merged)
        else:
            ledger_parts.append("(Earlier routine GUI actions completed.)")
    if memory:
        ledger_parts.append("Current memory:")
        for k, v in list(memory.items())[:36]:
            ledger_parts.append(f"- {k}: {str(v)[:500]}")

    summary_msg = {"role": "user", "content": "\n".join(ledger_parts)}
    messages[2:cut_idx] = [summary_msg]
    return True
