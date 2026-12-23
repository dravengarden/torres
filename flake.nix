{
  description = "Torres: streaming, incremental Markdown translation";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      each = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    {
      devShells = each (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs_24
              typescript-go
              oxfmt
              oxlint
              rumdl
              just
            ];
          };
        }
      );
      packages = each (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          inherit (nixpkgs.lib) fileset;
        in
        {
          default = pkgs.buildNpmPackage {
            pname = "torres";
            version = (nixpkgs.lib.importJSON ./package.json).version;
            src = fileset.toSource {
              root = ./.;
              fileset = fileset.unions [
                ./src
                ./package.json
                ./package-lock.json
                ./LICENSE
              ];
            };
            nodejs = pkgs.nodejs_24;
            npmDeps = pkgs.importNpmLock { npmRoot = ./.; };
            npmConfigHook = pkgs.importNpmLock.npmConfigHook;
            nativeBuildInputs = [ pkgs.makeWrapper ];
            dontNpmBuild = true;
            # Node strips no types below node_modules, so this is not `npm install`.
            installPhase = ''
              runHook preInstall
              npm prune --omit=dev --ignore-scripts --no-audit --no-fund
              mkdir -p $out/lib/torres
              cp -r src node_modules package.json LICENSE $out/lib/torres/
              makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/torres \
                --add-flags $out/lib/torres/src/serve.ts
              runHook postInstall
            '';
            meta.mainProgram = "torres";
          };
        }
      );
      formatter = each (system: nixpkgs.legacyPackages.${system}.nixfmt);
    };
}
