import base64
import json
import os
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from services import state_store


class _Response:
    def __init__(self, status_code, payload=None):
        self.status_code = status_code
        self._payload = payload or {}

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def _sample_state():
    return {
        "memory": np.array([3.5, 6.0], dtype=np.float32),
        "flood_index": np.array([1.2, 2.4], dtype=np.float32),
        "saturation": np.array([4.1, 5.2], dtype=np.float32),
        "theta": 0.34,
    }


class StateStoreTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {}, clear=False)
        self.environment.start()
        for key in ("STATE_GITHUB_REPO", "STATE_GITHUB_TOKEN", "STATE_GITHUB_BRANCH"):
            os.environ.pop(key, None)
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()
        self.environment.stop()

    def test_local_state_round_trip_and_shape_validation(self):
        os.environ["STATE_STORE_DIR"] = self.temp_dir.name
        state_store.save_live_state("assam", self.temp_dir.name, _sample_state(), "2026-12-15T12:00")

        restored = state_store.load_live_state("assam", self.temp_dir.name, expected_len=2)
        np.testing.assert_array_equal(restored["memory"], _sample_state()["memory"])
        self.assertEqual(restored["meta"]["last_data_timestamp"], "2026-12-15T12:00")
        with self.assertRaises(ValueError):
            state_store.load_live_state("assam", self.temp_dir.name, expected_len=3)

    def test_github_state_round_trip(self):
        os.environ["STATE_GITHUB_REPO"] = "owner/private-repo"
        os.environ["STATE_GITHUB_TOKEN"] = "test-token"
        stored = {}

        def fake_request(method, url, token, **kwargs):
            self.assertEqual(token, "test-token")
            if method == "GET":
                if not stored:
                    return _Response(404)
                return _Response(200, {
                    "sha": "contents-sha",
                    "content": stored["content"],
                })
            if method == "PUT":
                stored["content"] = kwargs["json"]["content"]
                return _Response(201)
            self.fail(f"Unexpected GitHub request method: {method}")

        with patch.object(state_store, "_github_request", side_effect=fake_request):
            state_store.save_live_state("assam", self.temp_dir.name, _sample_state(), "2026-12-15T12:00")
            restored = state_store.load_live_state("assam", self.temp_dir.name, expected_len=2)

        decoded = base64.b64decode(stored["content"])
        np.testing.assert_array_equal(restored["memory"], _sample_state()["memory"])
        self.assertEqual(restored["meta"]["region"], "assam")
        self.assertGreater(len(decoded), 0)

    def test_reads_legacy_local_state_with_metadata_sidecar(self):
        os.environ["STATE_STORE_DIR"] = self.temp_dir.name
        path = os.path.join(self.temp_dir.name, "twin_state_assam.npz")
        with open(path, "wb") as stream:
            np.savez_compressed(
                stream,
                memory=_sample_state()["memory"],
                flood_index=_sample_state()["flood_index"],
                saturation=_sample_state()["saturation"],
            )
        with open(os.path.join(self.temp_dir.name, "twin_state_assam.json"), "w", encoding="utf-8") as stream:
            json.dump({"last_data_timestamp": "legacy"}, stream)

        restored = state_store.load_live_state("assam", self.temp_dir.name, expected_len=2)
        self.assertEqual(restored["meta"]["last_data_timestamp"], "legacy")

    def test_partial_github_configuration_is_rejected(self):
        os.environ["STATE_GITHUB_REPO"] = "owner/private-repo"
        with self.assertRaises(RuntimeError):
            state_store.state_store_backend()


if __name__ == "__main__":
    unittest.main()
