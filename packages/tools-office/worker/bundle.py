from pathlib import Path
import os, subprocess, sys, tempfile, venv

root = Path(__file__).resolve().parent
dist = root.parent / "node_modules" / ".renderer" / "dist"
with tempfile.TemporaryDirectory(prefix="ccbuild-") as tmp:
    build = Path(tmp)
    venv.EnvBuilder().create(build / "env")
    python = build / "env" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    def run(*args):
        subprocess.run(args, cwd=build, check=True)
    run(sys.executable,"-m","pip","--python",str(python),"install","-r",str(root/"requirements.txt"))
    run(str(python),"-m","PyInstaller","--noconfirm","--distpath",str(dist),"--name","coat-render","--collect-all","playwright","--collect-all","pypdfium2_raw",str(root/"render.py"))
    os.environ["PLAYWRIGHT_BROWSERS_PATH"]=str(dist/"coat-render"/"browsers")
    run(str(python),"-m","playwright","install","chromium","--only-shell")
