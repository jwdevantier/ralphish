{
  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      allSystems = [
        "x86_64-linux"
        "x86_64-darwin"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      pkgsFor = system: import nixpkgs { inherit system; };
    in {
      devShells = nixpkgs.lib.genAttrs allSystems (system:
        let pkgs = pkgsFor system; in {
          # Dev-only toolchain: the JS runtime and the LSP server binary.
          # These never ship with the extension — they exist purely to develop
          # and type-check ralphish.ts. All actual code deps (production runtime
          # imports + dev-time type declarations) are declared in package.json
          # and installed via npm so the LSP/tsserver can resolve them.
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs
              typescript-language-server
            ];
            shellHook = ''
              if [ ! -d node_modules ]; then
                echo "[ralphish] installing JS deps (npm ci fallback to install)..."
                npm install
              fi
            '';
          };
        });
    };
}
