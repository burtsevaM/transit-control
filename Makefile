PYTHON ?= python3.12
NODE ?= node

.PHONY: build check

build:
	$(PYTHON) -m frontend.build

check: build
	$(NODE) --check frontend/app.mjs
	$(PYTHON) -m unittest discover -s tests -v
