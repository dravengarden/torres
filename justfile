set shell := ["bash", "-euo", "pipefail", "-c"]

sources := "src tests bench"

default:
    @just --list

install:
    npm ci --ignore-scripts --no-audit --no-fund

fmt:
    oxfmt {{ sources }}

format-check:
    oxfmt --check {{ sources }}

lint:
    oxlint {{ sources }}
    rumdl check .

typecheck:
    tsgo --noEmit -p tsconfig.json

test:
    node --test "tests/*.test.ts"

verify: install format-check lint typecheck test

# Check the segmenter and validator against every document of some Git repositories.
corpus-check +repositories:
    node bench/corpus-check.ts {{ repositories }}
