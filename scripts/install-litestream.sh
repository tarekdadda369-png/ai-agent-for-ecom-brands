#!/usr/bin/env sh
# Downloads the Litestream binary into ./bin at build time (Render native
# Node runtime has no apt). Litestream continuously copies the SQLite file
# to S3-compatible storage so data survives Render free-tier restarts.
# Never fails the build: if the download fails, start.sh runs without
# backup and logs a loud warning.
VERSION="${LITESTREAM_VERSION:-v0.3.13}"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "[litestream] unsupported arch $ARCH — backup disabled"; exit 0 ;;
esac
mkdir -p bin
URL="https://github.com/benbjohnson/litestream/releases/download/${VERSION}/litestream-${VERSION}-linux-${ARCH}.tar.gz"
if curl -fsSL "$URL" | tar xz -C bin litestream; then
  echo "[litestream] installed $(./bin/litestream version)"
else
  echo "[litestream] download failed — backup disabled (data will not survive restarts)"
fi
exit 0
