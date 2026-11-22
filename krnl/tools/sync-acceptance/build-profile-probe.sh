#!/bin/sh
# Link the read-only test probe to the same vendored SQLCipher as this target.
set -eu

if [ "$#" -ne 2 ]; then
    printf '%s\n' 'usage: build-profile-probe.sh CARGO_TARGET_DIR OUTPUT' >&2
    exit 2
fi

build="$1/debug/build"
output="$2"
set -- "$build"/libsqlite3-sys-*/out/libsqlcipher.a
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    printf '%s\n' 'expected one bundled libsqlcipher.a from the core build' >&2
    exit 2
fi
sqlcipher="$1"
set -- "$build"/openssl-sys-*/out/openssl-build/install/lib/libcrypto.a
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    printf '%s\n' 'expected one bundled libcrypto.a from the core build' >&2
    exit 2
fi
crypto="$1"
source="$(dirname "$0")/profile-probe.c"

case "$(uname -s)" in
    Darwin) cc -Wall -Wextra -Werror "$source" "$sqlcipher" "$crypto" -framework Security -framework CoreFoundation -o "$output" ;;
    Linux) cc -Wall -Wextra -Werror "$source" "$sqlcipher" "$crypto" -ldl -lpthread -lm -o "$output" ;;
    *) printf '%s\n' 'build the SQLCipher probe with the platform C compiler and the core build libraries' >&2; exit 2 ;;
esac
