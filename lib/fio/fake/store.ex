defmodule Fio.Fake.Store do
  @moduledoc """
  In-memory sample records for the facilities the screens read before those
  facilities exist (package E). Nothing here is persisted and nothing is
  written to Activity: it is stand-in data, invented, in the record shapes
  `docs/fio2/design.md` gives.

  The fake facility modules (`Fio.Fake.Attention`, `Fio.Fake.Tasks`,
  `Fio.Fake.Conversation`, `Fio.Fake.Owners`) read and write through this
  store. When a real facility lands, its screens switch to it in
  `config :fio, :screen_sources` and its fake module is deleted.
  """

  use Agent

  @doc false
  def start_link(_opts), do: Agent.start_link(&seed/0, name: __MODULE__)

  @doc "The records of one fake facility."
  @spec get(atom()) :: [map()]
  def get(facility), do: Agent.get(__MODULE__, &Map.fetch!(&1, facility))

  @doc "Replaces the records of one fake facility with `fun.(records)`."
  @spec update(atom(), ([map()] -> [map()])) :: :ok
  def update(facility, fun), do: Agent.update(__MODULE__, &Map.update!(&1, facility, fun))

  @doc "Puts the sample records back, for tests."
  @spec reset() :: :ok
  def reset, do: Agent.update(__MODULE__, fn _ -> seed() end)

  @doc "A record id on this node: `<node>/<kind>/<n>`."
  @spec id(String.t()) :: String.t()
  def id(kind), do: "#{Fio.Node.name()}/#{kind}/#{System.unique_integer([:positive])}"

  @doc "Now minus `minutes`, as ISO 8601."
  @spec ago(non_neg_integer()) :: String.t()
  def ago(minutes) do
    DateTime.utc_now()
    |> DateTime.add(-minutes * 60)
    |> DateTime.truncate(:second)
    |> DateTime.to_iso8601()
  end

  defp seed do
    node = Fio.Node.name()

    %{
      owners: [
        owner(node, "banco", "repo", "joshrotenberg/banco", "working"),
        owner(node, "fio", "repo", "joshrotenberg/fio", "needs_answer"),
        owner(node, "adrs dogfood", "project", "adrs", "needs_approval"),
        owner(node, "datalevin reading", "topic", "datalevin", "quiet")
      ],
      attention: [
        %{
          "id" => "#{node}/gate/1",
          "kind" => "gate",
          "from" => "adrs dogfood",
          "action" => "Merge adrs #434?",
          "context" => "serde_json bump. Built by the builder persona, approved by the reviewer.",
          "risk" => "merge",
          "if_unanswered" => "It waits. Merges always ask for this owner.",
          "state" => "open",
          "decided_by" => nil,
          "at" => ago(4)
        },
        %{
          "id" => "#{node}/ask/1",
          "kind" => "ask",
          "from" => "fio",
          "question" => "Should the screens and the plugin share one status vocabulary?",
          "context" => "Blocks the next design change. Recommended: share it now.",
          "options" => ["Take the recommendation", "Keep them apart"],
          "if_unanswered" => "Work continues on the screens; the design change waits.",
          "answer" => nil,
          "state" => "open",
          "at" => ago(26)
        }
      ],
      tasks: [
        task(
          node,
          "Approve the review session",
          "needs_input",
          "codex",
          "adrs dogfood",
          "asked 12 min ago",
          12
        ),
        task(
          node,
          "Cross-review banco 0.1.0-pre.1",
          "ready_for_review",
          "codex",
          "banco",
          "3 findings, all fixed",
          40
        ),
        task(node, "Unattended worker pools", "working", "claude", "fio", "35%", 2),
        task(
          node,
          "#434 serde_json bump",
          "working",
          "claude",
          "adrs dogfood",
          "paused, laptop asleep",
          18
        ),
        task(
          node,
          "Summarize the storage chapter",
          "stopped",
          "codex",
          "datalevin reading",
          "stopped by you",
          300
        ),
        task(node, "Merge fio #90", "done", "claude", "fio", "reviewed", 90)
      ],
      conversation: [
        message(node, "leader", "Overnight, 3 owners made progress and 1 needs you.", 400),
        message(node, "you", "Start adrs wave 0 when the laptop is up. Build, then review.", 160),
        message(
          node,
          "leader",
          "Queued as 3 tasks in adrs dogfood. The reviewer reads the same plan and findings, so nobody re-explains anything.",
          159
        ),
        message(
          node,
          "leader",
          "The laptop went to sleep, so the adrs session paused at #434. I'll resume when it wakes.",
          30
        )
      ]
    }
  end

  defp owner(node, name, kind, subject, state) do
    %{
      "id" => "#{node}/owner/#{String.replace(name, " ", "-")}",
      "name" => name,
      "kind" => kind,
      "subject" => subject,
      "checkouts" => [],
      "persona" => "builder",
      "agent" => "owner-#{String.replace(name, " ", "-")}",
      "state" => state,
      "node" => node
    }
  end

  defp task(node, title, state, provider, owner, report, minutes) do
    %{
      "id" => "#{node}/task/#{System.unique_integer([:positive])}",
      "title" => title,
      "state" => state,
      "started_by" => "leader",
      "owner" => owner,
      "persona" => "#{provider}-builder",
      "provider" => provider,
      "job" => nil,
      "last_report" => report,
      "question" => nil,
      "options" => nil,
      "outputs" => [],
      "tags" => [],
      "priority" => "normal",
      "at" => ago(minutes)
    }
  end

  defp message(node, from, text, minutes) do
    %{
      "id" => "#{node}/message/#{System.unique_integer([:positive])}",
      "thread" => "#{node}/thread/leader",
      "from" => from,
      "text" => text,
      "at" => ago(minutes),
      "refs" => []
    }
  end
end
