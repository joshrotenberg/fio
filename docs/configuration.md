# Configuration

The server keeps its data in `data/` (or `FIO_DATA`):

| File            |                                                                   |
| --------------- | ----------------------------------------------------------------- |
| `fio.db`        | the conversation, the repo list, jobs, records, and research      |
| `fio.token`     | the app's own key; with no token, auth is off                     |
| `github.token`  | GitHub token with repo scope; `gh auth token` is used when absent |
| `anthropic.key` | Anthropic API key; without it the capo uses `claude -p`           |
| `openai.key`    | OpenAI API key; enables the `openai` provider                     |

`FIO_CAPO_PROVIDER` is one of `anthropic`, `claude-code`, `openai`, or `local`. The `local`
provider is configured when both `FIO_LOCAL_URL` (for Ollama, `http://localhost:11434/v1`)
and `FIO_LOCAL_MODEL` are set; it sends no key.

Every external dependency comes from configuration with local defaults, read once at
startup, so the same build runs locally and on a Sprite.

| Variable              | Default                                       |                                      |
| --------------------- | --------------------------------------------- | ------------------------------------ |
| `PORT`                | 8080                                          |                                      |
| `FIO_DATA`            | `./data`                                      | database and secrets                 |
| `FIO_TOKEN`           | contents of `fio.token`                       | required as `?k=`, cookie, or Bearer |
| `FIO_REPOS`           | `joshrotenberg/fio,joshrotenberg/parole`      | seeds the repo list, comma-separated |
| `FIO_CAPO_PROVIDER`   | `anthropic` if configured, else `claude-code` | the capo's provider                  |
| `FIO_ANTHROPIC_MODEL` | `claude-opus-5-5`                             | model for the Anthropic provider     |
| `FIO_CLAUDE_MODEL`    | `sonnet`                                      | model passed to `claude -p`          |
| `FIO_OPENAI_MODEL`    | `gpt-5`                                       | model for the OpenAI provider        |
| `FIO_OPENAI_URL`      | `https://api.openai.com/v1`                   | base URL for the OpenAI provider     |
| `FIO_LOCAL_URL`       | none                                          | `local` provider, with the model     |
| `FIO_LOCAL_MODEL`     | none                                          | model on the local server            |
| `ANTHROPIC_API_KEY`   | contents of `anthropic.key`                   |                                      |
| `OPENAI_API_KEY`      | contents of `openai.key`                      |                                      |
| `GITHUB_TOKEN`        | contents of `github.token`                    |                                      |
