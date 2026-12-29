# @qvan-studio/facta-relay

The self-hosted Facta relay. It stores and forwards ciphertext per sync group and authenticates
every request with a device signature. It never decrypts, never signs and holds no key material.
The only code it shares with the client is [`@qvan-studio/facta-protocol`](../protocol/README.md).

Not published yet, neither the package nor the image, and there is no client that syncs with it
yet.

## Run

```
facta relay [flags]        # data under $FACTA_HOME/relay
facta-relay [flags]        # data under ./facta-relay-data
```

It prints `facta relay listening on http://<host>:<port>`, then one JSON log line per request.
SIGINT or SIGTERM stops it (exit 0). Invalid configuration exits 2; a failure to start exits 1.
Run one relay per data directory.

| Flag | Environment | Default |
|---|---|---|
| `--host` | `FACTA_RELAY_HOST` | `127.0.0.1` |
| `--port` | `FACTA_RELAY_PORT` | `8710` (`0` = any free port) |
| `--data-dir` | `FACTA_RELAY_DATA_DIR` | see above |
| `--max-group-bytes` | `FACTA_RELAY_MAX_GROUP_BYTES` | `1073741824` |
| `--requests-per-minute` | `FACTA_RELAY_REQUESTS_PER_MINUTE` | `600` per group |
| `--max-groups` | `FACTA_RELAY_MAX_GROUPS` | `32` |
| `--max-body-bytes` | `FACTA_RELAY_MAX_BODY_BYTES` | `524288` |
| `--max-snapshot-bytes` | `FACTA_RELAY_MAX_SNAPSHOT_BYTES` | `67108864` (64 MiB) |
| `--trust-proxy` | `FACTA_RELAY_TRUST_PROXY` | `false` (see [TLS](#put-it-behind-tls)) |
| `--log-level` | `FACTA_RELAY_LOG_LEVEL` | `info` |
| (none) | `FACTA_RELAY_CREATE_TOKEN` | unset |

Without `FACTA_RELAY_CREATE_TOKEN`, anyone who can reach the relay can create a group, up to
`--max-groups`. With it, `POST /v1/groups` needs the header `facta-create-token`. It is read from
the environment only, so it does not land in shell history or `ps`.

To register a sync group on such a relay, set the same variable for the first device's
`facta init --relay`:

```
read -rs FACTA_RELAY_CREATE_TOKEN && export FACTA_RELAY_CREATE_TOKEN
facta init --relay https://relay.example.com
unset FACTA_RELAY_CREATE_TOKEN
```

`read -rs` keeps the value out of shell history. `init` sends it only with the request that creates
the group, and stores it nowhere. A device that joins or restores a group creates none, so it does
not need the token. It may be up to 1024 printable ASCII characters, with no space at either end.
If the relay refuses, `init` says that it may need a create token, or that it has no room for
another group (`--max-groups`).

## Docker

Build from the repository root and run:

```
docker build -f packages/relay/Dockerfile -t facta-relay .
docker run -d --name facta-relay -p 127.0.0.1:8710:8710 -v facta-relay-data:/data facta-relay
```

It runs as the `node` user (uid 1000), listens on 8710, keeps its data in `/data` and reports its
health from `/healthz`. A host directory mounted on `/data` must be owned by uid 1000. The
healthcheck calls `127.0.0.1` on `FACTA_RELAY_PORT`, so change the port with that variable, not
with `--port`.

## Limits

A group holds at most `--max-group-bytes` and 5,000 trust headers; both answer 429
`quota-exceeded`. Deleting content frees bytes; nothing frees trust headers.

So that a full group can still revoke a device or be recovered, these alone may go 64 KiB and 100
headers over:

- a `device-remove` of a currently trusted key;
- a `recovery-rotate` or a `device-add` signed by the current recovery key;
- a `key-epoch` after one of them in the same push batch (not one after a `duplicate`);
- the structure body of any op accepted this way, the `key-epoch`'s wrapped epoch keys included.

They all share the same 64 KiB; what does not fit waits until content is deleted. Creating a group
does not use the reserve.

A group keeps the two newest snapshots, each at most `--max-snapshot-bytes`. The manifest inside is
stored a second time for listings: at most 64 KiB of JSON (413), as sent and as stored, and 8
objects and arrays deep (400). An upload, blob and stored manifest, is checked against the quota net
of the snapshot it replaces.

Of an uploaded blob the relay parses only the `manifest` and `signature` members. It checks that the
blob is UTF-8 and one JSON object with nothing but whitespace around it, that its strings and
brackets close, and that neither member is named twice (400). **It does not check the rest**, which
need not even be valid JSON inside another member: the receiving client must verify the whole
snapshot.

The relay holds a whole snapshot in memory while it takes it, so it decides from the headers whether
to read one at all: 401 unless the four `facta-*` headers are complete, well formed, inside the time
window and name a key of the group, and 429 with `retry-after` over `--requests-per-minute` uploads
a minute from the group (counted apart from its other requests) or while the group already has an
upload running, or the relay four. Like any request, an upload has 60 seconds to arrive, and it holds
its place until then.

The pairing mailbox takes, per client address, 10 new mailboxes and 300 slot requests a minute. An IPv6
client is counted by its /64.
At most 1,000 mailboxes are open, each for 10 minutes, with up to 64 KiB per slot and 256 KiB in
all. Mailboxes are lost on restart. After it expires a mailbox answers 410 for at least another
10 minutes, then 404.

An upload over its size cap gets 413 as soon as the relay sees it is too large. The relay then
reads and discards up to 8 MiB more, for at most 2 seconds, so the answer is not lost to a
connection reset; a client that sends more than that may see the reset instead.

A request whose headers take over 10 seconds, or whole over 60, gets 408 and its socket is
dropped. The relay checks every 30 seconds, so either can take that much longer.

## Put it behind TLS

The relay speaks plain HTTP. To reach it from another machine, run a reverse proxy that terminates
TLS. **Serve it at the root of its origin and do not let the proxy rewrite the path**: request
signatures cover the path exactly as the relay receives it.

Behind a proxy every client has the proxy's address, so the per-address limits are shared. With
`--trust-proxy` the relay counts by the **last** `x-forwarded-for` entry instead: the one the proxy
in front of it added. A proxy that appends to the header (nginx:
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`) and one that overwrites it both
work. Earlier entries are whatever the client sent, and are ignored. Use the flag only when every
request comes through such a proxy: a client that reaches the relay directly, or through a proxy
that leaves the header alone, writes the last entry itself.

Behind two proxies (a CDN, then nginx) the last entry is the outer proxy's address, so everyone who
comes through it shares one limit. To count by client there, have the inner proxy overwrite the
header with the client's address it takes from the outer one (nginx: `set_real_ip_from` and
`real_ip_header`, then `proxy_set_header X-Forwarded-For $remote_addr;`).

## Endpoints

Requests under `/v1/groups` and `/v1/recovery` carry the four `facta-*` signature headers. The
pairing and health routes are unsigned. No route takes a query string. Every authentication failure
is the same 401.

| Method and path | Who may sign |
|---|---|
| `POST /v1/groups` | the new device (genesis and first `device-add` signed by the recovery key) |
| `POST /v1/groups/:g/headers` | a trusted device or the current recovery key |
| `POST /v1/groups/:g/headers/query` | a trusted device or the current recovery key |
| `PUT`, `GET /v1/groups/:g/bodies/:opId/:part` | a trusted device or the current recovery key |
| `POST /v1/groups/:g/bodies/delete` | a trusted device only (the recovery key gets 403) |
| `PUT /v1/groups/:g/snapshots/:id` | the trusted device named as the manifest's producer |
| `GET /v1/groups/:g/snapshots/latest`, `GET …/snapshots/:id` | a trusted device only (the recovery key gets 403) |
| `POST /v1/recovery/lookup` | the current recovery key of a group |
| `POST /v1/pairing`, `PUT`, `GET /v1/pairing/:id/:slot` | nobody; limited by client address |
| `GET /healthz` | nobody; answers `{"ok":true,"protocolVersion":1}` |

## Data directory

```
relay.db (+ -wal, -shm)          headers, trust list, body and snapshot indexes, nonces
blobs/<group id in hex>/<opId>.<structure|content>
snapshots/<group id in hex>/<snapshot id>.blob
tmp/                             uploads in progress; emptied at startup
```

Directories are mode 0700 and files 0600 (POSIX). Headers and structure parts are kept forever.
Content parts are removed only by a signed delete, and a snapshot when two newer ones exist. Back up the whole directory with the relay
stopped.
