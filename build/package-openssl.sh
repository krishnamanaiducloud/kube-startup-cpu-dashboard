#!/bin/sh
# Upstream 3.5 branch backport. Use a build-only signing key on tmpfs.
set -eu
grep -qs ' /sign tmpfs ' /proc/mounts
mkdir -p /out/keys /shell/bin
arch=$(apk --print-arch)
(umask 077; openssl genrsa -out /sign/patch.rsa 3072)
openssl rsa -in /sign/patch.rsa -pubout -out /out/keys/patch.rsa.pub
for lib in libcrypto libssl; do
    mkdir -p "/$lib/usr/lib"
    cp "openssl-3.5.10/$lib.so.3" "/$lib/usr/lib/"
    deps="so:libc.musl-$arch.so.1"
    if [ "$lib" = libssl ]; then deps="$deps libcrypto3=3.5.10_p1-r0"; fi
    apk mkpkg --sign-key /sign/patch.rsa --files "/$lib" \
        --info "name:${lib}3" --info version:3.5.10_p1-r0 \
        --info 'description:OpenSSL 3.5.10 with upstream CVE-2026-120664 fix' \
        --info arch:"$arch" --info license:Apache-2.0 --info origin:openssl \
        --info url:https://openssl-library.org/ --info "depends:$deps" \
        --info "provides:so:$lib.so.3=3" -o "/out/${lib}3.apk"
done
# Provide the installer shell without BusyBox or its network applets.
cp /usr/bin/dash /shell/bin/sh
apk mkpkg --sign-key /sign/patch.rsa --files /shell \
    --info name:dash-shell --info "version:$(awk '/^P:dash$/{getline; sub(/^V:/,""); print; exit}' /lib/apk/db/installed)" \
    --info description:Dash --info arch:"$arch" --info license:BSD-3-Clause \
    --info origin:dash --info url:https://git.kernel.org/pub/scm/utils/dash/dash.git/ \
    --info depends:so:libc.musl-"$arch".so.1 --info provides:/bin/sh -o /out/dash.apk
apk --keys-dir /out/keys verify /out/*.apk
