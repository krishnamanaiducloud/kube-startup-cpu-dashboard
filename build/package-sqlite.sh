#!/bin/sh
# Give the real downstream patch its own local APK revision. Keep the original
# SQLite package name and origin. The build-only signing key stays in tmpfs.
set -eu
arch="$(apk --print-arch)"
grep -qs ' /sign tmpfs ' /proc/mounts
test -s /out/libsqlite3.so.3.55.0
test "$(readlink /out/libsqlite3.so.0)" = libsqlite3.so.3.55.0
mkdir -p /pkg/usr/lib /out/keys
cp -a /out/libsqlite3.so.* /pkg/usr/lib/
cd /sign
(umask 077; openssl genrsa -out local.rsa 3072)
openssl rsa -in local.rsa -pubout -out /out/keys/local.rsa.pub
apk mkpkg --sign-key /sign/local.rsa --files /pkg \
    --info name:sqlite-libs --info version:3.55.0_p2-r0 \
    --info 'description:SQLite 3.55.0 with local FTS5 security fixes for CVE-2026-152923 and CVE-2026-154739 through 154742' \
    --info arch:"$arch" --info license:blessing --info origin:sqlite \
    --info url:https://sqlite.org/ --info depends:so:libc.musl-"$arch".so.1 \
    --info provides:so:libsqlite3.so.0=0 -o /out/sqlite-libs-3.55.0_p2-r0.apk
apk --keys-dir /out/keys verify /out/*.apk
