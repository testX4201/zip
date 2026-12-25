"""Pure-pixel vision utilities for Zip's strict GUI-only OSWorld 2.1 harness.

Ports Zip's Sight.swift global 0..1000 yellow coordinate ruler & hairline grid,
coarse-to-fine ROI cropping, frame-stagnation diffing, and optional host-side
pixel OCR (RapidOCR or Tesseract) — operating strictly on screenshot PNG bytes.
"""

from __future__ import annotations

import base64
import io
import math
import shutil
import subprocess
import threading
from dataclasses import dataclass
from typing import Any, Optional

from PIL import Image, ImageChops, ImageDraw, ImageFont

try:
    import numpy as np  # type: ignore
except Exception:  # pragma: no cover
    np = None

SCREEN_NOTE = (
    "Full desktop screenshot (global coordinates 0 to 1000 from top-left; "
    "yellow x/y axis ticks along all four edges mark exact global positions):"
)
ROI_NOTE_PREFIX = "Zoomed ROI crop covering global desktop coordinates "


def format_roi_note(roi: dict[str, int | float]) -> str:
    x1 = int(round(float(roi["x"])))
    y1 = int(round(float(roi["y"])))
    x2 = int(round(float(roi["x"]) + float(roi["w"])))
    y2 = int(round(float(roi["y"]) + float(roi["h"])))
    return (
        f"{ROI_NOTE_PREFIX}x={x1}..{x2}, y={y1}..{y2} "
        "(yellow axis labels along the edges show exact GLOBAL coordinates). "
        f"ALWAYS pass GLOBAL desktop coordinates (inside x={x1}..{x2}, y={y1}..{y2}) "
        "to desktop(click/move/drag) — NEVER crop-local 0..1000:"
    )


def _nice_step(span: float) -> int:
    if span <= 35:
        return 5
    if span <= 85:
        return 10
    if span <= 170:
        return 20
    if span <= 280:
        return 25
    if span <= 560:
        return 50
    return 100


def _load_font(size: int) -> ImageFont.ImageFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/SFNSMono.ttf",
    ]
    for path in candidates:
        try:
            return ImageFont.truetype(path, size=size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


_FULL_GRID_CACHE: dict[tuple[int, int], Image.Image] = {}
_GRID_CACHE_LOCK = threading.Lock()


def _build_grid_overlay(
    w: int,
    h: int,
    roi: Optional[dict[str, float]] = None,
) -> Image.Image:
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay, "RGBA")

    if roi is None:
        rx, ry, rw, rh = 0.0, 0.0, 1000.0, 1000.0
    else:
        rx = max(0.0, min(1000.0, float(roi["x"])))
        ry = max(0.0, min(1000.0, float(roi["y"])))
        rw = max(1.0, min(1000.0 - rx, float(roi["w"])))
        rh = max(1.0, min(1000.0 - ry, float(roi["h"])))

    step_x = 100 if roi is None else _nice_step(rw)
    step_y = 100 if roi is None else _nice_step(rh)
    line_alpha = 56 if roi is None else 76  # ~0.22 / 0.30
    font_size = max(10, min(14, int(round(min(w, h) / 64.0))))
    font = _load_font(font_size)

    line_color = (0, 240, 255, line_alpha)
    tick_color = (255, 235, 38, 140)
    text_color = (255, 235, 38, 250)
    bg_color = (0, 0, 0, 190)
    line_w = max(1, int(round(w / 1400.0)))

    # Minor half-step edge ticks on full-screen captures
    if roi is None:
        for t in range(50, 1000, 100):
            px = int(round((t / 1000.0) * w))
            draw.rectangle([px, 0, px + line_w - 1, 8], fill=tick_color)
            draw.rectangle([px, h - 8, px + line_w - 1, h], fill=tick_color)
            py = int(round((t / 1000.0) * h))
            draw.rectangle([0, py, 8, py + line_w - 1], fill=tick_color)
            draw.rectangle([w - 8, py, w, py + line_w - 1], fill=tick_color)

    def draw_label(lx: int, ly: int, text: str) -> None:
        bbox = draw.textbbox((0, 0), text, font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        pad = 2
        x0 = max(1, min(w - tw - pad * 2 - 1, lx))
        y0 = max(1, min(h - th - pad * 2 - 1, ly))
        draw.rectangle([x0, y0, x0 + tw + pad * 2, y0 + th + pad * 2], fill=bg_color)
        draw.text((x0 + pad - bbox[0], y0 + pad - bbox[1]), text, fill=text_color, font=font)

    # Vertical lines & x labels along top and bottom edges
    first_x = (int(math.floor(rx / step_x)) + 1) * step_x
    gx = first_x
    while float(gx) < rx + rw - 0.5:
        frac = (float(gx) - rx) / rw
        px = int(round(frac * w))
        draw.rectangle([px, 0, px + line_w - 1, h], fill=line_color)
        lbl = f"x{gx}"
        bbox = draw.textbbox((0, 0), lbl, font=font)
        th = (bbox[3] - bbox[1]) + 4
        draw_label(px + 2, 1, lbl)
        draw_label(px + 2, h - th - 1, lbl)
        gx += step_x

    # Horizontal lines & y labels along left and right edges
    first_y = (int(math.floor(ry / step_y)) + 1) * step_y
    gy = first_y
    while float(gy) < ry + rh - 0.5:
        frac = (float(gy) - ry) / rh
        py = int(round(frac * h))
        draw.rectangle([0, py, w, py + line_w - 1], fill=line_color)
        lbl = f"y{gy}"
        bbox = draw.textbbox((0, 0), lbl, font=font)
        tw = (bbox[2] - bbox[0]) + 4
        th = (bbox[3] - bbox[1]) + 4
        ly = max(th + 3, min(h - th * 2 - 3, py - th // 2))
        draw_label(2, ly, lbl)
        draw_label(w - tw - 2, ly, lbl)
        gy += step_y

    return overlay


def annotate_coordinate_grid(
    image: Image.Image,
    roi: Optional[dict[str, float]] = None,
) -> Image.Image:
    """Draw Zip's subtle cyan hairline grid + bold yellow global 0..1000 axis labels.

    Always operates on a copy; never mutates the caller's image.
    Caches static full-frame RGBA overlays by (w, h) for ~15x faster per-step encoding.
    """
    w, h = image.size
    if w < 64 or h < 64:
        return image.copy()

    if roi is None:
        key = (w, h)
        with _GRID_CACHE_LOCK:
            overlay = _FULL_GRID_CACHE.get(key)
        if overlay is None:
            overlay = _build_grid_overlay(w, h, roi=None)
            with _GRID_CACHE_LOCK:
                if len(_FULL_GRID_CACHE) > 8:
                    _FULL_GRID_CACHE.clear()
                _FULL_GRID_CACHE[key] = overlay
    else:
        overlay = _build_grid_overlay(w, h, roi=roi)

    out = image.convert("RGB")
    if out is image:
        out = image.copy()
    out.paste(overlay, (0, 0), overlay)
    return out


def _resize_max_dim(img: Image.Image, max_dim: int, upscale: bool = False) -> Image.Image:
    w, h = img.size
    longest = max(w, h)
    if longest == 0:
        return img
    if not upscale and longest <= max_dim:
        return img
    scale = max_dim / float(longest)
    if upscale and scale < 1.0:
        pass
    nw = max(64, int(round(w * scale)))
    nh = max(64, int(round(h * scale)))
    if nw == w and nh == h:
        return img
    return img.resize((nw, nh), Image.Resampling.LANCZOS)


def _encode_jpeg_data_url(img: Image.Image, quality: int = 84) -> str:
    buf = io.BytesIO()
    rgb = img if img.mode == "RGB" else img.convert("RGB")
    rgb.save(buf, format="JPEG", quality=quality, optimize=False)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


def open_screenshot_bytes(png_bytes: bytes) -> Image.Image:
    return Image.open(io.BytesIO(png_bytes)).convert("RGB")


def encode_full_frame(
    png_bytes: bytes | Image.Image,
    *,
    max_dim: int = 1920,
    quality: int = 88,
    grid: bool = True,
) -> tuple[str, tuple[int, int]]:
    """Encode full screenshot PNG bytes (or pre-decoded RGB Image) into a JPEG data URL with Zip's global 0..1000 grid."""
    raw = png_bytes if isinstance(png_bytes, Image.Image) else open_screenshot_bytes(png_bytes)
    orig_size = raw.size
    resized = _resize_max_dim(raw, max_dim=max_dim, upscale=False)
    annotated = annotate_coordinate_grid(resized, roi=None) if grid else resized
    return _encode_jpeg_data_url(annotated, quality=quality), orig_size


def clamp_roi(roi: dict[str, Any]) -> dict[str, float]:
    rx = max(0.0, min(995.0, float(roi.get("x", 0.0))))
    ry = max(0.0, min(995.0, float(roi.get("y", 0.0))))
    rw = max(5.0, min(1000.0 - rx, float(roi.get("w", 250.0))))
    rh = max(5.0, min(1000.0 - ry, float(roi.get("h", 250.0))))
    return {"x": rx, "y": ry, "w": rw, "h": rh}


def crop_roi_with_grid(
    png_bytes: bytes,
    roi: dict[str, Any],
    *,
    max_dim: int = 1152,
    quality: int = 88,
    grid: bool = True,
    mark_point: Optional[tuple[float, float]] = None,
) -> dict[str, Any]:
    """Crop a 0..1000 ROI from the raw screenshot, upscale crisply, and draw GLOBAL ticks.

    If `mark_point=(gx, gy)` is given (in global 0..1000 coordinates), draws a crisp red
    crosshair showing where the previous click landed so stagnation misses self-correct in 1 step.
    """
    raw = open_screenshot_bytes(png_bytes)
    w, h = raw.size
    clamped = clamp_roi(roi)

    px1 = max(0, min(w - 2, int(round((clamped["x"] / 1000.0) * w))))
    py1 = max(0, min(h - 2, int(round((clamped["y"] / 1000.0) * h))))
    px2 = max(px1 + 2, min(w, int(round(((clamped["x"] + clamped["w"]) / 1000.0) * w))))
    py2 = max(py1 + 2, min(h, int(round(((clamped["y"] + clamped["h"]) / 1000.0) * h))))

    # Reflect exact integer pixel crop back into global 0..1000 coordinates so labels are pixel-true
    exact_roi = {
        "x": (px1 / float(w)) * 1000.0,
        "y": (py1 / float(h)) * 1000.0,
        "w": ((px2 - px1) / float(w)) * 1000.0,
        "h": ((py2 - py1) / float(h)) * 1000.0,
    }
    crop = raw.crop((px1, py1, px2, py2))
    # Upscale small crops up to max_dim (capped at 4x so tiny icons stay sharp without bloating)
    target_dim = min(max_dim, max(crop.size) * 4)
    zoomed = _resize_max_dim(crop, max_dim=max(256, target_dim), upscale=True)
    annotated = annotate_coordinate_grid(zoomed, roi=exact_roi) if grid else zoomed
    if mark_point is not None and exact_roi["w"] > 0 and exact_roi["h"] > 0:
        mx, my = float(mark_point[0]), float(mark_point[1])
        if (
            exact_roi["x"] <= mx <= exact_roi["x"] + exact_roi["w"]
            and exact_roi["y"] <= my <= exact_roi["y"] + exact_roi["h"]
        ):
            aw, ah = annotated.size
            cx = int(round(((mx - exact_roi["x"]) / exact_roi["w"]) * aw))
            cy = int(round(((my - exact_roi["y"]) / exact_roi["h"]) * ah))
            draw = ImageDraw.Draw(annotated)
            r = max(10, min(20, int(round(min(aw, ah) * 0.03))))
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(255, 48, 48), width=3)
            draw.line([cx - r - 6, cy, cx + r + 6, cy], fill=(255, 48, 48), width=2)
            draw.line([cx, cy - r - 6, cx, cy + r + 6], fill=(255, 48, 48), width=2)
    return {
        "data_url": _encode_jpeg_data_url(annotated, quality=quality),
        "roi": exact_roi,
        "note": format_roi_note(exact_roi),
        "pixel_box": (px1, py1, px2, py2),
        "screen_size": (w, h),
    }


def frame_diff_ratio(
    prev_png: Optional[bytes | Image.Image],
    cur_png: Optional[bytes | Image.Image],
) -> float:
    """Return fraction of downsampled pixels that meaningfully changed (0.0 .. 1.0)."""
    if prev_png is None or cur_png is None:
        return 1.0
    if isinstance(prev_png, (bytes, bytearray)) and isinstance(cur_png, (bytes, bytearray)):
        if not prev_png or not cur_png:
            return 1.0
        if prev_png == cur_png:
            return 0.0
    img_a = prev_png if isinstance(prev_png, Image.Image) else open_screenshot_bytes(prev_png)
    img_b = cur_png if isinstance(cur_png, Image.Image) else open_screenshot_bytes(cur_png)
    a = img_a.convert("L").resize((160, 90), Image.Resampling.BILINEAR)
    b = img_b.convert("L").resize((160, 90), Image.Resampling.BILINEAR)
    if np is not None:
        arr_a = np.asarray(a, dtype=np.int16)
        arr_b = np.asarray(b, dtype=np.int16)
        diff = np.abs(arr_a - arr_b)
        changed = float(np.mean(diff >= 12))
        return round(changed, 5)
    diff_img = ImageChops.difference(a, b)
    hist = diff_img.histogram()
    total = sum(hist) or 1
    changed_px = sum(hist[12:])
    return round(changed_px / float(total), 5)


def changed_region_roi(
    prev_img: Optional[bytes | Image.Image],
    cur_img: Optional[bytes | Image.Image],
    *,
    pad_norm: float = 65.0,
    min_w: float = 280.0,
    min_h: float = 190.0,
    max_area_frac: float = 0.38,
) -> Optional[dict[str, float]]:
    """Return a padded global 0..1000 ROI enclosing all changed pixels when change is localized (< max_area_frac).

    Enables FlashCUA-style delta-region vision over standard APIs: sends a sharp native-1080p crop
    of only the changed dialog/popup/terminal area (~3x fewer vision tokens) while the recent
    full frame stays cached in KV prefix. Returns None when change is tiny/empty or covers >= max_area_frac.
    """
    if prev_img is None or cur_img is None or np is None:
        return None
    img_a = prev_img if isinstance(prev_img, Image.Image) else open_screenshot_bytes(prev_img)
    img_b = cur_img if isinstance(cur_img, Image.Image) else open_screenshot_bytes(cur_img)
    if img_a.size != img_b.size:
        return None
    gw, gh = 160, 90
    a = np.asarray(img_a.convert("L").resize((gw, gh), Image.Resampling.BILINEAR), dtype=np.int16)
    b = np.asarray(img_b.convert("L").resize((gw, gh), Image.Resampling.BILINEAR), dtype=np.int16)
    mask = np.abs(a - b) >= 14
    # Ignore top 3% Ubuntu status bar clock ticks when isolating change bounds
    mask[:3, :] = False
    changed_frac = float(np.mean(mask))
    if changed_frac < 0.0008 or changed_frac >= max_area_frac:
        return None
    ys, xs = np.where(mask)
    if xs.size == 0:
        return None
    x1 = max(0.0, (float(xs.min()) / gw) * 1000.0 - pad_norm)
    y1 = max(0.0, (float(ys.min()) / gh) * 1000.0 - pad_norm)
    x2 = min(1000.0, ((float(xs.max()) + 1.0) / gw) * 1000.0 + pad_norm)
    y2 = min(1000.0, ((float(ys.max()) + 1.0) / gh) * 1000.0 + pad_norm)
    rw = x2 - x1
    rh = y2 - y1
    if rw < min_w:
        extra = (min_w - rw) / 2.0
        x1 = max(0.0, x1 - extra)
        x2 = min(1000.0, x1 + min_w)
        x1 = max(0.0, x2 - min_w)
        rw = x2 - x1
    if rh < min_h:
        extra = (min_h - rh) / 2.0
        y1 = max(0.0, y1 - extra)
        y2 = min(1000.0, y1 + min_h)
        y1 = max(0.0, y2 - min_h)
        rh = y2 - y1
    if (rw / 1000.0) * (rh / 1000.0) > max_area_frac:
        return None
    return {"x": round(x1, 1), "y": round(y1, 1), "w": round(rw, 1), "h": round(rh, 1)}


def local_patch_diff_ratio(
    prev_png: Optional[bytes | Image.Image],
    cur_png: Optional[bytes | Image.Image],
    point: Optional[tuple[float, float]],
    *,
    radius_norm: float = 50.0,
) -> float:
    """Return max changed-pixel fraction around global 0..1000 `point` (neighborhood + native 48x48 micro-box).

    Eliminates false-positive stagnation when a click toggles a tiny 12x12 checkbox, radio button,
    pill, caret, or small menu icon whose global diff is <0.001 and downsampled patch diff is <0.003.
    """
    if prev_png is None or cur_png is None or point is None:
        return 1.0
    if isinstance(prev_png, (bytes, bytearray)) and isinstance(cur_png, (bytes, bytearray)):
        if not prev_png or not cur_png:
            return 1.0
        if prev_png == cur_png:
            return 0.0
    raw_a = prev_png if isinstance(prev_png, Image.Image) else open_screenshot_bytes(prev_png)
    raw_b = cur_png if isinstance(cur_png, Image.Image) else open_screenshot_bytes(cur_png)
    if raw_a.size != raw_b.size:
        return 1.0
    sw, sh = raw_a.size
    gx, gy = float(point[0]), float(point[1])
    x1 = max(0, min(sw - 4, int(round(((gx - radius_norm) / 1000.0) * sw))))
    y1 = max(0, min(sh - 4, int(round(((gy - radius_norm) / 1000.0) * sh))))
    x2 = max(x1 + 4, min(sw, int(round(((gx + radius_norm) / 1000.0) * sw))))
    y2 = max(y1 + 4, min(sh, int(round(((gy + radius_norm) / 1000.0) * sh))))

    pa = raw_a.crop((x1, y1, x2, y2)).convert("L").resize((96, 54), Image.Resampling.BILINEAR)
    pb = raw_b.crop((x1, y1, x2, y2)).convert("L").resize((96, 54), Image.Resampling.BILINEAR)

    # Native-resolution 48x48 micro-box right on the click target (zero downscaling):
    # a 12x12 checkbox toggle changes ~5% of pixels here while a missed click on static bg changes 0%.
    cx = max(0, min(sw - 1, int(round((gx / 1000.0) * sw))))
    cy = max(0, min(sh - 1, int(round((gy / 1000.0) * sh))))
    mx1, my1 = max(0, cx - 24), max(0, cy - 24)
    mx2, my2 = min(sw, max(mx1 + 4, cx + 24)), min(sh, max(my1 + 4, cy + 24))
    ma = raw_a.crop((mx1, my1, mx2, my2)).convert("L")
    mb = raw_b.crop((mx1, my1, mx2, my2)).convert("L")

    if np is not None:
        patch_diff = float(np.mean(np.abs(np.asarray(pa, dtype=np.int16) - np.asarray(pb, dtype=np.int16)) >= 10))
        micro_diff = float(np.mean(np.abs(np.asarray(ma, dtype=np.int16) - np.asarray(mb, dtype=np.int16)) >= 12))
        return round(max(patch_diff, micro_diff), 5)
    diff_img = ImageChops.difference(pa, pb)
    hist = diff_img.histogram()
    patch_diff = sum(hist[10:]) / float(sum(hist) or 1)
    mdiff_img = ImageChops.difference(ma, mb)
    mhist = mdiff_img.histogram()
    micro_diff = sum(mhist[12:]) / float(sum(mhist) or 1)
    return round(max(patch_diff, micro_diff), 5)


@dataclass
class OCRLabel:
    text: str
    x: int
    y: int
    w: int
    h: int
    score: float = 1.0

    def to_dict(self) -> dict[str, Any]:
        return {"text": self.text, "x": self.x, "y": self.y, "w": self.w, "h": self.h}


class HostOCR:
    """Host-side pure-pixel OCR (RapidOCR -> Tesseract CLI -> disabled fallback).

    Reads only screenshot PNG bytes and returns text centroids in GLOBAL 0..1000 coordinates.
    """

    def __init__(self, backend: str = "auto") -> None:
        self._requested = backend
        self._backend: Optional[str] = None
        self._rapid = None
        self._initialized = False
        self._lock = threading.Lock()

    def _init_backend(self) -> None:
        if self._initialized:
            return
        with self._lock:
            if self._initialized:
                return
            self._initialized = True
            if self._requested == "none":
                self._backend = "none"
                return

            if self._requested in ("auto", "tesseract"):
                if shutil.which("tesseract"):
                    self._backend = "tesseract"
                    return
                if self._requested == "tesseract":
                    self._backend = "none"
                    return

            if self._requested in ("auto", "rapidocr"):
                try:
                    from rapidocr_onnxruntime import RapidOCR  # type: ignore

                    # Pin ONNXRuntime to 1 intra/inter thread so parallel worker processes
                    # never oversubscribe host CPU cores alongside KVM/QEMU VMs.
                    try:
                        self._rapid = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
                    except TypeError:
                        self._rapid = RapidOCR()
                    self._backend = "rapidocr"
                    return
                except Exception:
                    if self._requested == "rapidocr":
                        self._backend = "none"
                        return

            self._backend = "none"

    @property
    def backend_name(self) -> str:
        self._init_backend()
        return self._backend or "none"

    def recognize(
        self,
        png_bytes: bytes,
        *,
        roi: Optional[dict[str, Any]] = None,
        near: Optional[tuple[float, float]] = None,
        limit: int = 32,
        max_full_dim: int = 0,
    ) -> list[dict[str, Any]]:
        self._init_backend()
        if self._backend == "none":
            return []

        raw = open_screenshot_bytes(png_bytes)
        sw, sh = raw.size
        if roi is not None:
            clamped = clamp_roi(roi)
            px1 = max(0, min(sw - 2, int(round((clamped["x"] / 1000.0) * sw))))
            py1 = max(0, min(sh - 2, int(round((clamped["y"] / 1000.0) * sh))))
            px2 = max(px1 + 2, min(sw, int(round(((clamped["x"] + clamped["w"]) / 1000.0) * sw))))
            py2 = max(py1 + 2, min(sh, int(round(((clamped["y"] + clamped["h"]) / 1000.0) * sh))))
            work = raw.crop((px1, py1, px2, py2))
            off_x, off_y = px1, py1
        else:
            work = raw
            off_x, off_y = 0, 0

        # Optionally downscale full-frame OCR digests (e.g. 1280px); avoid expensive 2x upscaling
        # for RapidOCR on CPU-only hosts (only upscale small crops when using tesseract).
        scale = 1.0
        if roi is not None and self._backend == "tesseract" and max(work.size) < 700:
            scale = 2.0
            work = work.resize(
                (int(work.size[0] * scale), int(work.size[1] * scale)),
                Image.Resampling.LANCZOS,
            )
        elif roi is None and max_full_dim > 0 and max(work.size) > max_full_dim:
            scale = max_full_dim / float(max(work.size))
            work = work.resize(
                (max(64, int(round(work.size[0] * scale))), max(64, int(round(work.size[1] * scale)))),
                Image.Resampling.LANCZOS,
            )

        labels: list[OCRLabel] = []
        try:
            if self._backend == "rapidocr" and self._rapid is not None:
                arr = np.asarray(work) if np is not None else work
                with self._lock:
                    res, _ = self._rapid(arr)
                if res:
                    for item in res:
                        if not item or len(item) < 2:
                            continue
                        poly, text = item[0], str(item[1] or "").strip()
                        score = float(item[2]) if len(item) >= 3 and item[2] is not None else 1.0
                        if not text or score < 0.45:
                            continue
                        xs = [float(p[0]) / scale + off_x for p in poly]
                        ys = [float(p[1]) / scale + off_y for p in poly]
                        cx = int(round(((min(xs) + max(xs)) / 2.0 / sw) * 1000.0))
                        cy = int(round(((min(ys) + max(ys)) / 2.0 / sh) * 1000.0))
                        bw = max(1, int(round(((max(xs) - min(xs)) / sw) * 1000.0)))
                        bh = max(1, int(round(((max(ys) - min(ys)) / sh) * 1000.0)))
                        labels.append(OCRLabel(text=text[:80], x=cx, y=cy, w=bw, h=bh, score=score))
            elif self._backend == "tesseract":
                buf = io.BytesIO()
                work.save(buf, format="PNG")
                proc = subprocess.run(
                    ["tesseract", "stdin", "stdout", "--psm", "11", "tsv"],
                    input=buf.getvalue(),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    timeout=6,
                    check=False,
                )
                if proc.returncode == 0:
                    lines = proc.stdout.decode("utf-8", errors="ignore").splitlines()
                    for line in lines[1:]:
                        cols = line.split("\t")
                        if len(cols) < 12:
                            continue
                        text = cols[11].strip()
                        try:
                            conf = float(cols[10])
                            left = float(cols[6]) / scale + off_x
                            top = float(cols[7]) / scale + off_y
                            bw_px = float(cols[8]) / scale
                            bh_px = float(cols[9]) / scale
                        except ValueError:
                            continue
                        if not text or conf < 35.0 or bw_px <= 0 or bh_px <= 0:
                            continue
                        cx = int(round(((left + bw_px / 2.0) / sw) * 1000.0))
                        cy = int(round(((top + bh_px / 2.0) / sh) * 1000.0))
                        bw = max(1, int(round((bw_px / sw) * 1000.0)))
                        bh = max(1, int(round((bh_px / sh) * 1000.0)))
                        labels.append(
                            OCRLabel(text=text[:80], x=cx, y=cy, w=bw, h=bh, score=conf / 100.0)
                        )
        except Exception:
            return []

        if near is not None:
            nx, ny = float(near[0]), float(near[1])
            labels.sort(key=lambda item: math.hypot(item.x - nx, item.y - ny))
        else:
            labels.sort(key=lambda item: (item.y, item.x))

        return [item.to_dict() for item in labels[:limit]]

    def extract_screen_digest(
        self,
        png_bytes: bytes,
        *,
        max_chars: int = 1200,
        max_lines: int = 38,
    ) -> str:
        """Extract a compact top-to-bottom visible text digest strictly from screenshot PNG bytes.

        Used to preserve screen knowledge when older screenshots are pruned from context so
        long-horizon trajectories never suffer visual amnesia across emails, PDFs, or terminals.
        """
        labels = self.recognize(png_bytes, roi=None, near=None, limit=180, max_full_dim=1280)
        if not labels:
            return ""

        # Group OCR items into visual rows by global y-center proximity
        rows: list[list[dict[str, Any]]] = []
        row_ys: list[float] = []
        for item in sorted(labels, key=lambda it: (int(it.get("y", 0)), int(it.get("x", 0)))):
            txt = str(item.get("text") or "").strip()
            if not txt:
                continue
            cy = float(item.get("y", 0))
            if rows and abs(cy - row_ys[-1]) <= 13.0:
                rows[-1].append(item)
                row_ys[-1] = (row_ys[-1] * (len(rows[-1]) - 1) + cy) / len(rows[-1])
            else:
                rows.append([item])
                row_ys.append(cy)

        lines_out: list[str] = []
        seen_recent: set[str] = set()
        for row in rows:
            row.sort(key=lambda it: int(it.get("x", 0)))
            joined = "  ".join(str(it.get("text") or "").strip() for it in row if str(it.get("text") or "").strip())
            joined = " ".join(joined.split())
            if not joined or joined in seen_recent:
                continue
            seen_recent.add(joined)
            lines_out.append(joined)
            if len(lines_out) >= max_lines:
                break

        digest = "\n".join(lines_out).strip()
        if len(digest) > max_chars:
            digest = digest[: max(0, max_chars - 3)].rstrip() + "..."
        return digest
