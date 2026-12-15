// The command that installs Rosetta 2 on an Apple Silicon Mac (#652). The
// ffmpeg, ffprobe and fpcalc the app downloads for macOS are x86_64 builds, so
// without Rosetta none of them can run. Main names it in Prepare for offline's
// lines, and the renderer names it in the Shared Library warnings.

export const ROSETTA_INSTALL_COMMAND = 'softwareupdate --install-rosetta'
