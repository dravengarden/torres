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
          version = (nixpkgs.lib.importJSON ./package.json).version;
          pages = pkgs.buildNpmPackage {
            pname = "torres-console-pages";
            inherit version;
            src = fileset.toSource {
              root = ./.;
              fileset = fileset.unions [
                ./src
                ./tsconfig.json
                (fileset.difference ./web (
                  fileset.unions [
                    (fileset.maybeMissing ./web/node_modules)
                    (fileset.maybeMissing ./web/dist)
                  ]
                ))
              ];
            };
            sourceRoot = "source/web";
            nodejs = pkgs.nodejs_24;
            npmDeps = pkgs.importNpmLock { npmRoot = ./web; };
            npmConfigHook = pkgs.importNpmLock.npmConfigHook;
            installPhase = "cp -r dist $out";
          };
        in
        {
          # Without the provider's code: the console needs only its own token.
          console =
            pkgs.runCommand "torres-console-${version}"
              {
                nativeBuildInputs = [ pkgs.makeWrapper ];
                meta.mainProgram = "torres-console";
              }
              ''
                mkdir -p $out/lib/torres/src $out/lib/torres/web
                cp ${./src/console.ts} $out/lib/torres/src/console.ts
                cp ${./src/config.ts} $out/lib/torres/src/config.ts
                cp ${./src/files.ts} $out/lib/torres/src/files.ts
                cp ${./package.json} $out/lib/torres/package.json
                cp -r ${pages} $out/lib/torres/web/dist
                makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/torres-console \
                  --add-flags $out/lib/torres/src/console.ts
              '';
          default = pkgs.buildNpmPackage {
            pname = "torres";
            inherit version;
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
