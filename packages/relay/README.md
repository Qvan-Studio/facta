# @qvan-studio/facta-relay

The self-hosted Facta relay. It stores and forwards ciphertext per sync group and authenticates
every request with a device signature. It never decrypts, never signs and holds no key material.
The only code it shares with the client is [`@qvan-studio/facta-protocol`](../protocol/README.md).

Not published yet. This is the relay core: snapshots, the pairing mailbox, recovery lookup,
`/healthz` and a Docker image are not built, and there is no client that syncs with it yet.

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
| `--trust-proxy` | `FACTA_RELAY_TRUST_PROXY` | `false` (nothing reads it yet) |
| `--log-level` | `FACTA_RELAY_LOG_LEVEL` | `info` |
| (none) | `FACTA_RELAY_CREATE_TOKEN` | unset |

Without `FACTA_RELAY_CREATE_TOKEN`, anyone who can reach the relay can create a group, up to
`--max-groups`. With it, `POST /v1/groups` needs the header `facta-create-token`. It is read from
the environment only, so it does not land in shell history or `ps`.

## Limits

A group holds at most `--max-group-bytes` and 5,000 trust headers; both answer 429
`quota-exceeded`. Deleting content frees bytes; nothing frees trust headers.

So that a full group can still revoke a device or be recovered, these alone may go 64 KiB and 100
headers over:

- a `device-remove` of a currently trusted key;
- a `recovery-rotate` or a `device-add` signed by the current recovery key;
- the structure body of any of those;
- a `key-epoch` after one of them in the same push batch (not one after a `duplicate`).

The `key-epoch`'s own structure body is not covered: on a full group it waits until content is
deleted. Creating a group does not use the reserve.

An upload over its size cap gets 413 as soon as the relay sees it is too large. The relay then
reads and discards up to 8 MiB more, for at most 2 seconds, so the answer is not lost to a
connection reset; a client that sends more than that may see the reset instead.

A request whose headers take over 10 seconds, or whole over 60, gets 408 and its socket is
dropped. The relay checks every 30 seconds, so either can take that much longer.

## Put it behind TLS

The relay speaks plain HTTP. To reach it from another machine, run a reverse proxy that terminates
TLS. **Serve it at the root of its origin and do not let the proxy rewrite the path**: request
signatures cover the path exactly as the relay receives it.

## Endpoints

Every `/v1/groups` request carries the four `facta-*` signature headers. No route takes a query
string. Every authentication failure is the same 401.

| Method and path | Who may sign |
|---|---|
| `POST /v1/groups` | the new device (genesis and first `device-add` signed by the recovery key) |
| `POST /v1/groups/:g/headers` | a trusted device or the current recovery key |
| `POST /v1/groups/:g/headers/query` | a trusted device or the current recovery key |
| `PUT`, `GET /v1/groups/:g/bodies/:opId/:part` | a trusted device or the current recovery key |
| `POST /v1/groups/:g/bodies/delete` | a trusted device only (the recovery key gets 403) |

## Data directory

```
relay.db (+ -wal, -shm)          headers, trust list, body index, nonces
blobs/<group id in hex>/<opId>.<structure|content>
tmp/                             uploads in progress; emptied at startup
```

Directories are mode 0700 and files 0600 (POSIX). Headers and structure parts are kept forever.
Content parts are removed only by a signed delete. Back up the whole directory with the relay
stopped.
