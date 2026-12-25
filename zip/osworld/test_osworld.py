"""Comprehensive offline unit & end-to-end simulation tests for Zip's OSWorld 2.1 GUI-only harness."""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

_ZIP_PARENT = str(Path(__file__).resolve().parents[1])
if _ZIP_PARENT not in sys.path:
    sys.path.insert(0, _ZIP_PARENT)

from osworld import (  # noqa: E402
    OCR_DIGEST_HEADER,
    ROI_NOTE_PREFIX,
    SCREEN_NOTE,
    SYSTEM_PROMPT_LINUX_GUI,
    ActionCompilationError,
    HostOCR,
    ZipOSWorldAgent,
    annotate_coordinate_grid,
    build_gui_tools,
    compact_trajectory,
    compile_desktop_step,
    compile_desktop_steps,
    count_active_images,
    crop_roi_with_grid,
    encode_full_frame,
    frame_diff_ratio,
    local_patch_diff_ratio,
    norm_to_px,
    normalize_key,
    parse_chord,
    prune_old_images,
)
from osworld import run_multienv_zip as runner_mod  # noqa: E402


def _make_png(width: int = 1920, height: int = 1080, bg: tuple[int, int, int] = (30, 34, 42), box: tuple[int, int, int, int] | None = None) -> bytes:
    img = Image.new("RGB", (width, height), bg)
    if box is not None:
        draw = ImageDraw.Draw(img)
        draw.rectangle(box, fill=(240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class _FakeOCR(HostOCR):
    def __init__(self, labels: list[dict[str, Any]]) -> None:
        super().__init__(backend="none")
        self._fake_labels = labels

    @property
    def backend_name(self) -> str:
        return "fake_ocr"

    def recognize(
        self, png_bytes: bytes, *, roi=None, near=None, limit: int = 32, max_full_dim: int = 0
    ) -> list[dict[str, Any]]:
        return list(self._fake_labels[:limit])


class TestActions(unittest.TestCase):
    def test_norm_to_px_boundaries(self) -> None:
        self.assertEqual(norm_to_px(0, 0, width=1920, height=1080), (0, 0))
        self.assertEqual(norm_to_px(1000, 1000, width=1920, height=1080), (1919, 1079))
        self.assertEqual(norm_to_px(500, 500, width=1920, height=1080), (960, 540))
        with self.assertRaises(ActionCompilationError):
            norm_to_px(2000, 500)
        with self.assertRaises(ActionCompilationError):
            norm_to_px(True, 500)

    def test_key_normalization_and_chords(self) -> None:
        self.assertEqual(normalize_key("primary"), "ctrl")
        self.assertEqual(normalize_key("cmd"), "ctrl")
        self.assertEqual(normalize_key("Super"), "win")
        self.assertEqual(normalize_key("Return"), "enter")
        self.assertEqual(normalize_key("ArrowLeft"), "left")
        self.assertEqual(normalize_key("Escape"), "esc")
        self.assertEqual(parse_chord("ctrl+shift+s"), ["ctrl", "shift", "s"])
        self.assertEqual(parse_chord("ctrl++"), ["ctrl", "+"])
        self.assertEqual(parse_chord(["Alt", "F4"]), ["alt", "f4"])
        with self.assertRaises(ActionCompilationError):
            normalize_key("nonexistent_weird_key")

    def test_scroll_sign_inversion_and_modifiers(self) -> None:
        # Zip dy > 0 = scroll DOWN -> pyautogui.vscroll(-N) (~45px/tick on Linux X11)
        cmds_down = compile_desktop_step({"action": "scroll", "x": 500, "y": 500, "dy": 450})
        self.assertIn("pyautogui.moveTo(960, 540)", cmds_down[0])
        self.assertIn("pyautogui.vscroll(-10)", cmds_down[0])

        # Zip dy < 0 = scroll UP -> pyautogui.vscroll(+N)
        cmds_up = compile_desktop_step({"action": "scroll", "dy": -315, "modifiers": ["ctrl"]})
        self.assertIn("pyautogui.keyDown('ctrl')", cmds_up[0])
        self.assertIn("pyautogui.vscroll(7)", cmds_up[0])
        self.assertIn("pyautogui.keyUp('ctrl')", cmds_up[0])

    def test_type_ascii_multiline_and_unicode(self) -> None:
        cmds_ascii = compile_desktop_step(
            {"action": "type", "x": 200, "y": 300, "text": "cat <<'EOF'\nhello < world\nEOF", "replace": True, "submit": True}
        )
        c = cmds_ascii[0]
        # Every compiled command MUST be syntactically valid Python!
        compile(c, "<ascii_type>", "exec")
        self.assertIn("pyautogui.click(x=384, y=324)", c)
        self.assertIn("pyautogui.hotkey('ctrl', 'a')", c)
        self.assertIn("xdotool", c)
        self.assertIn("DEVNULL", c)
        self.assertIn("pyautogui.hotkey('shift', ',')", c)
        self.assertIn("pyautogui.press('enter')", c)

        cmds_uni = compile_desktop_step({"action": "type", "text": "café — 東京"})
        compile(cmds_uni[0], "<uni_type>", "exec")
        self.assertIn("xdotool", cmds_uni[0])
        self.assertIn("DEVNULL", cmds_uni[0])
        self.assertNotIn("import subprocess", cmds_uni[0])
        self.assertIn("pyautogui.hotkey('ctrl', 'v')", cmds_uni[0])

    def test_compound_batch_single_env_step_and_trailing_wait_trim(self) -> None:
        cmds, _ = compile_desktop_steps(
            [
                {"action": "click", "x": 200, "y": 300},
                {"action": "wait", "ms": 200},
                {"action": "type", "text": "abc < def", "submit": True},
                {"action": "wait", "ms": 400},  # redundant trailing <=500ms wait trimmed
            ]
        )
        self.assertEqual(len(cmds), 1)
        compile(cmds[0], "<compound_batch>", "exec")
        self.assertIn("pyautogui.click(x=384, y=324", cmds[0])
        self.assertIn("time.sleep(0.200)", cmds[0])
        self.assertIn("pyautogui.write('abc ', interval=0.008)", cmds[0])
        self.assertNotIn("time.sleep(0.400)", cmds[0])

    def test_drag_draw_and_mash_dedupe(self) -> None:
        drag_cmds = compile_desktop_step({"action": "drag", "x": 100, "y": 200, "x2": 500, "y2": 600})
        self.assertIn("pyautogui.mouseDown", drag_cmds[0])
        self.assertIn("pyautogui.moveTo(960, 647", drag_cmds[0])
        self.assertIn("pyautogui.mouseUp", drag_cmds[0])

        draw_cmds = compile_desktop_step(
            {
                "action": "draw",
                "canvas_roi": {"x": 100, "y": 100, "w": 500, "h": 500},
                "strokes": [{"type": "circle", "cx": 500, "cy": 500, "r": 200}],
            }
        )
        self.assertEqual(len(draw_cmds), 1)
        self.assertIn("pyautogui.mouseDown(button='left')", draw_cmds[0])
        self.assertIn("pyautogui.mouseUp(button='left')", draw_cmds[0])

        batch, deduped = compile_desktop_steps(
            [
                {"action": "click", "x": 500, "y": 500},
                {"action": "click", "x": 501, "y": 501},
                {"action": "click", "x": 502, "y": 499},
            ]
        )
        self.assertTrue(deduped)
        self.assertEqual(len(batch), 1)

    def test_strict_gui_rejects_non_gui_actions(self) -> None:
        for bad in ("shell", "browser", "eval_js", "open", "file_drop", "live"):
            with self.assertRaises(ActionCompilationError):
                compile_desktop_step({"action": bad, "text": "ls"})

    def test_mid_batch_x11_focus_steal_guard(self) -> None:
        # Intentional focus switches (click -> type, ctrl+alt+t -> type, click -> wait -> type)
        # must NOT inject X11 focus-steal checks.
        for steps in (
            [{"action": "click", "x": 100, "y": 100}, {"action": "type", "text": "hi"}],
            [{"action": "press", "text": "ctrl+alt+t"}, {"action": "type", "text": "ls"}],
            [{"action": "click", "x": 100, "y": 100}, {"action": "wait", "ms": 200}, {"action": "type", "text": "hi"}],
        ):
            cmds, _ = compile_desktop_steps(steps)
            compile(cmds[0], "<no_focus_guard>", "exec")
            self.assertNotIn("check_focus", cmds[0])

        # Multi-command keyboard bursts (e.g. launching a GUI app then typing a second command)
        # MUST capture X11 focus before Step 0 and guard subsequent unclicked `type` steps!
        cmds_g, _ = compile_desktop_steps(
            [
                {"action": "type", "text": "eog img.png &", "submit": True},
                {"action": "wait", "ms": 400},
                {"action": "type", "text": "echo second", "submit": True},
            ]
        )
        self.assertEqual(len(cmds_g), 1)
        compile(cmds_g[0], "<focus_guard>", "exec")
        self.assertIn("_zw['fw'] = _zw['focus_win']()", cmds_g[0])
        self.assertIn("_zw['check_focus']()", cmds_g[0])

        # Simulate live runtime execution: when active window changes from 101 -> 202 mid-batch,
        # _check_focus() must flip ok=False and prevent Step 2 from typing into the wrong window!
        from osworld.actions import _ADAPTIVE_WAIT_RUNTIME

        ns: dict[str, Any] = {}
        exec(_ADAPTIVE_WAIT_RUNTIME, ns)
        win_seq = iter([101, 202])
        ns["_focus_win"] = lambda: next(win_seq)
        ns["focus_win"] = ns["_focus_win"]
        ns["fw"] = ns["focus_win"]()
        self.assertEqual(ns["fw"], 101)
        self.assertFalse(ns["check_focus"]())
        self.assertFalse(ns["ok"])


class TestVisionAndCompaction(unittest.TestCase):
    def test_grid_and_roi_do_not_mutate_and_label_globally(self) -> None:
        raw_png = _make_png(1920, 1080, bg=(20, 20, 20), box=(900, 400, 1100, 600))
        data_url, sz = encode_full_frame(raw_png, max_dim=1440, grid=True)
        self.assertEqual(sz, (1920, 1080))
        self.assertTrue(data_url.startswith("data:image/jpeg;base64,"))
        decoded = Image.open(io.BytesIO(base64.b64decode(data_url.split(",", 1)[1])))
        self.assertEqual(decoded.size, (1440, 810))

        # Original image copy stays untouched
        img = Image.new("RGB", (400, 300), (10, 10, 10))
        annotated = annotate_coordinate_grid(img)
        self.assertEqual(img.getpixel((40, 2)), (10, 10, 10))
        self.assertNotEqual(annotated.tobytes(), img.tobytes())

        roi_out = crop_roi_with_grid(raw_png, {"x": 450, "y": 350, "w": 150, "h": 200})
        self.assertIn(ROI_NOTE_PREFIX, roi_out["note"])
        self.assertIn("x=450..600", roi_out["note"])
        self.assertIn("y=350..550", roi_out["note"])
        self.assertTrue(roi_out["data_url"].startswith("data:image/jpeg;base64,"))

    def test_frame_diff_stagnation_detection(self) -> None:
        png1 = _make_png(640, 360, bg=(30, 30, 30))
        png2 = _make_png(640, 360, bg=(30, 30, 30))
        png3 = _make_png(640, 360, bg=(30, 30, 30), box=(0, 0, 320, 360))
        self.assertEqual(frame_diff_ratio(png1, png2), 0.0)
        self.assertGreater(frame_diff_ratio(png1, png3), 0.4)

    def test_local_patch_diff_prevents_small_button_false_stagnation(self) -> None:
        # Simulate a tiny 40x24 button/input toggle at (500, 500) on a 1920x1080 screen:
        # global diff is tiny (<0.001), but local patch diff around (500, 500) is large!
        png_before = _make_png(1920, 1080, bg=(30, 30, 30))
        png_after = _make_png(1920, 1080, bg=(30, 30, 30), box=(940, 528, 980, 552))
        g_diff = frame_diff_ratio(png_before, png_after)
        l_diff = local_patch_diff_ratio(png_before, png_after, (500, 500))
        far_diff = local_patch_diff_ratio(png_before, png_after, (100, 100))
        self.assertLess(g_diff, 0.0035)
        self.assertGreater(l_diff, 0.01)
        self.assertEqual(far_diff, 0.0)

    def test_long_horizon_compaction_and_image_pruning_integrity(self) -> None:
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_PROMPT_LINUX_GUI},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Instruction: Complete 100 steps.\n\n" + SCREEN_NOTE},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAA"}},
                ],
            },
        ]
        for i in range(30):
            cid = f"call_{i}"
            messages.append(
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": cid,
                            "type": "function",
                            "function": {
                                "name": "desktop",
                                "arguments": json.dumps({"steps": [{"action": "click", "x": 100 + i, "y": 200}]}),
                            },
                        }
                    ],
                }
            )
            messages.append({"role": "tool", "tool_call_id": cid, "content": f"Dispatched step {i}"})
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f"Step {i + 1} observation."},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,IMG{i}"}},
                    ],
                }
            )

        mem = {"output_file": "/home/user/report.xlsx", "rows_done": "28/30"}
        compacted = compact_trajectory(
            messages,
            mem,
            max_messages=44,
            keep_recent=20,
            summarizer_fn=lambda _p, _n, _m: "- Extracted facts: fyp25012 on May 12 Room 302",
        )
        self.assertTrue(compacted)
        self.assertEqual(messages[0]["role"], "system")
        self.assertEqual(messages[2]["role"], "user")
        self.assertIn("[Compacted trajectory ledger]", messages[2]["content"])
        self.assertIn("fyp25012", messages[2]["content"])
        self.assertIn("/home/user/report.xlsx", messages[2]["content"])

        # Verify ZERO orphaned role="tool" messages
        valid_ids: set[str] = set()
        for m in messages:
            if m["role"] == "assistant" and m.get("tool_calls"):
                for tc in m["tool_calls"]:
                    valid_ids.add(tc["id"])
            if m["role"] == "tool":
                self.assertIn(m["tool_call_id"], valid_ids)

        prune_old_images(messages, keep_full=2)
        # Regression check for Batch 1 Bug #1: messages[1] MUST retain the verbatim Instruction even when SCREEN_NOTE was present!
        msg1_text = " ".join(p.get("text", "") for p in messages[1]["content"] if isinstance(p, dict))
        self.assertIn("Instruction: Complete 100 steps.", msg1_text)
        remaining_imgs = sum(
            sum(1 for p in m["content"] if isinstance(p, dict) and p.get("type") == "image_url")
            for m in messages
            if isinstance(m.get("content"), list)
        )
        self.assertLessEqual(remaining_imgs, 2)

    def test_hysteresis_pruning_preserves_ocr_digest_and_feeds_compactor(self) -> None:
        # Build 7 observation turns with fake host OCR digests attached by message id
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_PROMPT_LINUX_GUI},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Instruction: Keep all facts."},
                    {"type": "text", "text": SCREEN_NOTE},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,INIT"}},
                ],
            },
        ]
        digests: dict[int, str] = {id(messages[1]): "Initial email: Meeting at 14:30 Room 302"}
        for i in range(6):
            cid = f"c_{i}"
            messages.append(
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": cid,
                            "type": "function",
                            "function": {
                                "name": "desktop",
                                "arguments": json.dumps({"steps": [{"action": "press", "text": "right"}]}),
                            },
                        }
                    ],
                }
            )
            messages.append({"role": "tool", "tool_call_id": cid, "content": "Dispatched press"})
            umsg = {
                "role": "user",
                "content": [
                    {"type": "text", "text": f"Step {i + 1}/500 observation."},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,P{i}"}},
                ],
            }
            digests[id(umsg)] = f"Page {i + 1}: COMP3278 Still Needed 6 credits"
            messages.append(umsg)

        # Hysteresis: 7 active images <= trigger_images=8 -> ZERO mutations!
        self.assertEqual(count_active_images(messages), 7)
        removed0 = prune_old_images(
            messages, keep_full=3, max_images=10, trigger_images=8, digest_fn=lambda m: digests.get(id(m), "")
        )
        self.assertEqual(removed0, 0)
        self.assertEqual(count_active_images(messages), 7)

        # Now trigger pruning at threshold 6 -> prunes down to 3 and preserves host OCR digests!
        removed1 = prune_old_images(
            messages, keep_full=3, max_images=10, trigger_images=6, digest_fn=lambda m: digests.get(id(m), "")
        )
        self.assertEqual(removed1, 4)
        self.assertEqual(count_active_images(messages), 3)
        msg1_all = " ".join(p.get("text", "") for p in messages[1]["content"] if isinstance(p, dict))
        self.assertIn("Instruction: Keep all facts.", msg1_all)
        self.assertIn(OCR_DIGEST_HEADER, msg1_all)
        self.assertIn("Meeting at 14:30 Room 302", msg1_all)

        # Verify compact_trajectory feeds SCREEN OCR digests into summarizer_fn!
        seen_evicted: list[str] = []

        def fake_summarizer(_prior: str, evicted: str, _mem: dict[str, str]) -> str:
            seen_evicted.append(evicted)
            return "Facts preserved."

        compacted = compact_trajectory(
            messages, {}, max_messages=10, keep_recent=6, summarizer_fn=fake_summarizer
        )
        self.assertTrue(compacted)
        self.assertTrue(seen_evicted)
        self.assertIn("SCREEN:", seen_evicted[0])
        self.assertIn("COMP3278 Still Needed 6 credits", seen_evicted[0])

    def test_desktop_observed_field_survives_compaction(self) -> None:
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_PROMPT_LINUX_GUI},
            {"role": "user", "content": [{"type": "text", "text": "Instruction: Enroll courses."}]},
        ]
        for i in range(12):
            cid = f"obs_{i}"
            messages.append(
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": cid,
                            "type": "function",
                            "function": {
                                "name": "desktop",
                                "arguments": json.dumps(
                                    {
                                        "current_screen_facts": f"Page {i} shows COMP3230 needed 6 credits, Room MB201",
                                        "note": f"Step {i}",
                                        "steps": [{"action": "press", "text": "right"}],
                                    }
                                ),
                            },
                        }
                    ],
                }
            )
            messages.append({"role": "tool", "tool_call_id": cid, "content": "Dispatched"})
            messages.append({"role": "user", "content": f"Step {i + 1}/500 observation."})

        captured: list[str] = []
        compacted = compact_trajectory(
            messages,
            {},
            max_messages=12,
            keep_recent=6,
            summarizer_fn=lambda _p, ev, _m: captured.append(ev) or "Kept COMP3230",
        )
        self.assertTrue(compacted)
        self.assertTrue(captured)
        self.assertIn("SEEN: Page 0 shows COMP3230 needed 6 credits, Room MB201", captured[0])

    def test_host_ocr_extract_screen_digest_groups_rows(self) -> None:
        fake = _FakeOCR(
            [
                {"text": "Room 302", "x": 600, "y": 102, "w": 80, "h": 14},
                {"text": "fyp25012", "x": 100, "y": 100, "w": 80, "h": 14},
                {"text": "14:00-14:30", "x": 350, "y": 104, "w": 90, "h": 14},
                {"text": "Leslie Adams", "x": 100, "y": 140, "w": 100, "h": 14},
            ]
        )
        digest = fake.extract_screen_digest(_make_png(320, 180))
        lines = digest.splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("fyp25012", lines[0])
        self.assertLess(lines[0].index("fyp25012"), lines[0].index("14:00-14:30"))
        self.assertLess(lines[0].index("14:00-14:30"), lines[0].index("Room 302"))
        self.assertIn("Leslie Adams", lines[1])


class TestAgentEndToEndMock(unittest.TestCase):
    def test_full_strict_gui_flow_roi_stagnation_ask_user_verify_done(self) -> None:
        calls: list[dict[str, Any]] = []
        scripted = [
            # Subturn 1 on step 1: vision(roi) + memory(set) — ZERO VM steps!
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "Zooming into File menu and recording goal.",
                            "tool_calls": [
                                {
                                    "id": "tc_1",
                                    "type": "function",
                                    "function": {
                                        "name": "vision",
                                        "arguments": json.dumps({"action": "roi", "x": 0, "y": 0, "w": 200, "h": 120}),
                                    },
                                },
                                {
                                    "id": "tc_2",
                                    "type": "function",
                                    "function": {
                                        "name": "memory",
                                        "arguments": json.dumps({"action": "set", "key": "target", "value": "save.txt"}),
                                    },
                                },
                            ],
                        },
                    }
                ],
                "usage": {"prompt_tokens": 500, "completion_tokens": 40, "prompt_tokens_details": {"cached_tokens": 0}},
            },
            # Subturn 2 on step 1: concrete desktop burst
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_3",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "note": "Click input and type text",
                                                "steps": [
                                                    {"action": "click", "x": 100, "y": 50},
                                                    {"action": "type", "text": "hello", "submit": True},
                                                ],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ],
                "usage": {"prompt_tokens": 800, "completion_tokens": 30, "prompt_tokens_details": {"cached_tokens": 450}},
            },
            # Step 2 (stagnant screenshot!): agent asks user a clarifying question
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_4",
                                    "type": "function",
                                    "function": {
                                        "name": "ask_user",
                                        "arguments": json.dumps({"question": "Which folder should I export to?"}),
                                    },
                                }
                            ],
                        },
                    }
                ],
            },
            # Step 3 (with user_response + changed screen): model calls finish(done) -> triggers verify gate!
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_5",
                                    "type": "function",
                                    "function": {
                                        "name": "finish",
                                        "arguments": json.dumps({"status": "done", "summary": "Saved file."}),
                                    },
                                }
                            ],
                        },
                    }
                ],
            },
            # Step 3 subturn 2 (after verify gate): confirms finish(done) -> emits ["DONE"]!
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_6",
                                    "type": "function",
                                    "function": {
                                        "name": "finish",
                                        "arguments": json.dumps({"status": "done", "summary": "Verified saved."}),
                                    },
                                }
                            ],
                        },
                    }
                ],
            },
        ]

        def fake_client(body: dict[str, Any]) -> dict[str, Any]:
            calls.append(body)
            return scripted.pop(0)

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_llm_compaction=False,
            enable_verify_before_done=True,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([{"text": "File", "x": 42, "y": 24, "w": 30, "h": 14}]),
        )
        agent.task_current_date = "2026-12-23"

        png_a = _make_png(1920, 1080, bg=(25, 25, 25))
        png_b = _make_png(1920, 1080, bg=(25, 25, 25), box=(200, 200, 1400, 800))

        # Step 1: internal ROI + memory -> emits ONE compound desktop command in 1 OSWorld step!
        resp1, acts1 = agent.predict("Save hello to save.txt", {"screenshot": png_a})
        self.assertIn("Click input", resp1)
        self.assertEqual(len(acts1), 1)
        self.assertIn("pyautogui.click(x=192, y=54", acts1[0])
        self.assertIn("pyautogui.write('hello'", acts1[0])
        self.assertEqual(agent.memory.get("target"), "save.txt")
        self.assertEqual(agent.stats["roi_calls"], 1)
        # Verify task_current_date was injected into Turn 0
        self.assertIn("2026-12-23", calls[0]["messages"][1]["content"][0]["text"])
        # Verify tools are strictly GUI-only
        tool_names = {t["function"]["name"] for t in build_gui_tools()}
        self.assertEqual(tool_names, {"desktop", "vision", "memory", "reason", "finish", "ask_user"})

        # Step 2: identical screenshot triggers stagnation + auto-ROI red crosshair + OCR injection
        resp2, acts2 = agent.predict("Save hello to save.txt", {"screenshot": png_a})
        self.assertEqual(acts2, [])
        self.assertEqual(resp2, "Which folder should I export to?")
        self.assertEqual(agent.stats["stagnation_events"], 1)
        self.assertEqual(agent.stats["roi_calls"], 2)
        last_user_msg = [m for m in calls[2]["messages"] if m["role"] == "user"][-1]["content"]
        self.assertIn("Stagnation detected", last_user_msg[0]["text"])
        self.assertIn("File", last_user_msg[0]["text"])
        self.assertTrue(any("RED crosshair" in str(p.get("text", "")) for p in last_user_msg if isinstance(p, dict)))

        # Step 3: changed screenshot + user_response -> verify gate fires once -> emits ["DONE"]
        resp3, acts3 = agent.predict(
            "Save hello to save.txt",
            {"screenshot": png_b, "user_response": "Use ~/Documents"},
        )
        self.assertEqual(acts3, ["DONE"])
        self.assertIn("Verified saved", resp3)
        # CRITICAL REGRESSION CHECK: Original instruction in messages[1] MUST NEVER be wiped by prune_old_images!
        init_texts = " ".join(
            p.get("text", "") for p in agent.messages[1]["content"] if isinstance(p, dict)
        )
        self.assertIn("Save hello to save.txt", init_texts)
        usage = agent.usage_summary()
        self.assertEqual(usage["env_steps"], 3)
        self.assertGreater(usage["cache_hit_rate"], 0.0)

    def test_infeasible_emits_fail_immediately(self) -> None:
        def fake_client(_body: dict[str, Any]) -> dict[str, Any]:
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_fail",
                                    "type": "function",
                                    "function": {
                                        "name": "finish",
                                        "arguments": json.dumps(
                                            {"status": "infeasible", "summary": "Source file does not exist."}
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([]),
        )
        resp, acts = agent.predict("Edit missing file", {"screenshot": _make_png(640, 360)})
        self.assertEqual(acts, ["FAIL"])
        self.assertIn("does not exist", resp)

    def test_treadmill_warning_escalates_reasoning_effort_to_high(self) -> None:
        efforts: list[str] = []

        def fake_client(body: dict[str, Any]) -> dict[str, Any]:
            efforts.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"tc_{len(efforts)}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "note": "List directory again",
                                                "steps": [{"action": "type", "text": "ls -la ~/Desktop", "submit": True}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            max_steps=100,
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([]),
        )
        # Repeat identical command 3 times with changing screenshots so stagnation stays 0;
        # the 4th turn must receive [Treadmill guard] AND escalate reasoning_effort to 'high'!
        for i in range(4):
            png = _make_png(640, 360, bg=(20 + i * 35, 30, 40), box=(i * 120, 40, i * 120 + 180, 320))
            agent.predict("Do task", {"screenshot": png})
        self.assertEqual(efforts[3], "high")
        last_user = [m for m in agent.messages if m["role"] == "user"][-1]["content"][0]["text"]
        self.assertIn("[Treadmill guard]", last_user)
        self.assertIn("Step 3 (target <=60, cap 100)", last_user)

    def test_window_launch_and_focus_chords_auto_settle_before_typing(self) -> None:
        cmds, _ = compile_desktop_steps(
            [
                {"action": "press", "text": "ctrl+alt+t"},
                {"action": "type", "text": "ls", "submit": True},
            ]
        )
        self.assertEqual(len(cmds), 1)
        self.assertIn("pyautogui.hotkey('ctrl', 'alt', 't'); time.sleep(0.650);", cmds[0])

        cmds2, _ = compile_desktop_steps(
            [
                {"action": "press", "text": "alt+tab"},
                {"action": "type", "text": "hello"},
            ]
        )
        self.assertIn("pyautogui.hotkey('alt', 'tab'); time.sleep(0.150);", cmds2[0])

        # Explicit wait after chord must not add a duplicate auto-settle
        cmds3, _ = compile_desktop_steps(
            [
                {"action": "press", "text": "ctrl+alt+t"},
                {"action": "wait", "ms": 1200},
                {"action": "type", "text": "ls"},
            ]
        )
        self.assertNotIn("time.sleep(0.650)", cmds3[0])
        self.assertIn("time.sleep(1.200)", cmds3[0])

    def test_final_stretch_and_critical_deadline_budget_checks(self) -> None:
        efforts: list[str] = []

        def fake_client(body: dict[str, Any]) -> dict[str, Any]:
            efforts.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"tc_{len(efforts)}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "Working on form.",
                                                "steps": [{"action": "press", "text": "tab"}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            max_steps=200,
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([]),
        )
        png_a = _make_png(640, 360, bg=(20, 20, 20))
        png_b = _make_png(640, 360, bg=(20, 20, 20), box=(100, 100, 400, 300))
        png_c = _make_png(640, 360, bg=(80, 40, 20), box=(50, 50, 550, 320))
        agent.predict("Fill forms", {"screenshot": png_a})
        # Jump directly to step 180 (90% of 200 -> 20 steps left)
        agent.step_count = 180
        agent.predict("Fill forms", {"screenshot": png_b})
        self.assertEqual(efforts[-1], "high")
        user_90 = [m for m in agent.messages if m["role"] == "user"][-1]["content"][0]["text"]
        self.assertIn("[Final-stretch budget check", user_90)
        self.assertIn("20 steps remaining", user_90)

        # Jump directly to step 185 (200 - 15 -> 15 steps left)
        agent.step_count = 185
        agent.predict("Fill forms", {"screenshot": png_c})
        self.assertEqual(efforts[-1], "high")
        user_crit = [m for m in agent.messages if m["role"] == "user"][-1]["content"][0]["text"]
        self.assertIn("[CRITICAL DEADLINE", user_crit)
        self.assertIn("15 steps remaining", user_crit)

    def test_v8_turbo_clipboard_paste_and_resilient_env_wrapper(self) -> None:
        # Tiny single-line ASCII (<= 24 chars) uses xdotool --delay 1 (no clipboard churn)
        short_cmds, _ = compile_desktop_steps([{"action": "type", "text": "ls -la", "submit": True}])
        self.assertEqual(len(short_cmds), 1)
        compile(short_cmds[0], "<short_type>", "exec")
        self.assertTrue(short_cmds[0].startswith("pyautogui.PAUSE = 0.01;"))
        self.assertIn("--delay', '1'", short_cmds[0])
        self.assertNotIn("WM_CLASS", short_cmds[0])

        # Normal/long/multiline script uses instant X11 clipboard paste with Ubuntu WM_CLASS + /proc/comm terminal routing
        long_cmds, _ = compile_desktop_steps(
            [{"action": "type", "text": "cat > /tmp/run.py <<'EOF'\nprint('hi')\nEOF", "submit": True}]
        )
        compile(long_cmds[0], "<long_paste>", "exec")
        self.assertNotIn("getwindowclassname", long_cmds[0])
        self.assertIn("WM_CLASS", long_cmds[0])
        self.assertIn("/proc/", long_cmds[0])
        self.assertIn("_ptxt = (_txt + '\\n')", long_cmds[0])
        self.assertIn("pyautogui.hotkey('ctrl', 'shift', 'v')", long_cmds[0])
        self.assertIn("pyautogui.hotkey('ctrl', 'v')", long_cmds[0])
        self.assertIn("pyautogui.press('enter')", long_cmds[0])

        # Verify v8.2 effort routing avoids medium/high spam on terminal scrolls & single waits
        agent_eff = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            base_reasoning_effort="low",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            ocr_engine=_FakeOCR([]),
        )
        agent_eff.step_count = 5
        agent_eff._stagnant_streak = 1
        self.assertEqual(
            agent_eff._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "low",
        )
        agent_eff._stagnant_streak = 2
        self.assertEqual(
            agent_eff._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "medium",
        )
        agent_eff._stagnant_streak = 3
        self.assertEqual(
            agent_eff._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "high",
        )
        agent_eff._stagnant_streak = 0
        self.assertEqual(
            agent_eff._pick_reasoning_effort(just_used_roi=False, verifying_done=True, force_none=False),
            "medium",
        )
        # Verify v9 Dual-Process System-1 'none' reflex & next_effort hint + safety override
        self.assertEqual(
            agent_eff._pick_reasoning_effort(
                just_used_roi=False, verifying_done=False, force_none=False, mechanical_reflex=True
            ),
            "none",
        )
        self.assertEqual(
            agent_eff._pick_reasoning_effort(
                just_used_roi=False, verifying_done=False, force_none=False, requested_effort="none"
            ),
            "none",
        )
        # v10: major_screen_change (window switches / slide flips) must NOT override requested 'none' to 'medium',
        # while genuine errors/stagnation/verifying_done MUST still upgrade to medium/high!
        self.assertEqual(
            agent_eff._pick_reasoning_effort(
                just_used_roi=False,
                verifying_done=False,
                force_none=False,
                major_screen_change=True,
                requested_effort="none",
            ),
            "none",
        )
        agent_eff._error_streak = 1
        self.assertEqual(
            agent_eff._pick_reasoning_effort(
                just_used_roi=False,
                verifying_done=False,
                force_none=False,
                requested_effort="none",
            ),
            "medium",
        )
        agent_eff._error_streak = 0
        self.assertEqual(
            agent_eff._pick_reasoning_effort(
                just_used_roi=False,
                verifying_done=True,
                force_none=False,
                requested_effort="none",
            ),
            "medium",
        )

        # _ResilientEnvWrapper recovers from transient screenshot=None timeouts
        good_png = _make_png(64, 36)

        class _FlakyEnv:
            def __init__(self) -> None:
                self.retries = 0

            def reset(self) -> dict[str, Any]:
                return {"screenshot": good_png}

            def step(self, _act: str) -> tuple[dict[str, Any], float, bool, dict[str, Any]]:
                return {"screenshot": None}, 0.0, False, {}

            def _get_obs(self) -> dict[str, Any]:
                self.retries += 1
                if self.retries < 2:
                    return {"screenshot": None}
                return {"screenshot": good_png}

        flaky = _FlakyEnv()
        import logging

        wrapped = runner_mod._ResilientEnvWrapper(
            flaky, logger=logging.getLogger("test.resilient"), max_retries=4, retry_sleep_s=0.01
        )
        obs0 = wrapped.reset()
        self.assertEqual(obs0["screenshot"], good_png)
        obs1, _, _, _ = wrapped.step("pyautogui.press('enter')")
        self.assertEqual(obs1["screenshot"], good_png)
        self.assertEqual(flaky.retries, 2)

    def test_v9p2_length_truncation_salvages_reasoning_and_no_python3_treadmill(self) -> None:
        calls: list[dict[str, Any]] = []
        scripted = [
            # Subturn 1: hits finish_reason="length" with rich reasoning_content and no tool_calls
            {
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "reasoning_content": "Calculated exact tax value f2_24 = 2500. Need to click Save at (400, 300).",
                        },
                    }
                ]
            },
            # Subturn 2: retry at effort='none' must receive salvaged reasoning_content and emit action
            {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_salvage",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "Form ready.",
                                                "note": "Click save",
                                                "steps": [{"action": "click", "x": 400, "y": 300}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            },
        ]

        def fake_client(body: dict[str, Any]) -> dict[str, Any]:
            calls.append(body)
            return scripted.pop(0)

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([]),
        )
        _, acts = agent.predict("Fill form", {"screenshot": _make_png(640, 360)})
        self.assertEqual(len(acts), 1)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1]["reasoning_effort"], "none")
        self.assertTrue(
            any("f2_24 = 2500" in str(m.get("content", "")) for m in calls[1]["messages"] if m.get("role") == "user")
        )

        # Running distinct python3 script steps must NOT falsely trigger the treadmill guard!
        effs: list[str] = []

        def fake_py(body: dict[str, Any]) -> dict[str, Any]:
            idx = len(effs)
            effs.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"py_{idx}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": f"Script {idx} done",
                                                "note": f"Run python3 step_{idx}.py",
                                                "steps": [{"action": "type", "text": f"python3 /tmp/s{idx}.py", "submit": True}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent2 = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_py,
            ocr_engine=_FakeOCR([]),
        )
        for i in range(9):
            png = _make_png(640, 360, bg=(20 + i * 10, 20, 30), box=(i * 40, 20, i * 40 + 80, 120))
            agent2.predict("Build solution", {"screenshot": png})
        self.assertNotIn("high", effs)

    def test_v10_adaptive_wait_long_sleep_and_lean_effort_routing(self) -> None:
        # 1. Chained medium wait after shell cmd compiles to adaptive pixel-settle wait (min_diff=12)
        cmd_shell, _ = compile_desktop_steps(
            [
                {"action": "click", "x": 500, "y": 500},
                {"action": "type", "text": "python3 quick.py", "submit": True},
                {"action": "wait", "ms": 3000},
            ]
        )
        self.assertEqual(len(cmd_shell), 1)
        compile(cmd_shell[0], "<v10_shell_adaptive>", "exec")
        self.assertIn("_zw['pre'] = _zw['snap'](); pyautogui.press('enter')", cmd_shell[0])
        self.assertIn("_zw['wait'](3.000, 6, 3, 0.05)", cmd_shell[0])

        # 2. Chained wait after GUI app launch uses stricter window threshold (min_diff=90)
        cmd_gui, _ = compile_desktop_steps(
            [
                {"action": "type", "text": "wps deck.pptx >/dev/null 2>&1 &", "submit": True},
                {"action": "wait", "ms": 4000},
            ]
        )
        compile(cmd_gui[0], "<v10_gui_adaptive>", "exec")
        self.assertIn("_zw['wait'](4.000, 90, 8, 0.16)", cmd_gui[0])

        # 3. Chained wait after UI click uses ui_click threshold (min_diff=12) and snaps before click
        cmd_click, _ = compile_desktop_steps(
            [
                {"action": "click", "x": 300, "y": 400},
                {"action": "wait", "ms": 2500},
            ]
        )
        compile(cmd_click[0], "<v10_click_adaptive>", "exec")
        self.assertIn("_zw['pre'] = _zw['snap'](); pyautogui.click(", cmd_click[0])
        self.assertIn("_zw['wait'](2.500, 12, 4, 0.08)", cmd_click[0])

        # 4. Standalone long wait supports up to 60s (clamped at 60.0s, not 15.0s!)
        long_wait, _ = compile_desktop_steps([{"action": "wait", "ms": 45000}])
        self.assertIn("time.sleep(45.000)", long_wait[0])
        clamped_wait, _ = compile_desktop_steps([{"action": "wait", "ms": 120000}])
        self.assertIn("time.sleep(60.000)", clamped_wait[0])

        # 5. Live execution test of adaptive runtime: early-exits rapidly when screen changes & settles
        from osworld.actions import _ADAPTIVE_WAIT_RUNTIME
        import time as _t

        ns: dict[str, Any] = {}
        exec(_ADAPTIVE_WAIT_RUNTIME, ns)
        frames = [b"\x00" * 500, b"\x01" * 500, b"\x01" * 500, b"\x01" * 500]
        ns["_snap"] = lambda: frames.pop(0) if frames else b"\x01" * 500
        ns["pre"] = ns["_snap"]()
        t0 = _t.monotonic()
        ns["wait"](4.0, 12, 6, 0.05)
        dt = _t.monotonic() - t0
        self.assertLess(dt, 1.0)

        # 6. Navigation keys (pagedown / alt+f4) trigger System-1 'none' even on major screen change (diff >= 0.45)!
        effs: list[str] = []

        def fake_nav(body: dict[str, Any]) -> dict[str, Any]:
            effs.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"nav_{len(effs)}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "Slide visible.",
                                                "note": "Next slide",
                                                "steps": [{"action": "press", "text": "pagedown"}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_nav = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_nav,
            ocr_engine=_FakeOCR([]),
        )
        png_dark = _make_png(640, 360, bg=(10, 10, 10))
        png_light = _make_png(640, 360, bg=(240, 240, 240))
        agent_nav.predict("Review slides", {"screenshot": png_dark})
        agent_nav.predict("Review slides", {"screenshot": png_light})
        self.assertEqual(effs[0], "medium")  # Turn 0
        self.assertEqual(effs[1], "none")    # pagedown -> System-1 'none' despite diff=1.0!

        # 7. base_reasoning_effort='none' protects Turn 0 (step_count<=1 -> medium), Turn 1 (step_count==2 -> low), ROI (low), error/stag
        agent_turbo = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            base_reasoning_effort="none",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            ocr_engine=_FakeOCR([]),
        )
        agent_turbo.step_count = 1
        self.assertEqual(
            agent_turbo._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "medium",
        )
        agent_turbo.step_count = 2
        self.assertEqual(
            agent_turbo._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "low",
        )
        agent_turbo.step_count = 5
        self.assertEqual(
            agent_turbo._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "none",
        )
        self.assertEqual(
            agent_turbo._pick_reasoning_effort(just_used_roi=True, verifying_done=False, force_none=False),
            "low",
        )
        agent_turbo._stagnant_streak = 1
        self.assertEqual(
            agent_turbo._pick_reasoning_effort(just_used_roi=True, verifying_done=False, force_none=False),
            "medium",
        )

    def test_v10p1_auto_adaptive_submit_and_dead_x11_breaker(self) -> None:
        # 1. Multiline heredoc with submit=True auto-attaches 3.5s adaptive pixel-settle wait (zero manual wait needed!)
        heredoc_cmds, _ = compile_desktop_steps(
            [{"action": "type", "text": "cat > /tmp/a.py <<'EOF'\nprint(1)\nEOF\npython3 /tmp/a.py", "submit": True}]
        )
        compile(heredoc_cmds[0], "<v10p1_heredoc>", "exec")
        self.assertIn("_zw['pre'] = _zw['snap'](); pyautogui.press('enter')", heredoc_cmds[0])
        self.assertIn("_zw['wait'](3.000, 6, 3, 0.05)", heredoc_cmds[0])

        # 2. Single-line python command auto-attaches 2.2s adaptive wait; fast shell cmd gets 1.0s; tiny cell value gets none
        py_cmds, _ = compile_desktop_steps([{"action": "type", "text": "python3 /tmp/check.py", "submit": True}])
        compile(py_cmds[0], "<v10p1_py>", "exec")
        self.assertIn("_zw['wait'](2.200, 6, 3, 0.05)", py_cmds[0])

        ls_cmds, _ = compile_desktop_steps([{"action": "type", "text": "ls -la", "submit": True}])
        self.assertIn("_zw['wait'](1.000, 6, 3, 0.05)", ls_cmds[0])

        cell_cmds, _ = compile_desktop_steps([{"action": "type", "text": "42", "submit": True}])
        self.assertNotIn("_zw['wait']", cell_cmds[0])

        # 3. Dead-X11 circuit breaker raises RuntimeError after 3 consecutive permanently-None steps
        good_png = _make_png(64, 36)

        class _DeadDisplayEnv:
            def reset(self) -> dict[str, Any]:
                return {"screenshot": good_png}

            def step(self, _act: str) -> tuple[dict[str, Any], float, bool, dict[str, Any]]:
                return {"screenshot": None}, 0.0, False, {}

            def _get_obs(self) -> dict[str, Any]:
                return {"screenshot": None}

        import logging

        wrapped = runner_mod._ResilientEnvWrapper(
            _DeadDisplayEnv(),
            logger=logging.getLogger("test.dead_x11"),
            max_retries=1,
            retry_sleep_s=0.0,
            max_consecutive_dead_steps=3,
        )
        wrapped.reset()
        # First 2 dead steps reuse last valid frame; 3rd raises RuntimeError to break zombie loop
        obs1, _, _, _ = wrapped.step("pyautogui.press('enter')")
        self.assertEqual(obs1["screenshot"], good_png)
        obs2, _, _, _ = wrapped.step("pyautogui.press('enter')")
        self.assertEqual(obs2["screenshot"], good_png)
        with self.assertRaises(RuntimeError):
            wrapped.step("pyautogui.press('enter')")

    def test_v11_full_max_dim_and_jpeg_quality_cli_flags(self) -> None:
        args = runner_mod.parse_args(["--full_max_dim", "1440", "--jpeg_quality", "72"])
        self.assertEqual(args.full_max_dim, 1440)
        self.assertEqual(args.jpeg_quality, 72)

        seen_sizes: list[tuple[int, int]] = []

        def fake_client(body: dict[str, Any]) -> dict[str, Any]:
            for p in body["messages"][-1]["content"]:
                if isinstance(p, dict) and p.get("type") == "image_url":
                    du = p["image_url"]["url"]
                    im = Image.open(io.BytesIO(base64.b64decode(du.split(",", 1)[1])))
                    seen_sizes.append(im.size)
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "v11_1",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": "Done",
                                                "steps": [{"action": "press", "text": "enter"}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            full_max_dim=1440,
            full_jpeg_quality=72,
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_client,
            ocr_engine=_FakeOCR([]),
        )
        agent.predict("Quick test", {"screenshot": _make_png(1920, 1080)})
        self.assertEqual(seen_sizes, [(1440, 810)])
        self.assertEqual((agent.screen_width, agent.screen_height), (1920, 1080))
        self.assertIn("NEVER kill, close, or restart the pre-launched Chrome", SYSTEM_PROMPT_LINUX_GUI)
        self.assertIn("Output ZERO prose before tool calls", SYSTEM_PROMPT_LINUX_GUI)

    def test_v12_delta_vision_guarded_chaining_and_speculative_branching(self) -> None:
        from osworld import changed_region_roi
        from osworld.actions import _ADAPTIVE_WAIT_RUNTIME

        # 1. Changed-region delta vision isolates localized popup/dialog (<38% area) and returns None on full change
        png_base = _make_png(1920, 1080, bg=(25, 25, 25))
        png_popup = _make_png(1920, 1080, bg=(25, 25, 25), box=(1100, 400, 1450, 620))
        png_full = _make_png(1920, 1080, bg=(220, 220, 220))
        roi = changed_region_roi(png_base, png_popup)
        self.assertIsNotNone(roi)
        assert roi is not None
        self.assertLess((roi["w"] / 1000.0) * (roi["h"] / 1000.0), 0.38)
        self.assertIsNone(changed_region_roi(png_base, png_full))
        self.assertIsNone(changed_region_roi(png_base, png_base))

        # 2. Guarded visual chaining compiles cleanly and aborts remaining steps when click_text fails!
        guarded, _ = compile_desktop_steps(
            [
                {"action": "click", "x": 50, "y": 50},
                {"action": "wait_settled", "ms": 1500},
                {"action": "click_text", "text": "Export", "ms": 2000},
                {"action": "type", "text": "report.pdf", "submit": True},
            ]
        )
        self.assertEqual(len(guarded), 1)
        compile(guarded[0], "<v12_guarded>", "exec")
        self.assertIn("_zw['wait_mid'](1.500)", guarded[0])
        self.assertIn("_zw['click_text']('Export', 2.000, 1)", guarded[0])
        self.assertIn("if _zw.get('ok', True) else None", guarded[0])

        # Verify runtime guard abort: when _ocr_find returns None, ok flips False cleanly
        ns: dict[str, Any] = {}
        exec(_ADAPTIVE_WAIT_RUNTIME, ns)
        ns["_ocr_find"] = lambda _n, _o=1: None
        self.assertTrue(ns["ok"])
        self.assertFalse(ns["click_text"]("MissingButton", 0.05, 1))
        self.assertFalse(ns["ok"])

        # 3. End-to-end Delta Vision + Wait-Time Speculative Branching HIT (~0 API calls on matched post-wait screen!)
        api_calls: list[dict[str, Any]] = []

        def fake_v12_client(body: dict[str, Any]) -> dict[str, Any]:
            api_calls.append(body)
            sys_txt = str(body["messages"][0].get("content", ""))
            # Background speculative branch planner call
            if "Speculative Branch Planner" in sys_txt:
                return {
                    "choices": [
                        {
                            "finish_reason": "tool_calls",
                            "message": {
                                "role": "assistant",
                                "content": json.dumps(
                                    {
                                        "branches": [
                                            {
                                                "match_all": ["export complete"],
                                                "match_any": [],
                                                "steps": [{"action": "press", "text": "alt+f4"}],
                                                "note": "Close completed export dialog",
                                            }
                                        ]
                                    }
                                ),
                            },
                        }
                    ]
                }
            # Turn 0: emit a click (triggers popup on Turn 1 -> Delta Vision!)
            if len([c for c in api_calls if "Speculative Branch Planner" not in str(c["messages"][0].get("content", ""))]) == 1:
                return {
                    "choices": [
                        {
                            "finish_reason": "tool_calls",
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "v12_t0",
                                        "type": "function",
                                        "function": {
                                            "name": "desktop",
                                            "arguments": json.dumps(
                                                {
                                                    "current_screen_facts": "",
                                                    "note": "Open popup",
                                                    "steps": [{"action": "click", "x": 200, "y": 200}],
                                                }
                                            ),
                                        },
                                    }
                                ],
                            },
                        }
                    ]
                }
            # Turn 1 (saw delta crop!): emit a slow wait(5000) -> launches async speculative branch planner!
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "v12_t1",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "Exporting...",
                                                "note": "Wait for export",
                                                "steps": [{"action": "wait", "ms": 5000}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        fake_ocr = _FakeOCR([{"text": "Export complete", "x": 500, "y": 500, "w": 120, "h": 20}])
        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            enable_delta_vision=True,
            enable_speculative_branching=True,
            client_fn=fake_v12_client,
            ocr_engine=fake_ocr,
        )
        # Turn 0: full frame
        _, acts0 = agent.predict("Export file", {"screenshot": png_base})
        self.assertEqual(len(acts0), 1)
        self.assertEqual(agent.stats["delta_frames"], 0)
        # Turn 1: localized popup -> delta vision fires! Emits wait(5000) -> launches speculative planner!
        _, acts1 = agent.predict("Export file", {"screenshot": png_popup})
        self.assertIn("time.sleep(5.000)", acts1[0])
        self.assertEqual(agent.stats["delta_frames"], 1)
        # Wait briefly for async speculative thread to finish (simulates VM sleeping 5s)
        assert agent._spec_future is not None
        agent._spec_future.result(timeout=5.0)
        main_calls_before = len([c for c in api_calls if "Speculative Branch Planner" not in str(c["messages"][0].get("content", ""))])
        # Turn 2: screen shows "Export complete" -> speculative hit fires with ZERO main LLM call!
        resp2, acts2 = agent.predict("Export file", {"screenshot": png_full})
        main_calls_after = len([c for c in api_calls if "Speculative Branch Planner" not in str(c["messages"][0].get("content", ""))])
        self.assertEqual(main_calls_after, main_calls_before)
        self.assertEqual(agent.stats["speculative_hits"], 1)
        self.assertIn("[Speculative hit]", resp2)
        self.assertIn("pyautogui.hotkey('alt', 'f4')", acts2[0])

    def test_v13_smart_dual_process_routing_and_safe_defaults(self) -> None:
        # 1. Verify v18 safe defaults (low effort for high-accuracy mega-batching, 1920p, delta & spec off by default)
        args = runner_mod.parse_args([])
        self.assertEqual(args.base_reasoning_effort, "low")
        self.assertEqual(args.full_max_dim, 1920)
        self.assertEqual(args.jpeg_quality, 76)
        self.assertFalse(args.enable_delta_vision)
        self.assertFalse(args.enable_speculative_branching)

        # 2. Verify v15 'smart' mode: Turn 0 -> medium, Turn 1-2 -> low, small-diff GUI clicks/filenames/previews -> none,
        #    actual analytical script ('python3 ...') -> next turn ALWAYS gets 'low' even if next_effort='none'!,
        #    large new GUI screen transition (>=12% diff, non-mechanical) -> 'low', mechanical pagedown -> 'none'!
        effs: list[str] = []
        plan = [
            ({"steps": [{"action": "click", "x": 100, "y": 100}]}),                                                         # s1 (Turn 0) -> medium
            ({"steps": [{"action": "click", "x": 200, "y": 200}]}),                                                         # s2 (Turn 1) -> low
            ({"steps": [{"action": "click", "x": 300, "y": 300}]}),                                                         # s3 (Turn 2) -> low
            ({"steps": [{"action": "type", "text": "Reimbursement_Checklist_Completed.docx", "submit": True}]}),             # s4 (small diff) -> none
            ({"steps": [{"action": "type", "text": "eog /tmp/out.png >/dev/null 2>&1 &", "submit": True}]}),                 # s5 (small diff after filename) -> none
            ({"steps": [{"action": "type", "text": "python3 /tmp/calc.py", "submit": True}], "next_effort": "none"}),        # s6 (small diff after preview '&') -> none
            ({"steps": [{"action": "click", "x": 400, "y": 400}]}),                                                         # s7 (after python3 submit, EVEN WITH next_effort='none'!) -> low
            ({"steps": [{"action": "press", "text": "pagedown"}]}),                                                         # s8 (big new screen transition diff>=0.12 after click!) -> low
            ({"steps": [{"action": "click", "x": 500, "y": 500}]}),                                                         # s9 (after pagedown mechanical reflex, even with big diff!) -> none
        ]

        def fake_smart(body: dict[str, Any]) -> dict[str, Any]:
            idx = len(effs)
            effs.append(body.get("reasoning_effort", ""))
            spec = plan[idx]
            payload: dict[str, Any] = {"current_screen_facts": "", "note": f"s{idx}", "steps": spec["steps"]}
            if "next_effort" in spec:
                payload["next_effort"] = spec["next_effort"]
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"s_{idx}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(payload),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            base_reasoning_effort="smart",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_smart,
            ocr_engine=_FakeOCR([]),
        )
        self.assertEqual(agent.compact_at_messages, 360)
        self.assertEqual(agent.compact_keep_recent, 180)
        self.assertEqual(agent.keep_full_images, 1)
        self.assertFalse(agent.enable_delta_vision)
        self.assertFalse(agent.enable_speculative_branching)
        # Frames 0..6 change only a small box (<12% diff); frames 7 & 8 flip full background (>=12% diff)
        for i in range(len(plan)):
            if i < 7:
                png = _make_png(640, 360, bg=(20, 25, 40), box=(i * 40, 20, i * 40 + 60, 80))
            elif i == 7:
                png = _make_png(640, 360, bg=(200, 210, 220), box=(10, 10, 80, 80))
            else:
                png = _make_png(640, 360, bg=(30, 120, 40), box=(10, 10, 80, 80))
            agent.predict("Save exactly to /home/user/Desktop/form-8843.pdf", {"screenshot": png})
        self.assertEqual(effs, ["medium", "low", "low", "none", "none", "none", "low", "low", "none"])

        # 3. Verify Pre-DONE verification gate embeds verbatim original instruction to prevent output-contract mismatches
        finish_calls = [0]
        seen_tool_texts: list[str] = []

        def fake_finish(body: dict[str, Any]) -> dict[str, Any]:
            for m in body.get("messages", []):
                if m.get("role") == "tool" and "ORIGINAL INSTRUCTION" in str(m.get("content", "")):
                    seen_tool_texts.append(str(m["content"]))
            finish_calls[0] += 1
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"fin_{finish_calls[0]}",
                                    "type": "function",
                                    "function": {
                                        "name": "finish",
                                        "arguments": json.dumps({"status": "done", "summary": "Done"}),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_fin = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_finish,
            ocr_engine=_FakeOCR([]),
        )
        _, acts = agent_fin.predict(
            "Modify /home/user/Desktop/form-8843.pdf in place without renaming.",
            {"screenshot": _make_png(320, 180)},
        )
        self.assertEqual(acts, ["DONE"])
        self.assertTrue(seen_tool_texts)
        self.assertIn("/home/user/Desktop/form-8843.pdf", seen_tool_texts[0])

        # 4. Verify QuotaExhaustedError fail-fast on HTTP 429 usage_limit_reached (zero retry storm!)
        from osworld.agent import QuotaExhaustedError, _post_chat_completions

        calls = [0]

        class _FakeResp:
            status_code = 429
            text = '{"error":{"code":"usage_limit_reached","message":"Your Nexus plan rolling 5-hour usage cap has been reached."}}'

        class _FakeSess:
            def post(self, *_a: Any, **_kw: Any) -> Any:
                calls[0] += 1
                return _FakeResp()

        with self.assertRaises(QuotaExhaustedError):
            _post_chat_completions(
                endpoint="https://example.invalid/v1/chat/completions",
                api_key="test",
                body={"model": "m", "messages": []},
                max_retries=4,
                session=_FakeSess(),
            )
        self.assertEqual(calls[0], 1)
        self.assertEqual(agent.prune_trigger_images, 3)

    def test_v16_theoretical_limit_speed_engine(self) -> None:
        # 1. Verify v16 zero blind post-step sleep and lean image/compaction defaults
        args = runner_mod.parse_args([])
        self.assertEqual(args.sleep_after_execution, 0.0)
        self.assertEqual(args.full_max_dim, 1920)
        self.assertEqual(args.jpeg_quality, 76)

        # 2. Verify 24-step mega-batch compiles cleanly into ONE single compound command
        form_steps: list[dict[str, Any]] = []
        for i in range(10):
            form_steps.append({"action": "click", "x": 200, "y": 150 + i * 60})
            form_steps.append({"action": "type", "text": f"field_val_{i}"})
        form_steps.append({"action": "click", "x": 500, "y": 880})
        self.assertEqual(len(form_steps), 21)
        mega_cmds, _ = compile_desktop_steps(form_steps)
        self.assertEqual(len(mega_cmds), 1)
        compile(mega_cmds[0], "<v16_mega_batch>", "exec")
        with self.assertRaises(ActionCompilationError):
            compile_desktop_steps([{"action": "press", "text": "tab"}] * 25)

        # 3. Verify zero-fork Xlib active-window detection code & 3-column adaptive runtime compile cleanly
        long_paste, _ = compile_desktop_steps(
            [{"action": "type", "text": "https://expenseflow.site.hku.icu/claims/new", "submit": True}]
        )
        compile(long_paste[0], "<v16_xlib_paste>", "exec")
        self.assertIn("get_input_focus", long_paste[0])
        self.assertIn("get_wm_class", long_paste[0])
        self.assertIn("_zw['wait'](1.000, 6, 3, 0.05)", long_paste[0])

        # 4. Verify Pre-DONE verification runs at 'medium' (fast, low-tail audit) while stuck escalates to 'high'
        agent = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            ocr_engine=_FakeOCR([]),
        )
        agent.step_count = 10
        self.assertEqual(
            agent._pick_reasoning_effort(just_used_roi=False, verifying_done=True, force_none=False),
            "medium",
        )
        agent._error_streak = 2
        self.assertEqual(
            agent._pick_reasoning_effort(just_used_roi=False, verifying_done=False, force_none=False),
            "high",
        )

    def test_v17_web_gui_first_and_compaction_balance(self) -> None:
        # 1. Verify v18 prompt & macro planner enforce Direct-GUI-First, Write-Once scripts, and contact sheets
        self.assertIn("Direct-GUI-First", SYSTEM_PROMPT_LINUX_GUI)
        self.assertIn("Write-Once Comprehensive Script", SYSTEM_PROMPT_LINUX_GUI)
        self.assertIn("labeled contact sheets", SYSTEM_PROMPT_LINUX_GUI)
        self.assertIn("<select>", SYSTEM_PROMPT_LINUX_GUI)
        from osworld.agent import MACRO_SYSTEM_PROMPT

        self.assertIn("DIRECT CHROME GUI", MACRO_SYSTEM_PROMPT)

        # 2. Verify restored compaction balance (360 / 180) alongside lean 1-img / trigger=3 vision window
        agent0 = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            ocr_engine=_FakeOCR([]),
        )
        self.assertEqual(agent0.compact_at_messages, 360)
        self.assertEqual(agent0.compact_keep_recent, 180)
        self.assertEqual(agent0.keep_full_images, 1)
        self.assertEqual(agent0.prune_trigger_images, 3)

        # 3. Verify rolling-window Direct-GUI guard catches blatant remote web /api/ calls on turn 1
        #    AND catches soft JS-bundle grepping even across intermediate commands, while NEVER firing on localhost or JS dev tasks!
        effs: list[str] = []
        cmds = [
            "grep -n populateStores confirm.js",
            "python3 /tmp/parse.py",
            "sed -n '1,80p' confirm.js",
            "ls -la",
        ]

        def fake_re(body: dict[str, Any]) -> dict[str, Any]:
            idx = len(effs)
            effs.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"re_{idx}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": f"re {idx}",
                                                "steps": [{"action": "type", "text": cmds[idx], "submit": True}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_re = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_re,
            ocr_engine=_FakeOCR([]),
        )
        for i in range(4):
            png = _make_png(640, 360, bg=(20 + i * 35, 30, 40), box=(i * 120, 40, i * 120 + 180, 320))
            agent_re.predict("Book appointments in Chrome", {"screenshot": png})
        self.assertEqual(effs[3], "high")
        last_u = [m for m in agent_re.messages if m["role"] == "user"][-1]["content"][0]["text"]
        self.assertIn("[Direct-GUI guard]", last_u)

        # Localhost API testing must NOT trigger Direct-GUI guard!
        local_effs: list[str] = []

        def fake_local(body: dict[str, Any]) -> dict[str, Any]:
            idx = len(local_effs)
            local_effs.append(body.get("reasoning_effort", ""))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"loc_{idx}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": f"local {idx}",
                                                "steps": [
                                                    {
                                                        "action": "type",
                                                        "text": f"curl -s http://localhost:5000/api/v{idx}",
                                                        "submit": True,
                                                    }
                                                ],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_loc = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_local,
            ocr_engine=_FakeOCR([]),
        )
        for i in range(3):
            png = _make_png(640, 360, bg=(30 + i * 35, 25, 45), box=(i * 100, 40, i * 100 + 160, 300))
            agent_loc.predict("Test local Flask API", {"screenshot": png})
        self.assertNotIn("high", local_effs)
        last_loc = [m for m in agent_loc.messages if m["role"] == "user"][-1]["content"][0]["text"]
        self.assertNotIn("[Direct-GUI guard]", last_loc)

        # 4. Verify v17.1 native 48x48 micro-patch diff eliminates false stagnation on tiny 12x12 checkboxes!
        png_unchecked = _make_png(1920, 1080, bg=(245, 245, 245))
        # Draw a tiny 12x12 blue checkbox fill right at (350, 654) -> px (672, 706)
        im_chk = Image.open(io.BytesIO(png_unchecked)).convert("RGB")
        ImageDraw.Draw(im_chk).rectangle((666, 700, 678, 712), fill=(30, 100, 240))
        buf_chk = io.BytesIO()
        im_chk.save(buf_chk, format="PNG")
        png_checked = buf_chk.getvalue()
        self.assertLess(frame_diff_ratio(png_unchecked, png_checked), 0.0012)
        self.assertGreater(local_patch_diff_ratio(png_unchecked, png_checked, (350, 654)), 0.03)
        self.assertEqual(local_patch_diff_ratio(png_unchecked, png_checked, (100, 100)), 0.0)

        # 5. Verify v17.1 catches hashed JS bundle fetches (assets/index-*.js) & 4x eog narrow-crop spam!
        eog_cmds = [
            "curl -s https://app.example.org/assets/index-jQ_5e3uT.js -o /tmp/a.js",
            "grep -n nextStep /tmp/a.js",
            "eog /tmp/crop1.png &",
            "eog /tmp/crop2.png &",
            "eog /tmp/crop3.png &",
            "eog /tmp/crop4.png &",
            "ls",
        ]
        seen_eog_msgs: list[str] = []
        eog_idx = [0]

        def fake_eog(body: dict[str, Any]) -> dict[str, Any]:
            i = eog_idx[0]
            eog_idx[0] += 1
            for m in body["messages"]:
                if m.get("role") == "user":
                    seen_eog_msgs.append(str(m.get("content", "")))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"eog_{i}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": f"cmd {i}",
                                                "steps": [{"action": "type", "text": eog_cmds[i], "submit": True}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_eog = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_eog,
            ocr_engine=_FakeOCR([]),
        )
        for i in range(len(eog_cmds)):
            png = _make_png(640, 360, bg=(20 + i * 25, 40, 50), box=(i * 70, 30, i * 70 + 120, 260))
            agent_eog.predict("Inspect table", {"screenshot": png})
        joined_u = "\n".join(seen_eog_msgs)
        self.assertIn("[Direct-GUI guard]", joined_u)
        self.assertIn("[Visual batching guard]", joined_u)

    def test_v18p1_batching_coach_and_efficiency_pacing(self) -> None:
        # 1. 6+ consecutive single-action GUI clicks on the same screen trigger [Batching coach]
        gui_msgs: list[str] = []
        gui_i = [0]

        def fake_single_gui(body: dict[str, Any]) -> dict[str, Any]:
            i = gui_i[0]
            gui_i[0] += 1
            for m in body["messages"]:
                if m.get("role") == "user":
                    gui_msgs.append(str(m.get("content", "")))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"g_{i}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": f"click {i}",
                                                "steps": [{"action": "click", "x": 200 + i * 40, "y": 400}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_g = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_single_gui,
            ocr_engine=_FakeOCR([]),
        )
        self.assertEqual(agent_g.milestone_interval, 35)
        for i in range(7):
            # Small box change (<35% diff) simulates staying on the same web form page
            png = _make_png(640, 360, bg=(240, 240, 240), box=(100 + i * 30, 100, 140 + i * 30, 140))
            agent_g.predict("Fill web form", {"screenshot": png})
        self.assertIn("[Batching coach]", "\n".join(gui_msgs))
        self.assertIn("6+ single-action GUI turns", "\n".join(gui_msgs))

        # 2. 6+ consecutive tiny shell micro-commands trigger shell [Batching coach]
        sh_msgs: list[str] = []
        sh_i = [0]
        micro_cmds = [
            "head -n 20 a.txt",
            "sed -n '21,40p' a.txt",
            "sed -n '41,60p' a.txt",
            "python3 -c 'print(1)'",
            "python3 -c 'print(2)'",
            "python3 -c 'print(3)'",
            "ls",
        ]

        def fake_micro_sh(body: dict[str, Any]) -> dict[str, Any]:
            i = sh_i[0]
            sh_i[0] += 1
            for m in body["messages"]:
                if m.get("role") == "user":
                    sh_msgs.append(str(m.get("content", "")))
            return {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": f"sh_{i}",
                                    "type": "function",
                                    "function": {
                                        "name": "desktop",
                                        "arguments": json.dumps(
                                            {
                                                "current_screen_facts": "",
                                                "note": f"sh {i}",
                                                "steps": [{"action": "type", "text": micro_cmds[i], "submit": True}],
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }

        agent_s = ZipOSWorldAgent(
            model="test-model",
            api_key="test-key",
            enable_macro_planner=False,
            enable_ocr_digests=False,
            client_fn=fake_micro_sh,
            ocr_engine=_FakeOCR([]),
        )
        for i in range(7):
            png = _make_png(640, 360, bg=(20 + i * 10, 20, 30), box=(i * 40, 20, i * 40 + 80, 120))
            agent_s.predict("Analyze files", {"screenshot": png})
        self.assertIn("[Batching coach]", "\n".join(sh_msgs))
        self.assertIn("6+ short shell micro-commands", "\n".join(sh_msgs))

    def test_runner_meta_filter_and_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            meta_path = os.path.join(tmp, "meta.json")
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump({"tasks": ["001", "002", "003"]}, f)
            args = runner_mod.parse_args(
                ["--test_all_meta_path", meta_path, "--task_ids", "001,003", "--num_envs", "2"]
            )
            self.assertEqual(args.action_space, "pyautogui")
            self.assertEqual(args.observation_type, "screenshot")
            meta = runner_mod._load_meta_tasks(args)
            self.assertEqual(meta, {"tasks": ["001", "003"]})

            # Mark 001 complete with score 1.0, leave 003 unfinished
            t1_dir = os.path.join(tmp, "res", "tasks", "001")
            os.makedirs(t1_dir, exist_ok=True)
            with open(os.path.join(t1_dir, "result.txt"), "w", encoding="utf-8") as f:
                f.write("1.0\n")
            with open(os.path.join(t1_dir, "zip_usage.json"), "w", encoding="utf-8") as f:
                json.dump({"prompt_tokens": 1000, "cached_tokens": 600, "completion_tokens": 200, "env_steps": 12}, f)

            pending = runner_mod._filter_unfinished(meta, os.path.join(tmp, "res"))
            self.assertEqual(pending, [("tasks", "003")])

            t3_dir = os.path.join(tmp, "res", "tasks", "003")
            os.makedirs(t3_dir, exist_ok=True)
            with open(os.path.join(t3_dir, "result.txt"), "w", encoding="utf-8") as f:
                f.write("0.5\n")

            summary = runner_mod._summarize_results(meta, os.path.join(tmp, "res"))
            self.assertEqual(summary["completed"], 2)
            self.assertEqual(summary["partial_score_pct"], 75.0)
            self.assertEqual(summary["binary_pass_count"], 1)
            self.assertEqual(summary["binary_pass_pct"], 50.0)
            self.assertEqual(summary["cache_hit_pct"], 60.0)

            report_path = runner_mod._write_diagnostic_report(meta, os.path.join(tmp, "res"), summary)
            report_text = Path(report_path).read_text(encoding="utf-8")
            self.assertIn("Zip OSWorld 2.1 Forensic Batch Report", report_text)
            self.assertIn("tasks/001", report_text)
            self.assertIn("75.00%", report_text)


if __name__ == "__main__":
    unittest.main()
