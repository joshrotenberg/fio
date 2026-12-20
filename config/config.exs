# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :fio,
  ecto_repos: [Fio.Repo],
  # Facilities this node serves. Each is one module using Fio.Facility; its
  # tools appear over MCP and in docs/fio2/tools.md.
  facilities: [
    Fio.Nodes,
    Fio.Activity,
    Fio.Agents,
    Fio.Owners,
    Fio.Tasks,
    Fio.Tasks.Report,
    Fio.Policy,
    Fio.Context,
    Fio.Attention,
    Fio.System
  ],
  generators: [timestamp_type: :utc_datetime]

# The agent runner (gen_agent_server). Personas live here, not in code;
# saved state wins over these seeds, so a persona changed with
# agents_persona_put keeps its change across restarts. Options are the
# backend's own (see options_reference in gen_agent_server). fio names no
# provider: personas whose backend is not installed are skipped, and
# `enabled_backends: ["codex"]` limits a node to the backends listed.
# Task personas whose worker cannot commit (Codex keeps .git read-only under
# workspace_write): fio commits the task worktree when the worker reports
# ready_for_review. See Fio.Tasks.
config :fio, Fio.Tasks, commit_for: ["codex-builder"]

# The fio tools a Codex session may call, and the overrides that expose
# only them and let them run unasked: an unattended turn cannot answer an
# approval prompt. enabled_tools is the boundary, so no approval setting in
# a user's config.toml can reach a tool that is not listed.
codex_worker_tools = ~w(tasks_update task_update context_put context_get context_brief)

codex_owner_tools =
  ~w(nodes_self owners_get owners_rotate tasks_start tasks_get tasks_list tasks_message
     tasks_stop tasks_close agents_job_get agents_job_wait policy_brief policy_check
     context_put context_get context_list context_search context_brief
     attention_ask attention_list)

codex_tools = fn tools ->
  [~s(mcp_servers.fio.enabled_tools=#{JSON.encode!(tools)})] ++
    Enum.map(tools, &~s(mcp_servers.fio.tools.#{&1}.approval_mode="approve"))
end

config :fio, Fio.Agents,
  base: %{"backend" => "claude"},
  max_concurrent: 4,
  # Idempotency keys are kept this long after the start they name, then
  # pruned (checked hourly); a repeat after that starts the work again, so
  # keep ttl_ms above the longest job you would retry.
  requests: [ttl_ms: :timer.hours(24), prune_every_ms: :timer.hours(1)],
  # How each backend is given fio's MCP endpoint, for owners (scoped token)
  # and task workers (runner token). See Fio.Agents.Connection. Tokens go
  # into a 0600 file or into env and secret options, never into an option
  # an admin reads back.
  connect: %{
    "claude" => %{
      # {mcp_config} also carries the session's context key, when it has one.
      "options" => %{"mcp_config" => "{mcp_config}"},
      # Unattended turns cannot answer a permission prompt: allow fio's tools.
      # Deny reads of the node's secrets (tokens, keys, agent state,
      # databases). Read rules do not cover a command a session runs; see
      # design.md, Agents (security). "//" starts an absolute path.
      "append" => %{
        "allowed_tools" => ["mcp__fio"],
        "disallowed_tools" => [
          "Read(/{data_dir}/mcp/**)",
          "Read(/{data_dir}/tokens.json)",
          "Read(/{data_dir}/agents/**)",
          "Read(/{data_dir}/*.db*)"
        ]
      }
    },
    "codex" => %{
      "options" => %{"env" => %{"FIO_MCP_TOKEN" => "{token}"}},
      "append" => %{
        "config_overrides" => [
          ~s(mcp_servers.fio.url="{url}"),
          ~s(mcp_servers.fio.bearer_token_env_var="FIO_MCP_TOKEN")
        ]
      },
      # The session's context key, sent as a header from an env var that
      # the launcher fills from a 0600 file at spawn (never saved).
      "context" => %{
        "options" => %{
          "binary" => "{with_context_key}",
          "env" => %{
            "FIO_CONTEXT_KEY_FILE" => "{context_key_file}",
            "FIO_CONTEXT_EXEC" => "codex"
          }
        },
        "append" => %{
          "config_overrides" => [
            ~s(mcp_servers.fio.env_http_headers={"x-fio-context-key"="FIO_CONTEXT_KEY"})
          ]
        }
      },
      # An owner sees only the tools it works with, and they run unasked
      # (fio issue 238). Nothing else is exposed, whatever config.toml says.
      "scoped" => %{"append" => %{"config_overrides" => codex_tools.(codex_owner_tools)}},
      # A task's worker sees only its report tool and the alias, and they
      # run unasked (an unattended turn cannot answer an approval prompt).
      # enabled_tools is the boundary: no approval setting in a user's
      # config.toml can reach a tool that is not listed.
      "runner" => %{"append" => %{"config_overrides" => codex_tools.(codex_worker_tools)}}
    }
  },
  personas: %{
    "claude-builder" => %{
      "backend" => "claude",
      "description" =>
        "Claude, writes code: edits files and runs commands in its working directory.",
      # Unattended: file edits inside its working directory, and git and mix
      # commands; anything else asks, and an unattended turn cannot answer, so
      # it is refused. This is a convenience, not a sandbox: git (config,
      # hooks, pager) and mix (run, tasks from an edited mix.exs) can run any
      # command, and the allow rules of the node user's own Claude Code
      # settings add to these. Policy will own these rules (design PR 186).
      # Write is checked against Edit rules, so Edit covers both. The rtk
      # forms: where a Claude Code hook rewrites commands through rtk, rules
      # match the rewritten command.
      "options" => %{
        "permission_mode" => "accept_edits",
        "allowed_tools" => [
          "Edit(./**)",
          "Bash(git *)",
          "Bash(mix *)",
          "Bash(rtk git *)",
          "Bash(rtk mix *)"
        ]
      }
    },
    "codex-builder" => %{
      "backend" => "codex",
      "description" =>
        "Codex, writes code: edits files and runs commands in its working directory.",
      # Agents run in <data>/agents/work, which is not a git repository.
      "options" => %{
        "sandbox" => "workspace_write",
        "approval_policy" => "never",
        "skip_git_repo_check" => true
      }
    },
    "claude-reviewer" => %{
      "backend" => "claude",
      "description" => "Claude, reviews: reads and reports, changes nothing.",
      "options" => %{"permission_mode" => "plan"}
    },
    "codex-reviewer" => %{
      "backend" => "codex",
      "description" => "Codex, reviews: reads and reports, changes nothing.",
      "options" => %{
        "sandbox" => "read_only",
        "approval_policy" => "never",
        "skip_git_repo_check" => true
      }
    }
  }

# Policy (docs/fio2/design.md, Minimal Policy). The node's working rules,
# given to every session at its start, and the personas Policy chooses from
# for each role; provider names appear only in the personas.
config :fio, Fio.Policy,
  instructions: """
  - Work on a feature branch and open a pull request; never commit to the default branch.
  - Run the project's formatter, linter and tests before every push.
  - Report what you did, what is next, blockers and decisions, plainly.
  """,
  personas: %{
    "build" => ["claude-builder", "codex-builder"],
    "review" => ["claude-reviewer", "codex-reviewer"]
  }

# Health checks for agent backends, by backend name. A backend without one is
# reported as unknown by system_doctor.
config :fio, Fio.System,
  provider_checks: %{
    "claude" => Fio.System.Checks.Claude,
    "codex" => Fio.System.Checks.Codex
  }

# Where each screen reads a facility from. A facility that does not exist yet
# is a fake with the design's function names (lib/fio/fake); when the real
# one lands, point its key at it and delete the fake.
config :fio, :screen_sources,
  attention: FioWeb.Sources.Attention,
  tasks: FioWeb.Sources.Tasks,
  # No Conversation facility yet: its sample records stand in.
  conversation: Fio.Fake.Conversation,
  owners: FioWeb.Sources.Owners

# Configure the endpoint
# SQLite in WAL mode with a full sync on commit, so an event or record that a
# call reported is still there after a power loss, not only after a restart.
# `Fio.Repo.prepare!` switches a fresh database to WAL before the pool starts.
config :fio, Fio.Repo, journal_mode: :wal, synchronous: :full

config :fio, FioWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: FioWeb.ErrorHTML, json: FioWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: Fio.PubSub,
  live_view: [signing_salt: "IA9qxgJ/"]

# Configure LiveView
config :phoenix_live_view,
  # the attribute set on all root tags. Used for Phoenix.LiveView.ColocatedCSS.
  root_tag_attribute: "phx-r"

# Configure Elixir's Logger
config :logger, :default_formatter,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
