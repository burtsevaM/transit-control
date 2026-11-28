import json
import shutil
from pathlib import Path

from contracts.fixtures import web_example

SOURCE = Path(__file__).resolve().parent
ASSETS = ("index.html", "styles.css", "app.mjs")


def build(output: Path) -> None:
    output.mkdir(parents=True, exist_ok=True)
    for asset in ASSETS:
        shutil.copyfile(SOURCE / asset, output / asset)
    data = json.dumps(web_example(), ensure_ascii=False, indent=2)
    (output / "demo.json").write_text(data + "\n", encoding="utf-8")


if __name__ == "__main__":
    build(Path("dist/web"))
    print("WEB fixture built in dist/web")
