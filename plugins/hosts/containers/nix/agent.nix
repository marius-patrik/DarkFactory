{ pkgs }:
let
  inherit (pkgs) lib;
  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "darkfactory-agent-node-modules";
    version = "1";
    dontUnpack = true;
    strictDeps = true;
    nativeBuildInputs = [ pkgs.bun pkgs.coreutils ];
    outputHashAlgo = "sha256";
    outputHashMode = "recursive";
    outputHash =
      if pkgs.stdenv.hostPlatform.system == "x86_64-linux"
      then "sha256-aY7jitTt4TemBdg9dFR2S030B6/Wm3mIZzy/EGsyoeE="
      else if pkgs.stdenv.hostPlatform.system == "aarch64-linux"
      then "sha256-q51Z8xIHXUWAlMZWhO4146+EIxv8LmRineYaK+J5ZGs="
      else throw "Unsupported DarkFactory agent platform";

    installPhase = ''
      runHook preInstall
      mkdir -p "$TMPDIR/work" "$TMPDIR/home" "$TMPDIR/cache"
      cd "$TMPDIR/work"
      cp ${../../../../package.json} package.json
      cp ${../../../../bun.lock} bun.lock
      cp -r ${../../../../patches} patches
      export HOME="$TMPDIR/home"
      export BUN_INSTALL_CACHE_DIR="$TMPDIR/cache"
      bun install --frozen-lockfile --production
      mkdir -p "$out"
      cp -a node_modules "$out/node_modules"
      runHook postInstall
    '';
  };

  source = lib.cleanSourceWith {
    src = ../../../..;
    name = "darkfactory-agent-source";
    filter = path: type:
      let
        rel = lib.removePrefix "${toString ../../../..}/" (toString path);
        name = baseNameOf path;
      in
        !(builtins.elem name [ ".git" "node_modules" ".worktrees" "dist" "result" ])
        # Admit only repository-owned script entrypoints: build scripts may move
        # to .github/scripts, but workflow definitions and CI tests stay excluded.
        && (!(lib.hasPrefix ".github/" rel)
            || rel == ".github/scripts"
            || lib.hasPrefix ".github/scripts/" rel)
        && !(lib.hasPrefix "docker/" rel || rel == "docker")
        && !(lib.hasSuffix ".pdf" name);
  };

  # Compiled Bun release binaries include their own runtime and payload. Never
  # rewrite their ELF layout with patchelf: doing so corrupts the embedded
  # application (and segfaulted on ARM64). Execute the untouched asset.

  # Reuse the native release compiler and asset packager. The final image
  # contains the compiled executable plus its bundled assets, not TS sources.
  target = if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then "linux-x64"
    else if pkgs.stdenv.hostPlatform.system == "aarch64-linux" then "linux-arm64"
    else throw "Unsupported DarkFactory agent platform";

  agentRuntime = pkgs.runCommand "darkfactory-agent-runtime" {
    nativeBuildInputs = [ pkgs.bun pkgs.coreutils ];
  } ''
    set -euo pipefail
    export HOME="$TMPDIR/home"
    export BUN_INSTALL_CACHE_DIR="$TMPDIR/cache"
    mkdir -p "$HOME" "$BUN_INSTALL_CACHE_DIR" "$TMPDIR/build"
    cp -a ${source}/. "$TMPDIR/build/"
    chmod -R u+w "$TMPDIR/build"
    ln -s ${nodeModules}/node_modules "$TMPDIR/build/node_modules"
    cd "$TMPDIR/build"

    # One compiler for release assets and container images; includes worker,
    # WASM, graph assets and independently bundled official capabilities.
    bun .dev/scripts/packages/harness/scripts/build.ts --target ${target}
    dist="packages/harness/dist"
    test -x "$dist/df-${target}"
    test -d "$dist/assets"
    test -d "$dist/plugins"
    test -f "$dist/photon_rs_bg.wasm"

    mkdir -p "$out/bin"
    cp -a "$dist"/. "$out/bin/"
    mv "$out/bin/df-${target}" "$out/bin/df"
    # Verify the release binary *as shipped*, including the bundled worker.
    "$out/bin/df" __packaging-smoke
    "$out/bin/df" --version
  '';

  df = agentRuntime;

  # Container images have no system-level D-Bus configuration. The session bus
  # must use an explicit reproducible policy rather than an absent /etc default.
  sessionBusConfig = pkgs.writeText "darkfactory-dbus-session.conf" ''
    <busconfig>
      <type>session</type>
      <listen>unix:tmpdir=/tmp</listen>
      <standard_session_servicedirs/>
      <policy context="default">
        <allow send_destination="*"/>
        <allow own="*"/>
      </policy>
    </busconfig>
  '';

  entrypoint = pkgs.writeShellScriptBin "df-agent-entrypoint" ''
    set -eu
    : "''${HOME:=/home/agent}"
    export HOME
    exec ${pkgs.dbus}/bin/dbus-run-session --config-file=${sessionBusConfig} -- ${df}/bin/df "$@"
  '';

  tools = with pkgs; [
    bun bash coreutils git gh openssh curl jq gnugrep gnused gawk findutils
    dbus libsecret gnome-keyring cacert tmux
  ];
  path = lib.makeBinPath tools;

  agentImage = pkgs.dockerTools.buildLayeredImage {
    name = "darkfactory-agent";
    tag = "nix";
    contents = tools ++ [ df entrypoint ];
    extraCommands = ''
      mkdir -p bin etc/ssl/certs home/agent/.config workspace tmp
      chmod 1777 tmp
      printf '%s\n' \
        'root:x:0:0:root:/root:/bin/bash' \
        'agent:x:1001:1001:DarkFactory agent:/home/agent:/bin/bash' \
        > etc/passwd
      printf '%s\n' 'root:x:0:' 'agent:x:1001:' > etc/group
      printf '%s\n' 'passwd: files' 'group: files' 'hosts: files dns' > etc/nsswitch.conf
      printf '[safe]\n\tdirectory = *\n' > home/agent/.gitconfig
    '';
    fakeRootCommands = ''
      chown -R 1001:1001 home/agent workspace
    '';
    enableFakechroot = true;
    config = {
      User = "1001:1001";
      WorkingDir = "/workspace";
      Entrypoint = [ "${entrypoint}/bin/df-agent-entrypoint" ];
      Env = [
        "HOME=/home/agent"
        "XDG_DATA_DIRS=${pkgs.gnome-keyring}/share:${pkgs.dbus}/share"
        "PATH=${df}/bin:${path}:/bin"
        "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      ];
    };
  };
in { inherit agentImage nodeModules agentRuntime df; }
