import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from backend.app import assemble_demo
from backend.app.saved_trips import EXAMPLE_TRIPS, load_saved_trips
from contracts.fixtures import JsonObject

WEB_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/saved-trips": ("index.html", "text/html; charset=utf-8"),
    "/app.mjs": ("app.mjs", "text/javascript; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
}


def create_server(
    port: int, web_root: Path | None = None, *, saved_paths: tuple[Path, ...] = EXAMPLE_TRIPS,
) -> ThreadingHTTPServer:
    trips = load_saved_trips(saved_paths)
    snapshot = assemble_demo()
    feed = "".join(json.dumps(delivery) + "\n" for delivery in snapshot["deliveries"]).encode()

    class Handler(BaseHTTPRequestHandler):
        def send_bytes(
            self, status: HTTPStatus, content_type: str, body: bytes, *, mode: str | None = "fixture",
        ) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if mode is not None:
                self.send_header("X-Transit-Mode", mode)
            self.end_headers()
            self.wfile.write(body)

        def send_json(
            self, status: HTTPStatus, payload: JsonObject | list[str], *, mode: str | None = "fixture",
        ) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode()
            self.send_bytes(status, "application/json; charset=utf-8", data, mode=mode)

        def send_saved_trip(self, path: str) -> None:
            trip_id, _, resource = path.partition("/")
            trip = trips.get(unquote(trip_id))
            if trip is None or resource not in {"input", "analysis"}:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"}, mode=None)
                return

            request, result = trip
            if resource == "input":
                self.send_json(HTTPStatus.OK, request, mode=None)
            else:
                self.send_json(HTTPStatus.OK, result, mode=result["mode"])

        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            if path == "/api/v1/health":
                self.send_json(HTTPStatus.OK, {
                    "status": "ok",
                    "mode": "fixture",
                    "not_implemented": ["experiment_control", "replay", "live_stream", "customer_protocol"],
                })
            elif path == "/api/v1/saved-trips":
                self.send_json(HTTPStatus.OK, list(trips), mode=None)
            elif path.startswith("/api/v1/saved-trips/"):
                self.send_saved_trip(path.removeprefix("/api/v1/saved-trips/"))
            elif path == "/api/v1/demo":
                self.send_json(HTTPStatus.OK, snapshot)
            elif path == "/api/v1/telemetry":
                self.send_bytes(HTTPStatus.OK, "application/x-ndjson; charset=utf-8", feed)
            elif web_root is not None and path == "/demo.json":
                self.send_json(HTTPStatus.OK, snapshot)
            elif web_root is not None and path in WEB_FILES:
                name, content_type = WEB_FILES[path]
                self.send_bytes(
                    HTTPStatus.OK, content_type, (web_root / name).read_bytes(),
                    mode="computed" if path == "/saved-trips" else "fixture",
                )
            else:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

        def do_POST(self) -> None:
            if urlsplit(self.path).path == "/api/v1/experiments":
                self.send_json(HTTPStatus.NOT_IMPLEMENTED, {
                    "error": "not_implemented",
                    "message": "Experiment commands are outside the foundation fixture.",
                })
            else:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)
