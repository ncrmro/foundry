# Pinned Nixpkgs toolset for containers/forgejo-job (single-input flake.lock).
{
  lockFile ? ./flake.lock,
}:
let
  lock = builtins.fromJSON (builtins.readFile lockFile);
  source = builtins.fetchTree lock.nodes.nixpkgs.locked;
  pkgs = import source.outPath {
    system = builtins.currentSystem;
    config.allowUnfreePredicate = pkg: (pkg.pname or "") == "antigravity-cli";
  };
in
pkgs.buildEnv {
  name = "forgejo-job-tools";
  paths = with pkgs; [
    kubectl
    yq-go
    kubernetes-helm
    yamlfmt
    forgejo-runner
    shellcheck
    git-cliff
    antigravity-cli
  ];
}
