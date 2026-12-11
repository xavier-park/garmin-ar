#!/bin/bash
cd "$(dirname "$0")"
exec .venv/bin/r10 trace --ar --open
