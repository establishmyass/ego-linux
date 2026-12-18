#!/usr/bin/env bash
# Run from a trusted service account, never from an agent's account.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
command=${1:-}
profile=${2:-}
[[ $profile =~ ^[a-z0-9][a-z0-9_-]{0,47}$ ]] || fail 'Expected a private profile id (lowercase letters, digits, - or _)'
[[ $command == create || $command == unlock || $command == lock || $command == status ]] ||
  fail 'Usage: private-profile.sh create ID CLIENT_UID ORIGIN... | unlock ID | lock ID | status ID'
owner_uid=$(id -u)
[[ $owner_uid != 0 ]] || fail 'Run as an unprivileged browser service account'
data_root=${EGO_PRIVATE_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/ego-private}
socket_root=${EGO_BROWSER_SERVICE_DIR:-/tmp/ego-browser-$owner_uid}
image=${EGO_PRIVATE_IMAGE:-localhost/ego-browser-private:dev}
[[ -n ${XDG_RUNTIME_DIR:-} && -d $XDG_RUNTIME_DIR ]] || fail 'A private XDG_RUNTIME_DIR is required'
[[ $(stat -c %u "$XDG_RUNTIME_DIR") == "$owner_uid" ]] || fail 'Runtime directory belongs to another user'
[[ $(stat -c %a "$XDG_RUNTIME_DIR") == 700 ]] || fail 'Runtime directory must have mode 0700'
runtime=$XDG_RUNTIME_DIR/ego-private

private_dir() {
  [[ ! -L $1 ]] || fail "Refusing symlink: $1"
  mkdir -p -- "$1"
  [[ $(stat -c %u "$1") == "$owner_uid" ]] || fail "Directory belongs to another user: $1"
  chmod 700 -- "$1"
}
private_dir "$data_root"
private_dir "$runtime"
private_dir "$socket_root"
chmod 711 "$socket_root"
state=$data_root/$profile
mount_dir=$runtime/$profile
control=$socket_root/$profile
name=ego-private-$owner_uid-$profile
exec 9>"$data_root/.$profile.lock"
flock -n 9 || fail 'Another profile operation is running'

if [[ $command == create ]]; then
  [[ $# -ge 4 ]] || fail 'create requires CLIENT_UID and at least one approved origin'
  client_uid=$3
  [[ $client_uid =~ ^[0-9]+$ && $client_uid != 0 && $client_uid != "$owner_uid" ]] ||
    fail 'CLIENT_UID must be an unprivileged agent user distinct from the browser service user'
  shift 3
  # Validate configuration before creating any persistent state.
  node --input-type=module - "$@" <<'JS'
for (const value of process.argv.slice(2)) {
  const u = new URL(value);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password ||
      u.pathname !== '/' || u.search || u.hash || value.includes(',')) {
    throw new Error('Expected HTTP(S) origins without paths or credentials');
  }
}
JS
  [[ ! -e $state && ! -L $state ]] || fail 'Profile already exists; nothing was changed'
  mkdir -m 700 -- "$state" "$state/cipher"
  # gocryptfs handles the terminal prompt; keys never enter argv or environment.
  gocryptfs -q -nosyslog -init "$state/cipher"
  printf '%s\n' "$client_uid" >"$state/client-uid"
  printf '%s\n' "$@" >"$state/origins"
  echo "Created encrypted profile $profile (locked)"
  exit
fi
[[ $# == 2 ]] || fail 'Unexpected arguments'
[[ -d $state/cipher && ! -L $state && -f $state/client-uid && -f $state/origins ]] || fail 'Unknown or incomplete encrypted profile'
client_uid=$(cat "$state/client-uid")
[[ $client_uid =~ ^[0-9]+$ && $client_uid != 0 && $client_uid != "$owner_uid" ]] || fail 'Invalid client identity'
origins=$(paste -sd, "$state/origins")

if [[ $command == status ]]; then
  if mountpoint -q "$mount_dir"; then
    echo "$profile: unlocked (encrypted volume mounted)"
  else
    echo "$profile: locked (encrypted volume not mounted)"
  fi
  exit
fi

if [[ $command == lock ]]; then
  if podman container exists "$name"; then
    podman stop --time 30 "$name" >/dev/null
    [[ $(podman inspect --format '{{.State.Running}}' "$name") == false ]] || fail 'Browser is still running; volume remains unlocked'
    [[ $(podman inspect --format '{{.State.ExitCode}}' "$name") == 0 ]] ||
      fail 'Browser stopped uncleanly; volume remains unlocked for recovery'
    podman rm "$name" >/dev/null
  fi
  if mountpoint -q "$mount_dir"; then
    fusermount3 -u "$mount_dir" || fail 'Volume is busy; it remains unlocked'
  fi
  [[ ! -S $control/browser.sock ]] || rm -- "$control/browser.sock"
  echo "Locked $profile"
  exit
fi

podman image exists "$image" || fail "Build the browser image first: $image"
grep -Eq '^[[:space:]]*user_allow_other([[:space:]]*(#.*)?)?$' /etc/fuse.conf ||
  fail 'Encrypted container mounts require user_allow_other in /etc/fuse.conf (administrator setup); profile remains locked'
if podman container exists "$name"; then fail 'Container already exists; lock or recover it before unlocking'; fi
mountpoint -q "$mount_dir" && fail 'Volume is already mounted; lock or recover it before unlocking'
private_dir "$mount_dir"
private_dir "$control"
[[ ! -e $control/browser.sock && ! -L $control/browser.sock ]] || fail 'Stale socket; inspect and remove it before unlocking'
# The agent may connect, but cannot replace the socket or read the volume.
setfacl -b "$control"
setfacl -m "u:$client_uid:rx" "$control"

cleanup_failed_start() {
  if podman container exists "$name"; then
    podman stop --time 30 "$name" >/dev/null || return
    podman rm "$name" >/dev/null || return
  fi
  if mountpoint -q "$mount_dir"; then
    fusermount3 -u "$mount_dir" || echo 'Startup failed; volume is still mounted' >&2
  fi
}
trap cleanup_failed_start ERR
# Default daemonization releases the caller's output pipes after the prompt.
gocryptfs -q -allow_other "$state/cipher" "$mount_dir" 9>&-
mountpoint -q "$mount_dir"
[[ $(findmnt -n -o FSTYPE --target "$mount_dir") == fuse.gocryptfs ]]
[[ ,$(findmnt -n -o OPTIONS --target "$mount_dir"), == *,default_permissions,* ]]
chmod 700 "$mount_dir"
# Chromium chroots inside its own user namespace; kernel capability checks remain.
node --input-type=module - "$state/seccomp.json" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const policy = JSON.parse(readFileSync('/usr/share/containers/seccomp.json'));
for (const rule of policy.syscalls) rule.names = rule.names.filter(name => name !== 'chroot');
policy.syscalls = policy.syscalls.filter(rule => rule.names.length);
policy.syscalls.push({ names: ['chroot'], action: 'SCMP_ACT_ALLOW', args: [] });
writeFileSync(process.argv[2], JSON.stringify(policy), { mode: 0o600 });
JS
podman run --detach --name "$name" --pull never \
  --userns keep-id --user "$owner_uid:$(id -g)" \
  --read-only --cap-drop ALL --security-opt no-new-privileges --security-opt "seccomp=$state/seccomp.json" \
  --pids-limit 256 --memory 1g --memory-swap 1g --ulimit core=0:0 \
  --network pasta:--no-map-gw --ipc private --log-driver none \
  --tmpfs /tmp:rw,size=128m,mode=1777 --shm-size 256m \
  --mount "type=bind,src=$mount_dir,dst=/data" \
  --mount "type=bind,src=$control,dst=/control" \
  "$image" --profile "$profile" --socket /control/browser.sock --origins "$origins" >/dev/null 9>&-
ready=false
for ((attempt=0; attempt<150; attempt++)); do
  if [[ -S $control/browser.sock ]]; then ready=true; break; fi
  [[ $(podman inspect --format '{{.State.Running}}' "$name") == true ]] || break
  sleep 0.1
done
if [[ $ready != true ]]; then
  echo 'Browser service failed to start; closing the container and encrypted mount' >&2
  false
fi
setfacl -m "u:$client_uid:rw" "$control/browser.sock"
trap - ERR
echo "Unlocked $profile; socket: $control/browser.sock"
