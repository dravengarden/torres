set shell := ["bash", "-euo", "pipefail", "-c"]

sources := "src tests examples bench web/src web/vite.config.ts site/*.ts site/index.html site/styles.css"

default:
    @just --list

install:
    npm ci --ignore-scripts --no-audit --no-fund
    npm ci --prefix web --ignore-scripts --no-audit --no-fund

fmt:
    oxfmt {{ sources }}

format-check:
    oxfmt --check {{ sources }}

lint:
    oxlint {{ sources }}
    rumdl check .

typecheck:
    tsgo --noEmit -p tsconfig.json
    tsgo --noEmit -p web/tsconfig.json
    tsgo --noEmit -p site/tsconfig.json

test:
    node --test "tests/*.test.ts"

build:
    npm run build --prefix web

# The console with an invented translation, on http://127.0.0.1:8798.
demo: build
    node tests/demo.ts

# The website, into site/dist.
site:
    web/node_modules/.bin/vite build site

verify: install format-check lint typecheck test build site

# Check the segmenter and validator against every document of some Git repositories.
corpus-check +repositories:
    node bench/corpus-check.ts {{ repositories }}
