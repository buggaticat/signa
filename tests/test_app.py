import json
import math
import time
from pathlib import Path

import numpy as np

import app as app_module
from app import app, get_lexicon_service
from lexicon_service import _neutral_hand


def test_jigsawstack_translator_uses_documented_request(monkeypatch):
    captured = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read(self):
            return json.dumps({"success": True, "translated_text": " Bonjour "}).encode()

    def fake_urlopen(api_request, timeout):
        captured["request"] = api_request
        captured["timeout"] = timeout
        return FakeResponse()

    monkeypatch.setattr(app_module, "urlopen", fake_urlopen)
    translator = app_module.JigsawStackTranslator("test-key")

    translated_text, detected_language = translator.translate_to("Hello", "fr")

    api_request = captured["request"]
    assert api_request.full_url == "https://api.jigsawstack.com/v1/ai/translate"
    assert api_request.get_method() == "POST"
    assert api_request.get_header("X-api-key") == "test-key"
    assert json.loads(api_request.data) == {"text": "Hello", "target_language": "fr"}
    assert captured["timeout"] == 20
    assert (translated_text, detected_language) == ("Bonjour", None)


def test_health():
    response = app.test_client().get("/health")
    assert response.status_code == 200
    assert response.json["status"] == "ok"


def test_all_signsuisse_pairs_have_complete_pose_data():
    service = get_lexicon_service()
    counts = {}
    for row in service.rows:
        counts[row["signed_language"]] = counts.get(row["signed_language"], 0) + 1
        assert (Path("assets") / row["path"]).is_file()
    assert counts == {"sgg": 9030, "ssr": 6410, "slf": 2733}
    for text, source, target in (("Hallo", "de", "sgg"), ("Bonjour", "fr", "ssr"), ("Ciao", "it", "slf")):
        result = service.translate(text, source, target)
        assert result["motion"]["schema"] == "noima.canonical-pose/1.2"
        assert result["source_files"]
        for frame in result["motion"]["keyframes"]:
            for side in ("left", "right"):
                hand = frame["raw_pose"]["hands"][side]
                assert math.dist(hand[0], frame["hands"][side]) < 0.001
                assert math.dist(hand[5], hand[17]) > 0.025


def test_rejects_invalid_pair():
    response = app.test_client().post("/api/translations", json={"text": "Hello", "source": "en", "target": "ssr"})
    assert response.status_code == 400


def test_accepts_independent_language_selection():
    response = app.test_client().post("/api/translations", json={"text": "Guten Morgen", "source": "de", "target": "ssr"})
    assert response.status_code == 202


def test_auto_detected_input_is_translated_before_lexicon_lookup(monkeypatch):
    class FakeTranslator:
        def __init__(self):
            self.calls = []

        def translate_to(self, text, target_language):
            self.calls.append((text, target_language))
            return "Bonjour", "en"

    translator = FakeTranslator()
    monkeypatch.setattr(app_module, "get_jigsawstack_translator", lambda: translator)
    client = app.test_client()
    created = client.post("/api/translations", json={"text": "Hello", "source": "fr", "target": "ssr"})
    assert created.status_code == 202

    result = None
    for _ in range(400):
        response = client.get(f"/api/jobs/{created.json['job_id']}")
        if response.json["state"] == "complete":
            result = response.json["result"]
            break
        time.sleep(0.05)

    assert translator.calls == [("Hello", "fr")]
    assert result is not None
    assert result["translation"] == {
        "input_text": "Hello",
        "translated_text": "Bonjour",
        "detected_language": "en",
        "target_language": "fr",
        "provider": "jigsawstack-translate",
    }
    assert result["glosses"] == ["BONJOUR"]


def test_translation_job_completes_with_versioned_motion():
    client = app.test_client()
    created = client.post("/api/translations", json={"text": "Guten Morgen", "source": "de", "target": "sgg"})
    assert created.status_code == 202
    job_id = created.json["job_id"]
    result = None
    for _ in range(400):
        response = client.get(f"/api/jobs/{job_id}")
        if response.json["state"] == "complete":
            result = response.json["result"]
            break
        time.sleep(0.05)
    assert result is not None
    assert result["glosses"] == ["GUTEN MORGEN"]
    assert result["motion"]["schema"] == "noima.canonical-pose/1.2"
    assert result["motion"]["keyframes"]
    assert result["motion"]["keyframes"][0]["finger_curls"]["left"]
    assert len(result["motion"]["keyframes"][0]["raw_pose"]["hands"]["left"]) == 21
    for frame in result["motion"]["keyframes"]:
        for side in ("left", "right"):
            hand = frame["raw_pose"]["hands"][side]
            assert math.dist(hand[0], frame["hands"][side]) < 0.001
            assert math.dist(hand[5], hand[17]) > 0.025
    assert result["pipeline"]["provider"] == "signsuisse-pose"
    assert result["pipeline"]["source_files"] == ["sgg/126917.pose"]


def test_missing_hand_fallback_has_a_stable_palm_basis():
    wrist = np.asarray([0.42, 1.15, 0.08])
    hand = _neutral_hand(wrist, 1.0)

    assert hand.shape == (21, 3)
    assert np.allclose(hand[0], wrist)
    assert np.linalg.norm(hand[5] - hand[17]) > 0.05
    assert np.linalg.norm(hand[9] - wrist) > 0.075


def test_duration_only_assessment_is_rejected():
    response = app.test_client().post("/api/assessments", json={"session_id": "abc", "duration": 2.8, "reference_duration": 3})
    assert response.status_code == 400
    assert "DTW" in response.json["error"]
