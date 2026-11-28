import argparse
from pathlib import Path

from backend.app.saved_trips import EXAMPLE_TRIPS
from backend.app.server import WEB_FILES, create_server


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve local Transit Control reports and the demo.")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--web", action="store_true", help="Also serve the built WEB viewer.")
    parser.add_argument(
        "--saved-trip", type=Path, action="append",
        help="Serve this saved AnalysisInput instead of the default examples. Repeat for multiple trips.",
    )
    args = parser.parse_args()

    web_root = Path("dist/web") if args.web else None
    if web_root is not None:
        if any(not (web_root / name).is_file() for name, _ in WEB_FILES.values()):
            parser.error("Build WEB first: python -m frontend.build")

    try:
        server = create_server(args.port, web_root, saved_paths=tuple(args.saved_trip or EXAMPLE_TRIPS))
    except ValueError as error:
        parser.error(str(error))

    with server:
        address, port = server.server_address
        endpoint = "/saved-trips" if args.web else "/api/v1/saved-trips"
        print(f"Transit Control: http://{address}:{port}{endpoint}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
