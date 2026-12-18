# Private browser services (development)

Run one ego-browser container per assigned agent. Codex and Pi stay outside.
The trusted service account owns Chromium, the encrypted profile and Podman.
Clients receive only a Unix socket for a fixed profile, with a small set of
browser actions. This mode is separate from the existing local `nodejs` SDK.

## Trust and identity

- Use a dedicated unprivileged Linux service account with its own home,
  rootless Podman storage, subordinate UID/GID ranges and `0700` runtime directory.
  Agents must not have its shell, sudo access, Podman socket, or write access
  to its installed launcher, configuration or image.
- Give each agent a distinct client Linux UID if their browser access must be
  mutually exclusive. They do not need to run in containers. Socket ACLs
  authorize UIDs: two agents sharing a UID can use each other's granted sockets.
  Changing `--profile` or an environment variable is not proof of identity.
- Only the service sees decrypted files and gocryptfs keys. The host operator
  and kernel remain trusted. A host administrator can inspect a running service.

The trusted operator should deploy a reviewed copy of this branch into a path
that agents cannot modify. Do not run a privileged/service launcher out of an
agent-writable checkout. Development tests deliberately use a temporary fixture
under the developer account; they do not convert that account into a production
security boundary.

## Host prerequisites

Install Node 22+, rootless Podman with `pasta`, Chromium's user-namespace support,
gocryptfs, FUSE 3, `setfacl`, `findmnt` and `flock`. The launcher expects the
Podman seccomp baseline at `/usr/share/containers/seccomp.json`.

An administrator must enable the exact line `user_allow_other` in
`/etc/fuse.conf`. For example, `SUDO_EDITOR=/usr/bin/nano sudoedit /etc/fuse.conf`.
This permits gocryptfs to mount with `-allow_other` so Podman's setup identity
can inspect the bind mount. gocryptfs also enables `default_permissions`; the
launcher verifies that option and keeps the mounted root and its runtime parent
`0700`. Clients still cannot traverse/read the decrypted data. Without this
prerequisite the launcher refuses to unlock. It never falls back to plaintext.

The container runs without added capabilities, with `no-new-privileges`, private
network/PID/IPC namespaces, a read-only root, memory-backed temporary storage,
no published ports, no host display, no container log driver and core dumps
disabled. A copy of the host seccomp baseline permits `chroot`, needed by
Chromium inside its own user namespace; all other baseline rules remain.
There is no `--no-sandbox`, `SYS_ADMIN`, or unconfined seccomp fallback.

The host must protect swap, hibernation and diagnostic dumps too. In particular,
the host-side gocryptfs daemon holds a key in memory. Container memory limits
alone do not establish protection for that daemon's memory.

## Operator workflow

Run these commands as the **service account**, from its trusted deployment.
The service account needs a valid private `XDG_RUNTIME_DIR` and working rootless
Podman; provision those using the host's normal account/login management.

```bash
podman build -f deploy/private-browser/Containerfile -t localhost/ego-browser-private:dev .

# Replace 1101/1102 with the actual, distinct agent client UIDs.
bash scripts/private-profile.sh create codex 1101 https://example.com
bash scripts/private-profile.sh create pi 1102 https://example.com
bash scripts/private-profile.sh unlock codex
bash scripts/private-profile.sh unlock pi
```

gocryptfs asks for a passphrase in the operator's terminal. Enter it there;
do not put it in command-line arguments, environment variables, chat, or a
plaintext password file. `create` refuses an existing profile. New profiles are
empty; personal Chrome profiles are neither read nor migrated.

The launcher prints the client socket path. Its defaults are:

- Ciphertext and protected operator configuration:
  `~/.local/share/ego-private/<profile>/`.
- Decrypted mount: `$XDG_RUNTIME_DIR/ego-private/<profile>/`, service-only.
- Client socket: `/tmp/ego-browser-<service-uid>/<profile>/browser.sock`.

`EGO_PRIVATE_HOME`, `EGO_BROWSER_SERVICE_DIR` and `EGO_PRIVATE_IMAGE` can select
operator-controlled locations/image. Use a reviewed immutable image ID for a
deployment; the `:dev` tag is for development. Socket directories grant the
client traversal/read access, never directory-write access. The socket itself
grants only the assigned client UID read/write access.

```bash
bash scripts/private-profile.sh status codex
bash scripts/private-profile.sh lock codex
```

Lock stops the service, checks a clean container exit, removes it and normally
unmounts the volume. A busy mount or unclean browser exit is an error; it remains
visibly unlocked for operator recovery. There is no lazy unmount or success
message hiding a failed lock. After a crash, first confirm no browser/container
is still writing before repairing or unmounting the volume. Back up ciphertext
and its gocryptfs configuration; loss of the passphrase/configuration can mean
loss of the profile. Encryption does not prevent rollback of an older valid copy.

## Agent workflow

Install this branch's CLI where the client UID can read it (or invoke
`node /path/to/deployment/bin/ego-browser` directly; the remote client needs no
ego-lite SDK). Set the socket directory to
the operator-provided location; this environment variable contains no cookie
or encryption key:

```bash
export EGO_BROWSER_SERVICE_DIR=/tmp/ego-browser-1200
ego-browser remote --profile codex status
ego-browser remote --profile codex navigate https://example.com
ego-browser remote --profile codex snapshot
ego-browser remote --profile codex fill @2 'search text'
ego-browser remote --profile codex click @3
ego-browser remote --profile codex press Enter
```

Alternatively pass `--socket /absolute/path/browser.sock` before the action.
The server's profile is fixed at startup; the client cannot switch it. A missing
socket, lock or permission denial never triggers local browser startup.

| Action | Arguments | Result |
| --- | --- | --- |
| `status` | none | Fixed profile ID and readiness |
| `navigate` | HTTP(S) URL on an approved origin | Starts navigation |
| `snapshot` | none | JSON `content` with accessibility text and `ref=N` |
| `click` | `@N` from the latest snapshot | Clicks a main-document element |
| `fill` | `@N`, text | Replaces a supported text input/textarea value |
| `press` | Enter, Tab, Escape, arrows, Backspace, Delete | Sends that key |
| `screenshot` | none | JSON PNG `data` in base64 |

Poll snapshots for the expected content after navigation. Every mutation
invalidates references. The first version has one page; popups, cross-frame
actions, downloads and file uploads are unavailable. Login uses the same page
actions; this version has no separate graphical operator login workflow.

Requests are bounded JSON over the Unix socket. Unknown fields and actions
are rejected. There are no arbitrary scripts, expressions, CDP forwarding,
cookie/storage reads, network-header inspection, or filesystem endpoints.
Client errors are fixed text rather than raw browser errors. The browser uses
a private CDP pipe, with no TCP debugging listener or reusable DevTools URL.

## Limits of the privacy claim

The service blocks direct access to credentials. An authorized browser can
still act as the signed-in account and read what the site displays. An approved
site can expose a non-HttpOnly cookie in its page, or reflect even an HttpOnly
cookie received by its server. No generic click/screenshot API can promise that
an arbitrary website will never display a credential.

The origin list gates requested page navigations and intercepted document
redirects/frames. It is not an outbound firewall for every worker, WebSocket or
subresource. Approve sites you trust; use an external network policy when full
egress restriction is required. Snapshots, screenshots and anything clients
copy out are outside profile encryption.

## Verification

```bash
npm test
# Requires a built image, FUSE host setup, and two subordinate UIDs:
python3 test/private-profile.integration.py
# Separately tests containers and client ACLs with disposable plain dummy data:
python3 test/private-profile.integration.py --transport-only
```

The full integration test uses fresh dummy profiles, rejects wrong passwords,
checks both client identities and cross-client denial, checks profile-file
denial, distinct login sessions, pipe-only CDP, clean shutdown/unmount and
absence of a known cookie marker in encrypted backing files. It reopens a locked profile to
verify login persistence and holds a mount busy to verify that locking fails
visibly. The transport-only test uses the same client UIDs but explicitly does
not validate encryption. Neither test deploys real agents
or opens real login profiles.

Host-side gocryptfs daemon diagnostics use its default logging route; include
host logging in the operator's privacy policy.

Design sources: [gocryptfs cryptography](https://nuetzlich.net/gocryptfs/forward_mode_crypto/),
[gocryptfs threat model](https://nuetzlich.net/gocryptfs/threat_model/),
[Podman run](https://docs.podman.io/en/latest/markdown/podman-run.1.html), and
[Chromium sandbox](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/sandboxing.md).
