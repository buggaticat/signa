"""Noima — a local-first Swiss sign-language learning prototype.

The real spoken-to-signed pipeline can be connected behind ``create_translation``.
This repository does not include licensed lexicon pose data, so the default provider
returns deterministic procedural motion and labels it honestly in the UI.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import threading
import time
import unicodedata
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.request import Request, urlopen

from flask import Flask, jsonify, render_template, request, send_from_directory

from lexicon_service import SignSuisseLexicon


BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, template_folder="templates", static_folder="static")
app.config.update(MAX_CONTENT_LENGTH=40 * 1024 * 1024, JSON_SORT_KEYS=False)

WRITTEN_LANGUAGES = {"de": "German", "fr": "French", "it": "Italian"}
SIGNED_LANGUAGES = {
    "sgg": "Swiss German Sign Language",
    "ssr": "Swiss French Sign Language",
    "slf": "Swiss Italian Sign Language",
}
LANGUAGE_PAIRS = {
    f"{source}-{target}": {
        "source": source,
        "target": target,
        "source_name": source_name,
        "target_name": target_name,
    }
    for source, source_name in WRITTEN_LANGUAGES.items()
    for target, target_name in SIGNED_LANGUAGES.items()
}

STOP_WORDS = {
    "de": {"der", "die", "das", "ein", "eine", "ist", "sind", "zu"},
    "fr": {"le", "la", "les", "un", "une", "est", "sont", "de"},
    "it": {"il", "lo", "la", "i", "gli", "un", "una", "e", "sono"},
}

KNOWN = {
    "de": {"hallo", "guten", "morgen", "danke", "bitte", "ich", "du", "wir", "lernen", "schweiz", "heute", "wie", "geht", "gut", "name", "mein", "liebe"},
    "fr": {"bonjour", "bonsoir", "merci", "salut", "je", "tu", "nous", "apprendre", "suisse", "aujourd'hui", "comment", "ca", "va", "bien", "nom", "mon", "aime"},
    "it": {"ciao", "buongiorno", "grazie", "prego", "io", "tu", "noi", "imparare", "svizzera", "oggi", "come", "stai", "bene", "nome", "mio", "amo"},
}


@dataclass
class Job:
    id: str
    state: str = "queued"
    progress: int = 4
    stage: str = "Preparing translation"
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    result: dict[str, Any] | None = None
    error: str | None = None


JOBS: dict[str, Job] = {}
CACHE: dict[str, dict[str, Any]] = {}
LOCK = threading.Lock()
LEXICON_LOCK = threading.Lock()
LEXICON_SERVICE: SignSuisseLexicon | None = None
TRANSLATOR_LOCK = threading.Lock()
JIGSAWSTACK_TRANSLATOR: "JigsawStackTranslator | None" = None
JIGSAWSTACK_TRANSLATOR_CONFIG: tuple[str, str] | None = None

JIGSAWSTACK_TRANSLATE_URL = "https://api.jigsawstack.com/v1/ai/translate"


class TranslationServiceError(RuntimeError):
    """A safe error to return when the external translation provider fails."""


class JigsawStackTranslator:
    """Small adapter around JigsawStack Text Translate with auto-detection."""

    def __init__(self, api_key: str, endpoint: str = JIGSAWSTACK_TRANSLATE_URL) -> None:
        self.api_key = api_key
        self.endpoint = endpoint

    def translate_to(self, text: str, target_language: str) -> tuple[str, str | None]:
        try:
            # current_language is intentionally omitted so JigsawStack detects it.
            request_body = json.dumps(
                {"text": text, "target_language": target_language}
            ).encode("utf-8")
            api_request = Request(
                self.endpoint,
                data=request_body,
                headers={
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "x-api-key": self.api_key,
                },
                method="POST",
            )
            with urlopen(api_request, timeout=20) as response:
                payload = json.loads(response.read().decode("utf-8"))

            if payload.get("success") is not True:
                raise TranslationServiceError("JigsawStack did not complete the translation.")
            translated_text = payload.get("translated_text")
            if not isinstance(translated_text, str):
                raise TranslationServiceError("JigsawStack returned an invalid translation.")
            translated_text = normalize_text(translated_text)
            if not translated_text:
                raise TranslationServiceError("JigsawStack returned an empty translation.")
            # The Translate response does not currently include the detected language.
            return translated_text, None
        except TranslationServiceError:
            raise
        except Exception as exc:  # Authentication and provider errors must not leak to the browser.
            raise TranslationServiceError(
                "JigsawStack could not translate this text. Check JIGSAWSTACK_API_KEY and your JigsawStack API access."
            ) from exc


def get_jigsawstack_translator() -> JigsawStackTranslator | None:
    """Return a lazy JigsawStack client when this deployment is configured."""
    global JIGSAWSTACK_TRANSLATOR, JIGSAWSTACK_TRANSLATOR_CONFIG
    api_key = app.config.get("JIGSAWSTACK_API_KEY") or os.environ.get("JIGSAWSTACK_API_KEY")
    endpoint = app.config.get("JIGSAWSTACK_TRANSLATE_URL") or os.environ.get(
        "JIGSAWSTACK_TRANSLATE_URL", JIGSAWSTACK_TRANSLATE_URL
    )
    if not api_key:
        return None

    config = (api_key, endpoint)
    if JIGSAWSTACK_TRANSLATOR is None or JIGSAWSTACK_TRANSLATOR_CONFIG != config:
        with TRANSLATOR_LOCK:
            if JIGSAWSTACK_TRANSLATOR is None or JIGSAWSTACK_TRANSLATOR_CONFIG != config:
                JIGSAWSTACK_TRANSLATOR = JigsawStackTranslator(*config)
                JIGSAWSTACK_TRANSLATOR_CONFIG = config
    return JIGSAWSTACK_TRANSLATOR


def get_lexicon_service() -> SignSuisseLexicon:
    global LEXICON_SERVICE
    if LEXICON_SERVICE is None:
        with LEXICON_LOCK:
            if LEXICON_SERVICE is None:
                LEXICON_SERVICE = SignSuisseLexicon(BASE_DIR / "assets")
    return LEXICON_SERVICE


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value).strip())


def words_for(text: str) -> list[str]:
    return re.findall(r"[^\W\d_]+(?:['’][^\W\d_]+)?", text.lower(), flags=re.UNICODE)


def gloss_for(word: str) -> str:
    return unicodedata.normalize("NFKD", word).encode("ascii", "ignore").decode().upper() or word.upper()


def translate_input(text: str, target_language: str) -> dict[str, str | None]:
    """Auto-detect input text and translate it into the lexicon's written language.

    A local installation can still use already-selected German, French, or Italian
    text without JigsawStack credentials. In a configured deployment the API is
    always called, even when the detected and target language are the same.
    """
    translator = get_jigsawstack_translator()
    if translator is None:
        return {
            "input_text": text,
            "translated_text": text,
            "detected_language": None,
            "target_language": target_language,
            "provider": "not-configured",
        }

    translated_text, detected_language = translator.translate_to(text, target_language)
    return {
        "input_text": text,
        "translated_text": translated_text,
        "detected_language": detected_language,
        "target_language": target_language,
        "provider": "jigsawstack-translate",
    }


def create_motion(glosses: list[str]) -> dict[str, Any]:
    """Create a compact, versioned canonical motion track for the web adapter."""
    fps = 30
    sign_duration = 1.05
    keyframes: list[dict[str, Any]] = []
    for index, gloss in enumerate(glosses):
        seed = int(hashlib.sha256(gloss.encode("utf-8")).hexdigest()[:8], 16)
        style = seed % 5
        handed = -1 if (seed >> 3) % 2 else 1
        base = index * sign_duration
        for step in range(7):
            phase = step / 6
            pulse = math.sin(phase * math.pi)
            wave = math.sin(phase * math.pi * 2)
            left_x = 0.38 + 0.10 * wave
            right_x = -0.38 - 0.10 * wave
            left_y = 1.35 + 0.28 * pulse
            right_y = 1.35 + 0.28 * pulse
            left_z = 0.10 + 0.22 * pulse
            right_z = 0.10 + 0.22 * pulse
            if style == 0:
                right_x += 0.22 * wave
                right_y += 0.18 * wave
            elif style == 1:
                left_x += 0.16 * pulse
                right_x -= 0.16 * pulse
                left_z += 0.12 * wave
                right_z -= 0.12 * wave
            elif style == 2:
                right_y += 0.28 * phase * handed
                left_y += 0.08 * wave
            elif style == 3:
                left_x += 0.14 * wave
                right_x += 0.14 * wave
                left_y += 0.16 * math.cos(phase * math.pi * 2)
            else:
                left_z += 0.24 * pulse
                right_z += 0.24 * pulse
                right_x -= 0.12 * pulse
            keyframes.append({
                "t": round(base + phase * sign_duration, 3),
                "sign": index,
                "hands": {
                    "left": [round(left_x, 3), round(left_y, 3), round(left_z, 3)],
                    "right": [round(right_x, 3), round(right_y, 3), round(right_z, 3)],
                },
                "head": round(0.055 * wave * handed, 3),
                "torso": round(0.035 * wave, 3),
                "finger": round(0.25 + 0.65 * abs(wave), 3),
                "face": {
                    "brow": round(0.15 + 0.55 * pulse if style in (0, 2) else 0.1 * pulse, 3),
                    "smile": round(0.18 + 0.45 * pulse if style in (0, 4) else -0.12 * pulse, 3),
                    "mouth": round(0.1 + 0.55 * abs(wave) if style in (1, 3) else 0.12 * pulse, 3),
                    "blink": round(0.78 if step == 3 and style == 2 else 0.0, 3),
                },
            })
    duration = max(sign_duration, len(glosses) * sign_duration)
    return {
        "schema": "noima.canonical-pose/1.0",
        "fps": fps,
        "duration": round(duration, 3),
        "keyframes": keyframes,
        "coordinate_space": "pose-centred-y-up-metres",
    }


def build_result(text: str, pair_key: str, translation: dict[str, str | None] | None = None) -> dict[str, Any]:
    pair = LANGUAGE_PAIRS[pair_key]
    translation = translation or translate_input(text, pair["source"])
    text = str(translation["translated_text"])
    tokens = words_for(text)
    content_words = [w for w in tokens if w not in STOP_WORDS[pair["source"]]]
    if not content_words:
        content_words = tokens
    glosses = [gloss_for(w) for w in content_words]
    try:
        lexicon_result = get_lexicon_service().translate(text, pair["source"], pair["target"])
        glosses = lexicon_result["glosses"]
        unsupported = lexicon_result["unsupported"]
        motion = lexicon_result["motion"]
        source_files = lexicon_result["source_files"]
        pipeline = {
            "provider": "signsuisse-pose",
            "model_version": "spoken-to-signed-0.0.2/simple",
            "lexicon_version": lexicon_result["lexicon_version"],
            "is_proposed": True,
            "source_files": source_files,
        }
    except LookupError:
        unsupported = content_words
        motion = create_motion(glosses)
        pipeline = {
            "provider": "procedural-fallback",
            "model_version": "noima-motion-v1",
            "lexicon_version": get_lexicon_service().version,
            "is_proposed": True,
            "source_files": [],
        }
    animation_id = hashlib.sha256(f"v3|{pair_key}|{text}".encode()).hexdigest()[:16]
    return {
        "session_id": str(uuid.uuid4()),
        "animation_id": animation_id,
        "text": text,
        "pair": pair_key,
        "source": pair["source"],
        "target": pair["target"],
        "translation": translation,
        "glosses": glosses,
        "unsupported": unsupported,
        "motion": motion,
        "pipeline": pipeline,
    }


def update_job(job_id: str, progress: int, stage: str) -> None:
    with LOCK:
        JOBS[job_id].state = "processing"
        JOBS[job_id].progress = progress
        JOBS[job_id].stage = stage


def run_job(job_id: str, text: str, pair_key: str, cache_key: str) -> None:
    try:
        pair = LANGUAGE_PAIRS[pair_key]
        update_job(job_id, 15, f"Detecting language and translating to {pair['source_name']}")
        translation = translate_input(text, pair["source"])
        update_job(job_id, 35, "Creating gloss sequence")
        time.sleep(0.12)
        update_job(job_id, 55, "Looking up sign motion")
        time.sleep(0.12)
        update_job(job_id, 76, "Preparing pose animation")
        result = build_result(text, pair_key, translation)
        update_job(job_id, 90, "Finalizing animation")
        time.sleep(0.12)
        with LOCK:
            CACHE[cache_key] = result
            JOBS[job_id].state = "complete"
            JOBS[job_id].progress = 100
            JOBS[job_id].stage = "Ready to practise"
            JOBS[job_id].result = result
    except Exception as exc:  # pragma: no cover - safety boundary for a worker thread
        with LOCK:
            JOBS[job_id].state = "failed"
            JOBS[job_id].error = str(exc)


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/health")
def health():
    return jsonify(status="ok", service="noima")


@app.get("/favicon.ico")
def favicon():
    return ("", 204)


@app.get("/assets/<path:filename>")
def asset(filename: str):
    return send_from_directory(BASE_DIR / "assets", filename)


@app.post("/api/translations")
def create_translation():
    payload = request.get_json(silent=True) or {}
    text = normalize_text(str(payload.get("text", "")))
    source = str(payload.get("source", ""))
    target = str(payload.get("target", ""))
    pair_key = f"{source}-{target}"
    if pair_key not in LANGUAGE_PAIRS:
        return jsonify(error="Choose one of the supported written and signed language pairs."), 400
    if not text:
        return jsonify(error="Enter a short sentence to translate."), 400
    if len(text) > 240:
        return jsonify(error="Keep the sentence to 240 characters or fewer."), 400
    if not words_for(text):
        return jsonify(error="The sentence needs at least one word."), 400

    index_stat = (BASE_DIR / "assets" / "index.csv").stat()
    translation_config = (
        "jigsawstack" if app.config.get("JIGSAWSTACK_API_KEY") or os.environ.get("JIGSAWSTACK_API_KEY") else "local",
        app.config.get("JIGSAWSTACK_TRANSLATE_URL")
        or os.environ.get("JIGSAWSTACK_TRANSLATE_URL", JIGSAWSTACK_TRANSLATE_URL),
    )
    cache_key = hashlib.sha256(
        f"v3|{index_stat.st_size}|{int(index_stat.st_mtime)}|{translation_config}|{pair_key}|{text.lower()}".encode()
    ).hexdigest()
    job = Job(id=str(uuid.uuid4()))
    with LOCK:
        JOBS[job.id] = job
        cached = CACHE.get(cache_key)
        if cached:
            job.state = "complete"
            job.progress = 100
            job.stage = "Loaded from cache"
            job.result = {**cached, "session_id": str(uuid.uuid4())}
    if not cached:
        threading.Thread(target=run_job, args=(job.id, text, pair_key, cache_key), daemon=True).start()
    return jsonify(job_id=job.id, state=job.state), 202


@app.get("/api/jobs/<job_id>")
def get_job(job_id: str):
    with LOCK:
        job = JOBS.get(job_id)
        if not job:
            return jsonify(error="Translation job not found."), 404
        return jsonify(id=job.id, state=job.state, progress=job.progress, stage=job.stage, result=job.result, error=job.error)


@app.post("/api/assessments")
def create_assessment():
    return jsonify(error="Duration-only scoring has been removed. Assessments now require MediaPipe landmark sequences and constrained DTW in the browser."), 400


@app.delete("/api/recordings/<recording_id>")
def delete_recording(recording_id: str):
    return ("", 204)


@app.errorhandler(413)
def too_large(_error):
    return jsonify(error="That recording is too large. Choose a clip under 40 MB."), 413


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)
