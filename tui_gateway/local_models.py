"""Manage Windows local inference runtimes from the desktop gateway."""

from dataclasses import dataclass
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

from hermes_constants import get_default_hermes_root, get_hermes_home
from hermes_cli.config import load_config


@dataclass(frozen=True)
class Model:
    provider: str
    name: str
    endpoint: str
    path: Path | None = None
    context: int = 64000

    @property
    def key(self):
        return self.endpoint, self.name

    @property
    def ollama(self):
        return self.provider == "ollama"


_lock = threading.RLock()
_pending = {}
_processes = {}
_errors = {}
_ollama_start = threading.Lock()
_OLLAMA = "http://127.0.0.1:11434"
_NETWORK_ERRORS = (OSError, URLError, ValueError)


def _settings():
    path = get_default_hermes_root(home=get_hermes_home()) / "local-models.json"
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.is_file() else {}


def _api(endpoint, route, data=None, timeout=2):
    request = Request(endpoint + route, data=None if data is None else json.dumps(data).encode(),
                      headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


def _names(endpoint, route, field, id_field="name"):
    try:
        return {row[id_field] for row in _api(endpoint, route).get(field, [])}
    except _NETWORK_ERRORS:
        return None


def models():
    settings = _settings()
    providers = load_config().get("providers", {})
    result = []
    for key, path in settings.get("inferssd", {}).items():
        config = providers.get(key, {})
        endpoint = config.get("api", "").rstrip("/")
        name = config.get("default_model")
        if endpoint in {"http://127.0.0.1:8080/v1", "http://127.0.0.1:8081/v1"} and name:
            result.append(Model(key, name, endpoint, Path(path), config.get("context_length", 64000)))
    installed = _names(_OLLAMA, "/api/tags", "models")
    if installed is None:
        installed = set(settings.get("ollama_models", []))
    result.extend(Model("ollama", name, _OLLAMA) for name in sorted(installed))
    return result


def _ready(model, loaded=None):
    if model.ollama and loaded is None:
        loaded = _names(_OLLAMA, "/api/ps", "models")
    if not model.ollama:
        loaded = _names(model.endpoint, "/models", "data", "id")
    return model.name in (loaded or ())


def _status(model, loaded=None):
    with _lock:
        pending = _pending.get(model.key)
        error = _errors.get(model.key)
        process = _processes.get(model.key)
    if not pending:
        loaded = (_names(_OLLAMA, "/api/ps", "models") if model.ollama else
                  _names(model.endpoint, "/models", "data", "id"))
    ready = not pending and model.name in (loaded or ())
    return {
        "provider": model.provider, "model": model.name, "endpoint": model.endpoint,
        "status": pending or ("ready" if ready else "unloaded"),
        "can_unload": model.ollama or (process is not None and process.poll() is None),
        "error": error, "reachable": loaded is not None, "checked_at": datetime.now(UTC).isoformat(),
    }


def statuses():
    return [_status(model) for model in models()]


def filter_options(payload):
    """Preserve the saved selection and filter only picker rows."""
    for row in payload["providers"]:
        slug = row["slug"].removeprefix("custom:")
        if slug in {"ollama", "ollama-local"}:
            loaded = _names(_OLLAMA, "/api/ps", "models") or set()
            with _lock:
                loaded -= {name for (endpoint, name) in _pending if endpoint == _OLLAMA}
            row["models"] = sorted(loaded) if slug == "ollama-local" else [name for name in row["models"] if name in loaded]
        elif slug in {"inferssd", "inferssd-deepseek"}:
            config = load_config().get("providers", {}).get(slug, {})
            endpoint = config.get("api", "").rstrip("/")
            if endpoint in {"http://127.0.0.1:8080/v1", "http://127.0.0.1:8081/v1"}:
                row["models"] = [name for name in row["models"]
                                 if _status(Model(slug, name, endpoint))["status"] == "ready"]
    return payload


def _spawn(command):
    return subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)


def _wait(check, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(1)
    raise RuntimeError("Timed out waiting for the runtime to confirm the requested state.")


def _ollama(model, enabled, executable):
    if enabled:
        with _ollama_start:
            if _names(_OLLAMA, "/api/tags", "models") is None:
                if not executable or not Path(executable).is_file():
                    raise RuntimeError("Configure the Ollama executable in local-models.json.")
                _spawn([executable, "serve"])
                _wait(lambda: _names(_OLLAMA, "/api/tags", "models") is not None, 25)
    _api(_OLLAMA, "/api/generate", {"model": model.name, "stream": False,
                                    "keep_alive": -1 if enabled else 0}, timeout=180)


def _inferssd(model, enabled, executable):
    process = _processes.get(model.key)
    if enabled:
        if not executable or not Path(executable).is_file() or not model.path.is_file():
            raise RuntimeError("The configured InferSSD launcher or GGUF file is missing.")
        if process is None or process.poll() is not None:
            process = _spawn([executable, "serve", "-m", str(model.path), "--host", "127.0.0.1",
                              "--port", model.endpoint.split(":")[-1].split("/")[0],
                              "--context", str(model.context)])
            with _lock:
                _processes[model.key] = process
        def started():
            if process.poll() is not None:
                raise RuntimeError(f"InferSSD exited during startup (code {process.returncode}).")
            return _ready(model)
        try:
            _wait(started, 240)
        except RuntimeError:
            if process.poll() is None:
                process.terminate()
            raise
    elif process is not None and process.poll() is None:
        # InferSSD starts a child server. Stop the owned process tree, never an
        # externally launched listener.
        subprocess.run(["taskkill.exe", "/pid", str(process.pid), "/t", "/f"],
                       capture_output=True, check=True, timeout=15)
        process.wait(timeout=15)
    elif _ready(model):
        raise RuntimeError("Stop this model from the launcher that started it.")


def _transition(model, enabled, settings):
    try:
        if _ready(model) == enabled:
            return
        if model.ollama:
            _ollama(model, enabled, settings.get("ollama_executable"))
        else:
            _inferssd(model, enabled, settings.get("inferssd_executable"))
        _wait(lambda: _ready(model) == enabled, 20)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        with _lock:
            _errors[model.key] = str(error)
    finally:
        with _lock:
            _pending.pop(model.key, None)


def toggle(provider, name, enabled):
    if os.name != "nt":
        raise RuntimeError("Local runtime controls are available on Windows.")
    model = next((model for model in models() if (model.provider, model.name) == (provider, name)), None)
    if model is None:
        raise ValueError("This model is not configured on the gateway.")
    settings = _settings()
    with _lock:
        if model.key in _pending:
            raise RuntimeError("This model already has an operation in progress.")
        _pending[model.key] = "loading" if enabled else "unloading"
        _errors.pop(model.key, None)
        threading.Thread(target=_transition, args=(model, enabled, settings), daemon=True).start()
    return _status(model)


def unavailable_selection(provider, name):
    slug = (provider or "").removeprefix("custom:")
    if slug in {"ollama", "ollama-local"}:
        model = Model("ollama", name, _OLLAMA)
    elif slug in {"inferssd", "inferssd-deepseek"}:
        endpoint = load_config().get("providers", {}).get(slug, {}).get("api", "").rstrip("/")
        if endpoint not in {"http://127.0.0.1:8080/v1", "http://127.0.0.1:8081/v1"}:
            return False
        model = Model(slug, name, endpoint)
    else:
        return False
    return _status(model)["status"] != "ready"
