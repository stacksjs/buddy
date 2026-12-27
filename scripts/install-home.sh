#!/bin/sh
set -eu

## Install the verified Home runtime binary from GitHub Releases.
## Usage:
##   ./scripts/install-home.sh [--version 0.1.1] [--dir ~/.local/bin] [--force]

INSTALL_DIR="${HOME_INSTALL_DIR:-${HOME}/.local/bin}"
REQUESTED_VERSION="${HOME_VERSION:-}"
FORCE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      shift
      REQUESTED_VERSION="${1:-}"
      ;;
    --dir)
      shift
      INSTALL_DIR="${1:-}"
      ;;
    --force|-f)
      FORCE=1
      ;;
    -h|--help)
      echo "Usage: ./scripts/install-home.sh [--version <semver>] [--dir <bin-dir>] [--force]"
      echo "Downloads the Home runtime release archive, verifies SHA-256, and installs 'home'."
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS" in
  Darwin) PLATFORM_OS="darwin" ;;
  Linux) PLATFORM_OS="linux" ;;
  *) echo "Unsupported OS for install-home.sh: $OS" >&2; exit 1 ;;
esac
case "$ARCH" in
  arm64|aarch64) PLATFORM_ARCH="arm64" ;;
  x86_64|amd64) PLATFORM_ARCH="x64" ;;
  *) echo "Unsupported architecture for install-home.sh: $ARCH" >&2; exit 1 ;;
esac

if [ -z "$REQUESTED_VERSION" ]; then
  if [ "$PLATFORM_OS" = "darwin" ] && [ "$PLATFORM_ARCH" = "arm64" ]; then
    REQUESTED_VERSION="0.1.1"
  else
    REQUESTED_VERSION="0.1.0"
  fi
fi

TAG="v${REQUESTED_VERSION#v}"
ARCHIVE="home-${PLATFORM_OS}-${PLATFORM_ARCH}.tar.gz"
BASE_URL="https://github.com/home-lang/home/releases/download/${TAG}"
DEST="${INSTALL_DIR}/home"

if [ "$FORCE" -eq 0 ] && [ -x "$DEST" ] && "$DEST" --version >/dev/null 2>&1; then
  echo "Home is already installed at ${DEST} ($("$DEST" --version 2>&1 | head -n 1)). Pass --force to reinstall."
  exit 0
fi

TEMP_DIR=$(mktemp -d)
cleanup() {
  rm -rf "$TEMP_DIR"
}
trap cleanup 0

echo "Downloading ${ARCHIVE} (${TAG})..."
curl -fsSL -o "${TEMP_DIR}/${ARCHIVE}" "${BASE_URL}/${ARCHIVE}"
curl -fsSL -o "${TEMP_DIR}/${ARCHIVE}.sha256" "${BASE_URL}/${ARCHIVE}.sha256"

EXPECTED_SHA=$(awk '{print $1}' "${TEMP_DIR}/${ARCHIVE}.sha256")
if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA=$(shasum -a 256 "${TEMP_DIR}/${ARCHIVE}" | awk '{print $1}')
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA=$(sha256sum "${TEMP_DIR}/${ARCHIVE}" | awk '{print $1}')
else
  echo "Neither shasum nor sha256sum is available to verify checksum." >&2
  exit 1
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "Checksum mismatch for ${ARCHIVE}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}" >&2
  exit 1
fi

tar -C "$TEMP_DIR" -xzf "${TEMP_DIR}/${ARCHIVE}"
if [ ! -f "${TEMP_DIR}/home" ]; then
  echo "Release archive ${ARCHIVE} did not contain a 'home' executable." >&2
  exit 1
fi

chmod +x "${TEMP_DIR}/home"
"${TEMP_DIR}/home" --version >/dev/null

mkdir -p "$INSTALL_DIR"
mv "${TEMP_DIR}/home" "${DEST}.tmp.$$"
mv "${DEST}.tmp.$$" "$DEST"

echo "Installed Home ${TAG} to ${DEST}"
