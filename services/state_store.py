import base64
from datetime import datetime, timezone
from io import BytesIO
import json
import os
from pathlib import Path
import re
import tempfile

import numpy as np
import requests


_GITHUB_API = "https://api.github.com"
_STATE_PATH = "runtime-state/{region}.npz"


def state_store_dir(base_dir: str | Path) -> Path:
    configured = Path(os.environ.get("STATE_STORE_DIR", "outputs/state"))
    if not configured.is_absolute():
        configured = Path(base_dir) / configured
    configured.mkdir(parents=True, exist_ok=True)
    return configured


def state_store_backend() -> str:
    repo = os.environ.get("STATE_GITHUB_REPO", "").strip()
    token = os.environ.get("STATE_GITHUB_TOKEN", "").strip()
    if bool(repo) != bool(token):
        raise RuntimeError("STATE_GITHUB_REPO and STATE_GITHUB_TOKEN must both be configured.")
    if repo:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
            raise RuntimeError("STATE_GITHUB_REPO must use the owner/repository format.")
        return "github"
    return "local"


def _github_settings() -> tuple[str, str, str]:
    backend = state_store_backend()
    if backend != "github":
        raise RuntimeError("GitHub state storage is not configured.")
    return (
        os.environ["STATE_GITHUB_REPO"].strip(),
        os.environ["STATE_GITHUB_TOKEN"].strip(),
        os.environ.get("STATE_GITHUB_BRANCH", "main").strip() or "main",
    )


def _github_request(method: str, url: str, token: str, **kwargs):
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    response = requests.request(method, url, headers=headers, timeout=15, **kwargs)
    return response


def _read_archive(data: bytes, expected_len: int, legacy_metadata: dict | None = None) -> dict:
    with np.load(BytesIO(data), allow_pickle=False) as archive:
        memory = archive["memory"]
        flood_index = archive["flood_index"]
        saturation = archive["saturation"]
        metadata = (
            json.loads(str(archive["metadata"].item()))
            if "metadata" in archive.files
            else legacy_metadata
        )
    if metadata is None:
        raise ValueError("Persisted Digital Twin state is missing its metadata.")
    if any(array.shape != (expected_len,) for array in (memory, flood_index, saturation)):
        raise ValueError("Persisted Digital Twin state does not match the current terrain grid.")
    return {
        "meta": metadata,
        "memory": memory,
        "flood_index": flood_index,
        "saturation": saturation,
    }


def load_live_state(region: str, base_dir: str | Path, expected_len: int) -> dict | None:
    if state_store_backend() == "github":
        repo, token, branch = _github_settings()
        url = f"{_GITHUB_API}/repos/{repo}/contents/{_STATE_PATH.format(region=region)}"
        response = _github_request("GET", url, token, params={"ref": branch})
        if response.status_code == 404:
            return None
        response.raise_for_status()
        payload = response.json()
        content = base64.b64decode("".join(payload["content"].split()), validate=True)
        return _read_archive(content, expected_len)

    path = state_store_dir(base_dir) / f"twin_state_{region}.npz"
    if not path.exists():
        return None
    metadata_path = path.with_suffix(".json")
    legacy_metadata = None
    if metadata_path.exists():
        legacy_metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    return _read_archive(path.read_bytes(), expected_len, legacy_metadata)


def save_live_state(
    region: str,
    base_dir: str | Path,
    state: dict,
    data_timestamp: str,
) -> None:
    metadata = {
        "region": region,
        "last_data_timestamp": data_timestamp,
        "theta": float(state["theta"]),
        "mean_memory": round(float(np.mean(state["memory"])), 4),
        "saved_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
    }
    archive = BytesIO()
    np.savez_compressed(
        archive,
        memory=state["memory"],
        flood_index=state["flood_index"],
        saturation=state["saturation"],
        metadata=np.array(json.dumps(metadata)),
    )
    content = archive.getvalue()

    if state_store_backend() == "github":
        repo, token, branch = _github_settings()
        url = f"{_GITHUB_API}/repos/{repo}/contents/{_STATE_PATH.format(region=region)}"
        existing = _github_request("GET", url, token, params={"ref": branch})
        sha = None
        if existing.status_code == 200:
            sha = existing.json()["sha"]
        elif existing.status_code != 404:
            existing.raise_for_status()
        payload = {
            "message": f"Update {region} Digital Twin state",
            "content": base64.b64encode(content).decode("ascii"),
            "branch": branch,
        }
        if sha:
            payload["sha"] = sha
        response = _github_request("PUT", url, token, json=payload)
        response.raise_for_status()
        return

    directory = state_store_dir(base_dir)
    path = directory / f"twin_state_{region}.npz"
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=directory, prefix=f".{path.name}.", suffix=".tmp", delete=False) as stream:
            temp_path = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None and temp_path.exists():
            temp_path.unlink()
