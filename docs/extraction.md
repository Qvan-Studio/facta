# Transcript extraction

Agents save memories with the MCP `remember` tool, and they often forget to. With extraction on,
Facta also reads a finished Claude Code session and saves the durable facts in it: preferences,
conventions, decisions, gotchas and project facts.

**It is off by default.** While it is off, no transcript is read and nothing is sent anywhere.

The package is not published to npm yet, so the `npx` command below does not work from the
registry today.

## Turn it on

Edit `~/.facta/config.json` (or `$FACTA_HOME/config.json`), then run `npx --ignore-scripts @qvan-studio/facta init`
again. `init` adds the `Stop` hook to Claude Code, which it registers only while extraction is on.
The daemon reads the file when it starts, so restart it too: end the `facta daemon` process, and
the MCP server starts a new one when it next needs it.

### A local model with Ollama

```json
{ "extraction": { "enabled": true } }
```

This uses `qwen2.5:7b-instruct` at `http://127.0.0.1:11434`; set `model` or `baseUrl` to change
either. Facta never pulls a model: run `ollama pull qwen2.5:7b-instruct` yourself. Use a local
model, because [Ollama's cloud models do not support structured
outputs](https://docs.ollama.com/capabilities/structured-outputs). Facta asks for a 16,384 token
context, because Ollama's default on machines with less than 24 GiB of VRAM is 4k and it cuts a
longer prompt without an error.

### An OpenAI-compatible endpoint with your key

```json
{
  "extraction": {
    "enabled": true,
    "provider": "openai-compatible",
    "baseUrl": "https://api.example.com/v1",
    "model": "your-model",
    "apiKeyEnv": "EXAMPLE_API_KEY"
  }
}
```

`baseUrl`, `model` and `apiKeyEnv` are required. `baseUrl` must use `https` unless the host is
`127.0.0.1`, `localhost` or `[::1]`. The endpoint must support
[strict structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)
(`response_format` of type `json_schema`). There is no free-form fallback: a server that rejects
it fails the job with `bad_request`, and one that ignores it and answers in prose or fenced JSON
with [`unusable_answer`](#when-the-answer-cannot-be-used). Facta sends the model, the messages and
`response_format`, and no `temperature`, which OpenAI's reasoning models refuse.

### Where to put the key

Facta reads the key only from the environment variable that `apiKeyEnv` names. It never writes it
to `config.json`, a service definition or a log, and `config.json` is refused if `extraction`
holds an `apiKey`, `key`, `token` or `secret` field.

The variable must be in the **daemon's** environment. `init` installs the daemon as a login service,
which does not read your shell profile, so set the variable for the service and then restart the
daemon:

| OS | How |
|---|---|
| macOS | `launchctl setenv EXAMPLE_API_KEY …` |
| Linux | a file in `~/.config/environment.d/`, or `systemctl --user set-environment` |
| Windows | a user environment variable |

Without the service (`init --no-service`), the MCP server starts the daemon, which then inherits the
environment of the agent that started it.

`facta status` says when the key is missing, and jobs then fail with `missing_api_key` without
sending anything.

### Other settings

`transcriptRoots`: up to 8 absolute directories to read transcripts from, besides
`~/.claude/projects`. You need this if Claude Code keeps its files elsewhere
(`CLAUDE_CONFIG_DIR`).

## What is sent to the model

Only your prompts and the agent's prose, after two steps on your machine:

1. **Filtered.** Tool calls, tool results, thinking, meta, sidechain and non-interactive records
   are dropped.
2. **Redacted.** Well-known credential shapes are replaced, checked again on the text in the
   form in which it is sent. This is best effort: a secret in an unusual shape, or personal data
   you typed, is sent as it is.

With an endpoint that is not on your machine, the daemon logs its origin once at start. An Ollama
`baseUrl` on another machine may use plain `http`, which sends the text unencrypted. Redirects are
never followed.

Sessions outside a repository with a remote, and scripted sessions (`claude -p`, Agent SDK runs),
never become memories.

## What is saved

The model's answer is untrusted. Each fact is validated against a schema, redacted again, and
saved with the source `extracted`, so it goes through the same dedup as any other memory and
[prune](design.md#prune) may expire it. At most 20 facts are saved for one handoff.

Because dedup applies, an extracted fact that is close to a memory saved by an agent or by an
earlier extraction replaces its text. The old text stays in that memory's history. It never
changes a memory you wrote yourself or asked an agent to save: then the fact is dropped.

## When the answer cannot be used

`unusable_answer` means the model answered, but not with something Facta can read: the answer was
not JSON, not the object the schema describes, cut off by a token limit or a content filter, or a
refusal. That is not the same as a model that found nothing to remember, which answers with an
empty list. Nothing from the session is saved or counted as done, so the next handoff of the same
session sends it again. If it keeps happening, use a model that supports structured outputs.

A single invalid fact in an otherwise usable answer is dropped, and the rest are saved.

## When it runs

`SessionEnd` queues the session at once. `Stop` fires after every turn, so it queues the session
ten minutes later, and each further `Stop` moves that back. Only what is new since the last run is
sent. A long stretch of text is cut into at most 8 requests, keeping the latest part. A session
that ends, or stops again, while its job is running is run once more afterwards.

A model that cannot be reached, or whose answer cannot be used, is tried again after 1, 5 and 30
minutes. Stopping the daemon in
the middle of a job does not use up one of those tries; a job interrupted 5 times in a row fails
with `interrupted`. `facta status` shows the counts and the last error.

Records of finished jobs are deleted after 30 days, when the daemon starts and then daily. With
extraction turned off again they are still deleted, but only when the daemon starts. A job that
had not finished when you turned it off keeps its record (session id, transcript path and
repository) until extraction is on again.

Extraction reads Claude Code transcripts only.
