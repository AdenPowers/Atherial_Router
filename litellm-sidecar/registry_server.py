"""Apply Routing's catalog records through the private LiteLLM Management API."""

from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import signal
import subprocess
import sys
from threading import Lock, Thread
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen


sys.path.insert(0, "/opt/atheria/wallet-dependencies")
from wallet_store import WalletError, wallet_action


LITELLM = "http://127.0.0.1:4000" + os.environ["SERVER_ROOT_PATH"].rstrip("/")
KEY = os.environ["LITELLM_MASTER_KEY"]
BATCH_LOCK = Lock()


class ManagementError(Exception):
    def __init__(self, status):
        self.status = status


def api(path, method="GET", model=None):
    payload = json.dumps(model).encode() if model is not None else None
    request = Request(
        LITELLM + path, data=payload, method=method,
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"},
    )
    try:
        with urlopen(request, timeout=12) as response:
            return json.load(response)
    except HTTPError as error:
        raise ManagementError(error.code) from None
    except (OSError, ValueError):
        raise ManagementError(503) from None


def registered():
    entries = api("/model/info").get("data")
    if not isinstance(entries, list):
        raise ManagementError(503)
    return {entry["model_name"]: entry.get("model_info") or {} for entry in entries}


def reconcile(batch):
    with BATCH_LOCK:
        existing = registered()
        legacy = {}
        for name, info in existing.items():
            catalog_id = info.get("atheria_catalog_id")
            if catalog_id and name.startswith("atheria/"):
                legacy.setdefault(catalog_id, []).append((name, info))

        def update(entry):
            name = entry["model_name"]
            info = entry["model_info"]
            source_id = info["atheria_catalog_id"]
            current = existing.get(name)
            previous_name = name
            if current is None:
                previous = legacy.get(source_id, [])
                if len(previous) > 1:
                    return [name, 409]
                if previous:
                    previous_name, current = previous[0]
            try:
                if current is None:
                    api("/model/new", "POST", entry)
                elif current.get("atheria_catalog_id") != source_id:
                    return [name, 409]
                elif previous_name != name or current.get("atheria_definition_sha256") != info["atheria_definition_sha256"]:
                    model_id = quote(current["id"], safe="")
                    api("/model/" + model_id + "/update", "PATCH", {
                        "model_name": name,
                        "litellm_params": entry["litellm_params"],
                        "model_info": {**info, "id": current["id"]},
                    })
            except ManagementError as error:
                return [name, error.status]
            return None

        with ThreadPoolExecutor(max_workers=5) as pool:
            failures = [error for error in pool.map(update, batch) if error is not None]
        return {"confirmed": len(batch) - len(failures), "failures": failures}


def audit(expected):
    actual = registered()
    missing = [name for name, digest in expected
               if actual.get(name, {}).get("atheria_definition_sha256") != digest]
    return {"confirmed": len(expected) - len(missing), "failures": missing[:10]}


# OpenRouter bounds are USD per million tokens. No retries, tools, streaming,
# caller-supplied URL, or alternate model is allowed on this path.
OPENROUTER_CAPS = {
    "openrouter:google/gemma-4-31b-it:free": (0, 0),
    "openrouter:openai/gpt-4.1-mini": (0.4, 1.6),
}
CLOUDFLARE_CHAT = "cloudflare:@cf/meta/llama-3.1-8b-instruct-fp8"
VERTEX_CHAT = "gcp:publishers/google/models/gemini-3.1-flash-lite@default"


def metered_chat(payload):
    model = payload["model"]
    user = payload["vendor_user"]
    request_id = payload["request_id"]
    maximum = payload["max_tokens"]
    if not isinstance(maximum, int) or not 0 < maximum <= 2048:
        raise ValueError
    request = {key: payload[key] for key in ("model", "messages", "max_tokens", "temperature", "top_p")
               if key in payload}
    request.update(stream=False, num_retries=0, disable_fallbacks=True, timeout=26,
                   metadata={"atheria_request_id": request_id, "atheria_account": user})
    if model in OPENROUTER_CAPS:
        prompt, completion = OPENROUTER_CAPS[model]
        request["user"] = user
        request["provider"] = {
            "allow_fallbacks": False, "require_parameters": True,
            "max_price": {"prompt": prompt, "completion": completion, "request": 0},
        }
    elif model == VERTEX_CHAT:
        request["vertex_location"] = "global"
        request["extra_body"] = {"labels": {"atheria_user": user.lower()[:63],
                                           "atheria_request_id": request_id}}
    elif model == CLOUDFLARE_CHAT:
        request["user"] = user
    else:
        raise ValueError
    target = Request(LITELLM + "/v1/chat/completions", data=json.dumps(request).encode(),
                     headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"},
                     method="POST")
    try:
        with urlopen(target, timeout=29) as response:
            result = json.loads(response.read(1024 * 1024))
            usage = result.get("usage") or {}
            reported = response.headers.get("llm_provider-x-litellm-response-cost")
            if model in OPENROUTER_CAPS and "cost" not in usage and reported is not None:
                usage["cost"] = reported
            return {"id": result["id"], "output": result["choices"][0]["message"]["content"], "usage": usage}
    except HTTPError as error:
        print(f"Metered chat {request_id} failed at LiteLLM with HTTP {error.code}", file=sys.stderr)
        raise ManagementError(error.code) from None
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        raise ManagementError(503) from None


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        action = {"/reconcile": reconcile, "/audit": audit, "/chat": metered_chat, "/wallet": wallet_action}.get(self.path)
        if action is None:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4 * 1024 * 1024:
                raise ValueError
            entries = json.loads(self.rfile.read(length))
            if action is wallet_action:
                self.reply(200, action(entries))
                return
            if action is metered_chat:
                self.reply(200, action(entries))
                return
            limit = 32 if action is reconcile else 4000
            if not isinstance(entries, list) or len(entries) > limit:
                raise ValueError
            result = action(entries)
            self.reply(503 if result["failures"] else 200, result)
        except WalletError as error:
            self.reply(error.status, {"error": error.code})
        except ManagementError as error:
            self.reply(503, {"error": "management_api_" + str(error.status)})
        except Exception as error:
            if action is wallet_action:
                cause = error
                while cause.__cause__ is not None:
                    cause = cause.__cause__
                frames = error.__traceback__
                while frames and frames.tb_next:
                    frames = frames.tb_next
                location = (frames.tb_frame.f_code.co_name, frames.tb_lineno) if frames else ("unknown", 0)
                print("Wallet database request failed:", type(error).__name__, type(cause).__name__,
                      getattr(cause, "verify_code", ""), *location, file=sys.stderr, flush=True)
                self.reply(503, {"error": "wallet_database_unavailable"})
            elif isinstance(error, (TypeError, KeyError, ValueError)):
                self.reply(400, {"error": "invalid_registry_batch"})
            else:
                raise

    def reply(self, status, result):
        content = json.dumps(result, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 4001), Handler)
    proxy = subprocess.Popen(["litellm", *sys.argv[1:]])
    print("Starting embedded LiteLLM and the wallet handler", flush=True)
    signal.signal(signal.SIGTERM, lambda *_: proxy.terminate())
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        exit_code = proxy.wait()
        if exit_code:
            print("Embedded LiteLLM exited:", exit_code, file=sys.stderr, flush=True)
        return exit_code
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
