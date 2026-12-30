"""Executable renderer capabilities, not claims about trained model quality."""
from copy import deepcopy
import math
import unicodedata

MAX_AUDIO_SAMPLE_FRAMES = 44100 * 180
MAX_VIDEO_PIXEL_FRAMES = 1920 * 1080 * 30 * 60
MAX_SOURCE_IMAGE_PIXELS = 4096 * 4096

CAPABILITIES = {
    "audio": {
        "renderer": "digital-gpu-parametric-synth",
        "trained": False, "kind": "synthesis",
        "compute": {
            "facade": "MediaDigitalGPU (extends existing DigitalGPU)",
            "substrate": "software NumPy / compiled CPU SIMD, not physical GPU",
            "dispatched": ["oscillators", "native filters", "ADSR", "noise",
                           "biquad_df2", "rms_compress", "stereo_width",
                           "convolve_reverb", "mix_buses", "normalize_stereo",
                           "tpdf_dither", "pcm16", "sidechain", "fade_stereo",
                           "stamp_stereo", "scale", "add", "subtract", "multiply",
                           "clip", "linear_envelope", "unison_parameters",
                           "decay_envelope", "piano_damp", "prepare_ir",
                           "rms_envelope", "delay", "glitch", "rbj_coefficients"],
            "remaining_host_numerical": [
                "note frequency/arrangement/velocity calculations and RNG",
            ],
            "host_support": ["WAV container encoding/decoding",
                             "buffer allocation, casting, slicing, interleaving",
                             "note/chunk scheduling and scalar control metadata"],
            "dedicated_signal_math_on_facade": True,
            "dispatch_scope": "render_audio -> render_full_track -> render_stems and WAV quantization",
            "outside_dispatch_scope": ["legacy STFT/HPSS analysis",
                                       "standalone stem normalization/MIDI export"],
            "all_math_on_facade": False,
        },
        "instruments": ["ensemble", "piano", "synth", "bass", "drums"],
        "arrangements": ["structured", "loop"],
        "mastering": ["none", "streaming"],
        "streaming_mastering": {"target_lufs": -16, "tolerance_lu": 1, "true_peak_ceiling_dbtp": -1,
                                "minimum_duration_seconds": 1},
        "max_sample_frames": MAX_AUDIO_SAMPLE_FRAMES,
        "duration_seconds": [0.05, 300],
        "limitations": ["Piano is additive synthesis, not a sampled acoustic piano.",
                        "No vocals, reference imitation, or arbitrary instruments."],
    },
    "image": {
        "renderer": "pil-typographic-poster-v1",
        "trained": False, "kind": "layout",
        "compute": {
            "facade": "MediaDigitalGPU",
            "dispatched": ["gradient_rgb", "grain_rgb"],
            "remaining_host_numerical": ["accent color interpolation and placement",
                                         "PIL resizing, compositing and glyph rasterization"],
            "host_support": ["PIL text/layout and native image codecs",
                             "proportional layout canvas and Lanczos thumbnail downsampling"],
            "all_math_on_facade": False,
        },
        "modes": ["poster", "supplied_background"],
        "max_headline_characters": 280,
        "max_source_pixels": MAX_SOURCE_IMAGE_PIXELS,
        "dimensions": [32, 4096],
        "limitations": ["Prompt is layout copy, not subject generation.",
                        "Small exports are full-layout thumbnails; tiny typography may not be legible.",
                        "Supplied background is resized/composited, not reference-conditioned.",
                        "No photorealism, arbitrary visual styles, or subject synthesis."],
    },
    "video": {
        "renderer": "pil-ffmpeg-procedural",
        "trained": False, "kind": "procedural",
        "compute": {
            "facade": "MediaDigitalGPU",
            "dispatched": ["gradient_rgb (including solid fill)"],
            "remaining_host_numerical": ["FFmpeg visual filters, text animation and timing",
                                         "legacy radial/plasma/grade/grain paths outside dedicated controls"],
            "host_support": ["PIL raster packing", "FFmpeg native encode/decode/mux"],
            "all_math_on_facade": False,
        },
        "continuity": ["single_scene", "storyboard"],
        "storyboard_scenes": [2, 8],
        "storyboard_max_duration_seconds": 60,
        "max_headline_characters": 280,
        "max_pixel_frames": MAX_VIDEO_PIXEL_FRAMES,
        "production": {
            "version": 1, "scenes": [1, 8], "duration_seconds": [.5, 60],
            "inputs": ["authored_copy", "still_images", "logo"],
            "audio": ["instrumental_synthesis", "local_synthetic_narration"],
            "transitions": ["fade", "dissolve", "wipeleft", "fadeblack"],
            "image_bytes_per_asset": 4 * 1024 * 1024,
            "image_bytes_total": 8 * 1024 * 1024,
            "learned_subject_generation": False,
        },
        "backgrounds": ["solid", "gradient"],
        "duration_seconds": [0.05, 300],
        "dimensions": [32, 1920],
        "limitations": ["Animated promotional layout, not trained text-to-video.",
                        "Single-scene or text storyboard sequencing; no character/reference identity.",
                        "No arbitrary subject, style or camera generation."],
    },
}


# What the owner's trained creative model adds to each kind of work.
CREATIVE_MODEL = {
    "audio": {"kind": "composition", "styles": ["trap", "drill", "boombap", "lofi", "rnb", "house", "techno", "afrobeat",
                                                "pop", "ambient", "cinematic", "reggaeton", "synthwave"],
              "limitations": ["Instrumental only: no singing or speech.",
                              "Genres and instruments outside its lessons are played by the synthesizer."]},
    "image": {"kind": "illustration", "scenes": ["city", "mountains", "ocean", "desert", "forest", "space", "road", "clouds",
                                                 "field", "street", "waves", "shapes", "flow", "rays", "portrait", "object"],
              "limitations": ["Painted scenes and objects from its lessons; no photographs, real people or logos."]},
    "video": {"kind": "animated_illustration",
              "limitations": ["Moving painted scenes; no filmed footage, real people or lip movement."]},
}


def capabilities(modality=None, *, used=None):
    """Return detached metadata safe to serialize to clients.

    ``used`` tells whether the creative model made one particular result. Without
    it the answer describes what the running service can do.
    """
    def one(name):
        described = deepcopy(CAPABILITIES[name])
        if used is None:
            from ai_model.studio.model import makes
            by_model = makes(name)
        else:
            by_model = used
        if by_model and name in CREATIVE_MODEL:
            described.update(renderer="maxcore-studio", trained=True, stands_in=CAPABILITIES[name]["renderer"],
                             **deepcopy(CREATIVE_MODEL[name]))
        return described
    return {name: one(name) for name in CAPABILITIES} if modality is None else one(modality)


def finite_number(value, name, low, high):
    if isinstance(value, bool):
        raise ValueError(f"{name} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"{name} must be a number") from None
    if not math.isfinite(number) or not low <= number <= high:
        raise ValueError(f"{name} must be between {low} and {high}")
    return number


def bounded_text(value, name, maximum):
    if not isinstance(value, str) or len(value) > maximum:
        raise ValueError(f"{name} must be text of at most {maximum} characters")
    if any(unicodedata.category(char) in {"Cc", "Cs"} and char not in "\n\r\t" for char in value):
        raise ValueError(f"{name} contains unsupported control characters")
    return value


def choice(value, name, supported):
    if not isinstance(value, str) or value not in supported:
        raise ValueError(f"Unsupported {name}")
    return value


def dimensions(width, height, maximum=4096, even=False):
    values = []
    for name, value in (("width", width), ("height", height)):
        number = finite_number(value, name, 32, maximum)
        if not number.is_integer() or (even and int(number) % 2):
            raise ValueError(f"{name} must be an {'even ' if even else ''}integer")
        values.append(int(number))
    return tuple(values)


def reject_semantic_controls(*, subject=None, reference=None, style=None):
    for name, value in (("subject", subject), ("reference", reference), ("style", style)):
        if value is not None and value != "":
            raise ValueError(f"Unsupported {name}: this renderer is procedural, not a trained subject/reference/style generator")