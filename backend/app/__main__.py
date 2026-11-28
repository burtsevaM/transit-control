import argparse
from pathlib import Path

from backend.app.server import WEB_FILES, create_server


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the local Transit Control fixture.")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--web", action="store_true", help="Also serve the built WEB fixture.")
    args = parser.parse_args()

    web_root = Path("dist/web") if args.web else None
    if web_root is not None:
        if any(not (web_root / name).is_file() for name, _ in WEB_FILES.values()):
            parser.error("Build the WEB fixture first: python -m frontend.build")

    with create_server(args.port, web_root) as server:
        address, port = server.server_address
        endpoint = "/" if args.web else "/api/v1/demo"
        print(f"Transit Control fixture: http://{address}:{port}{endpoint}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
