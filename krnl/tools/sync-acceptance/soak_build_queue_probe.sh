#!/bin/sh
# Link only a C read probe from an existing production target.
set -eu
if [ "$#" -ne 2 ]; then
    printf '%s\n' 'usage: soak_build_queue_probe.sh CARGO_TARGET_DIR OUTPUT' >&2
    exit 2
fi
build="$1/debug/build"
out="$2"
set -- "$build"/libsqlite3-sys-*/out/libsqlcipher.a
test "$#" -eq 1 && test -f "$1"
sqlcipher="$1"
set -- "$build"/openssl-sys-*/out/openssl-build/install/lib/libcrypto.a
test "$#" -eq 1 && test -f "$1"
crypto="$1"
source="$(dirname "$0")/soak_queue_probe.c"
case "$(uname -s)" in
    Darwin) cc -Wall -Wextra -Werror "$source" "$sqlcipher" "$crypto" -framework Security -framework CoreFoundation -o "$out" ;;
    Linux) cc -Wall -Wextra -Werror "$source" "$sqlcipher" "$crypto" -ldl -lpthread -lm -o "$out" ;;
    *) exit 2 ;;
esac
