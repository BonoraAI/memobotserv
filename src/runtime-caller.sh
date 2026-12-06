#!/bin/sh
__MEMOBOT_POSIX_ASSIGNMENT__

set -f
unset MEMOBOT_GITHUB_TOKEN NODE_OPTIONS NODE_PATH ENV BASH_ENV LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT \
    DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FALLBACK_LIBRARY_PATH

fail() {
    printf '{"status":"failed","code":"%s"}\n' "$1" >&2
    exit 1
}

sha_pin() {
    [ "${#1}" -eq 64 ] || return 1
    case $1 in *[!0123456789abcdef]*) return 1 ;; esac
}

case $0 in /*/runtime-caller.sh) ;; *) fail LAUNCH_ENVIRONMENT_UNSAFE ;; esac
case $node in /*) ;; *) fail NODE_CHANGED ;; esac
case $installation_id in
    *[!0123456789abcdef-]*|*-*-*-*-*-*) fail RELEASE_INTEGRITY ;;
    ????????-????-????-????-????????????) ;;
    *) fail RELEASE_INTEGRITY ;;
esac
sha_pin "$node_sha256" || fail NODE_CHANGED
sha_pin "$launcher_sha256" || fail RELEASE_INTEGRITY

agent_id=
role=
case ${1-} in
    mcp)
        case $# in 3|5) ;; *) fail LAUNCH_ENVIRONMENT_UNSAFE ;; esac
        [ "$2" = --agent-id ] || fail LAUNCH_ENVIRONMENT_UNSAFE
        agent_id=$3
        case $agent_id in
            ''|[!abcdefghijklmnopqrstuvwxyz0123456789]*|*[!abcdefghijklmnopqrstuvwxyz0123456789_-]*|\
                con|prn|aux|nul|com[1-9]|lpt[1-9]) fail LAUNCH_ENVIRONMENT_UNSAFE ;;
        esac
        [ "${#agent_id}" -le 64 ] || fail LAUNCH_ENVIRONMENT_UNSAFE
        role=read-only
        if [ "$#" -eq 5 ]; then
            [ "$4" = --role ] || fail LAUNCH_ENVIRONMENT_UNSAFE
            case $5 in read-only|agent|admin) role=$5 ;; *) fail LAUNCH_ENVIRONMENT_UNSAFE ;; esac
        fi
        set -- mcp
        ;;
    collect|routine|sync|upgrade|uninstall|--help) ;;
    --preflight) [ "$#" -eq 1 ] || fail LAUNCH_ENVIRONMENT_UNSAFE ;;
    *) fail LAUNCH_ENVIRONMENT_UNSAFE ;;
esac

case ${HOME-} in /*) ;; *) fail LAUNCH_ENVIRONMENT_UNSAFE ;; esac
clean_home=$(CDPATH=; cd -P "$HOME" 2>/dev/null && pwd -P) || fail LAUNCH_ENVIRONMENT_UNSAFE
[ "$clean_home" != / ] || fail LAUNCH_ENVIRONMENT_UNSAFE
script_dir=${0%/*}
physical_dir=$(CDPATH=; cd -P "${script_dir:-/}" 2>/dev/null && pwd -P) || fail RELEASE_INTEGRITY
[ "${script_dir:-/}" = "$physical_dir" ] && [ -f "$0" ] && [ ! -L "$0" ] || fail RELEASE_INTEGRITY
launcher=$script_dir/launcher.cjs
state=$script_dir/installation.json
[ -f "$launcher" ] && [ ! -L "$launcher" ] && [ -f "$state" ] && [ ! -L "$state" ] || fail RELEASE_INTEGRITY
[ -f "$node" ] && [ -x "$node" ] && [ ! -L "$node" ] || fail NODE_CHANGED

os=$(/usr/bin/env -i LC_ALL=C /usr/bin/uname -s 2>/dev/null) || fail LAUNCH_ENVIRONMENT_UNSAFE
case $os in Darwin|Linux) ;; *) fail LAUNCH_ENVIRONMENT_UNSAFE ;; esac

verify_hash() {
    case $os in
        Darwin) actual=$(/usr/bin/env -i LC_ALL=C /usr/bin/shasum -a 256 2>/dev/null <"$1") || return 1 ;;
        Linux) actual=$(/usr/bin/env -i LC_ALL=C /usr/bin/sha256sum 2>/dev/null <"$1") || return 1 ;;
    esac
    [ "${actual%% *}" = "$2" ]
}

verify_hash "$node" "$node_sha256" || fail NODE_CHANGED
verify_hash "$launcher" "$launcher_sha256" || fail RELEASE_INTEGRITY
/usr/bin/env -i "HOME=$clean_home" PATH=/usr/bin:/bin LC_ALL=C "$node" "$launcher" --preflight \
    >/dev/null 2>&1 || fail RELEASE_INTEGRITY

case $1 in
    --preflight) exit 0 ;;
    sync|mcp) ;;
    *) exec /usr/bin/env -i "HOME=$clean_home" PATH=/usr/bin:/bin LC_ALL=C "$node" "$launcher" "$@" ;;
esac

# The clean shell reads the token itself. It never becomes an argument to env or Node.
set -- /bin/sh -c '
    fail() {
        printf "{\"status\":\"failed\",\"code\":\"CREDENTIAL_UNAVAILABLE\"}\n" >&2
        exit 1
    }
    os=$1 node=$2 launcher=$3 installation_id=$4 agent_id=$5 role=$6
    shift 6
    case $os in
        Darwin) token=$(/usr/bin/security find-generic-password -s "memobotserv:$installation_id" -a memobotserv -w 2>/dev/null) || fail ;;
        Linux) token=$(/usr/bin/secret-tool lookup service memobotserv installation "$installation_id" 2>/dev/null) || fail ;;
    esac
    case $token in
        *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_]*) fail ;;
        github_pat_*) ;;
        *) fail ;;
    esac
    [ "${#token}" -ge 31 ] && [ "${#token}" -le 523 ] || fail
    MEMOBOT_GITHUB_TOKEN=$token
    export MEMOBOT_GITHUB_TOKEN
    unset token DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR
    if [ "$1" = mcp ]; then
        MEMOBOT_AGENT_ID=$agent_id MEMOBOT_ROLE=$role
        export MEMOBOT_AGENT_ID MEMOBOT_ROLE
    fi
    exec "$node" "$launcher" "$@"
' memobotserv-vault "$os" "$node" "$launcher" "$installation_id" "$agent_id" "$role" "$@"

if [ "$os" = Linux ]; then
    case ${DBUS_SESSION_BUS_ADDRESS-} in
        '') ;;
        *';'*) fail CREDENTIAL_UNAVAILABLE ;;
        unix:path=/*|unix:abstract=?*) set -- "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS" "$@" ;;
        *) fail CREDENTIAL_UNAVAILABLE ;;
    esac
    case ${XDG_RUNTIME_DIR-} in
        '') ;;
        /*)
            [ -d "$XDG_RUNTIME_DIR" ] && [ ! -L "$XDG_RUNTIME_DIR" ] || fail CREDENTIAL_UNAVAILABLE
            set -- "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "$@"
            ;;
        *) fail CREDENTIAL_UNAVAILABLE ;;
    esac
fi
exec /usr/bin/env -i "HOME=$clean_home" PATH=/usr/bin:/bin LC_ALL=C "$@"
