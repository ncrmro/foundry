# Use ks-config's Keystone-followed Nixpkgs pin, not a separate tool-version list.
{
  lockFile ? ./flake.lock,
}:
let
  lock = builtins.fromJSON (builtins.readFile lockFile);
  keystone = lock.nodes.${lock.nodes.${lock.root}.inputs.keystone};
  source = builtins.fetchTree lock.nodes.${keystone.inputs.nixpkgs}.locked;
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
    antigravity-cli
  ];
}
