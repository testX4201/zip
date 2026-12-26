"""Zip strict GUI-only harness for OSWorld 2.1 (xlang-ai/OSWorld-V2).

Pure screenshot-in (`obs["screenshot"]`), pyautogui-out (`action_space="pyautogui"`).
Zero guest shell, zero Chrome CDP, zero accessibility tree.
"""

from .actions import (
    KEYBOARD_KEYS,
    ActionCompilationError,
    compile_desktop_step,
    compile_desktop_steps,
    norm_to_px,
    normalize_key,
    parse_chord,
)
from .agent import ZipOSWorldAgent
from .compaction import OCR_DIGEST_HEADER, compact_trajectory, count_active_images, prune_old_images
from .fast_path import (
    build_fast_content_steps,
    classify_fast_path,
    generate_ai_fill_text,
    generate_fast_content,
    is_safe_fast_candidate,
)
from .loop_breaker import (
    LoopBreaker,
    LoopDetection,
    evaluate_finish_gate,
    redact_secrets,
    semantic_action_signature,
    visual_state_key,
)
from .prompt import SYSTEM_PROMPT_LINUX_GUI, build_gui_tools
from .vision import (
    ROI_NOTE_PREFIX,
    SCREEN_NOTE,
    HostOCR,
    annotate_coordinate_grid,
    changed_region_roi,
    crop_roi_with_grid,
    encode_full_frame,
    format_roi_note,
    frame_diff_ratio,
    local_patch_diff_ratio,
)

__all__ = [
    "ActionCompilationError",
    "HostOCR",
    "KEYBOARD_KEYS",
    "LoopBreaker",
    "LoopDetection",
    "OCR_DIGEST_HEADER",
    "ROI_NOTE_PREFIX",
    "SCREEN_NOTE",
    "SYSTEM_PROMPT_LINUX_GUI",
    "ZipOSWorldAgent",
    "annotate_coordinate_grid",
    "build_fast_content_steps",
    "build_gui_tools",
    "changed_region_roi",
    "classify_fast_path",
    "compact_trajectory",
    "compile_desktop_step",
    "compile_desktop_steps",
    "count_active_images",
    "crop_roi_with_grid",
    "encode_full_frame",
    "evaluate_finish_gate",
    "format_roi_note",
    "frame_diff_ratio",
    "generate_ai_fill_text",
    "generate_fast_content",
    "is_safe_fast_candidate",
    "local_patch_diff_ratio",
    "norm_to_px",
    "normalize_key",
    "parse_chord",
    "prune_old_images",
    "redact_secrets",
    "semantic_action_signature",
    "visual_state_key",
]
