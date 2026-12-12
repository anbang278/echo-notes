#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
exec "$HOME/.local/share/echo-notes-local-asr/test-install/moss-mlx/.venv/bin/python" -I -B "$PWD/control.py" copy-key
