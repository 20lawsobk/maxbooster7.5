{ pkgs }: {
  # System dependencies shared by the app, MaxCore, and PDIM.
  # Use plain package attributes for Replit's dependency parser.
  deps = [
    pkgs.pnpm_10
    pkgs.nodejs_24
    pkgs.ffmpeg-full
    # Runtimes and package tools; npm is included with Node.js.
    pkgs.nix

    # Database, archive, process, and build/download tools.
    pkgs.postgresql_17
    pkgs.redis
    pkgs.curl
    pkgs.git
    pkgs.xz
    pkgs.zstd
    pkgs.libarchive
    pkgs.psmisc

    # Media rendering, fonts, and local narration.
    pkgs.dejavu_fonts
    pkgs.espeak-ng

    # Native JUCE/VST3 Linux build tools and libraries.
    pkgs.pkg-config
    pkgs.freetype
    pkgs.fontconfig
  ];
}
