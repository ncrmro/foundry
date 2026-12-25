#!/usr/bin/env sh
set -eu
test "$(id -u)" = 1000
test "$(id -g)" = 1000
yq --version
kubectl version --client
helm version --short
yamlfmt --version
forgejo-runner --version
shellcheck --version
git-cliff --version
python3 --version
node --version
test "$(pnpm --version)" = 12.28.0
test "$(pi --version)" = 1.7.0
test "$(claude --version)" = "2.1.353 (Claude Code)"
test "$(codex --version)" = "codex-cli 0.179.0"
test "$(agy --version)" = 1.5.3
pi --offline --no-extensions -e /opt/pi-atif/src/index.ts --help | grep -q -- '--atif-out'
pi-atif --help > /dev/null
nix --version
docker --version
docker compose version
docker buildx version
nix store info --store local
nix-store --gc
test -L /opt/runner-tools
test -x /opt/runner-tools/bin/yq
probe="$(nix build --no-link --print-out-paths --expr '
  derivation {
    name = "runner-store-probe";
    system = "x86_64-linux";
    builder = "/bin/sh";
    args = [ "-c" "echo ok > \"$out\"" ];
  }
')"
test "$(cat "$probe")" = ok
nix-store --gc
test ! -e "$probe"
yq --version > /dev/null
