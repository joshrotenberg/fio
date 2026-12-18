defmodule Fio.Agents.Meta do
  @moduledoc false
  # Kind and parent of the agents fio started, keyed by agent name. A stand-in
  # for labels on agents in gen_agent_server (package C).
  use Ecto.Schema

  import Ecto.Query, only: [from: 2]

  alias Fio.Repo

  @kinds ~w(leader owner task)

  @primary_key {:agent, :string, autogenerate: false}
  schema "agents_meta" do
    field :kind, :string
    field :parent, :string
    field :inserted_at, :utc_datetime_usec
  end

  @doc "The kinds an agent can have."
  def kinds, do: @kinds

  @doc "Records (or replaces) an agent's kind and parent. On disk before it returns."
  def put!(agent, kind, parent) when kind in @kinds do
    Repo.insert!(
      %__MODULE__{agent: agent, kind: kind, parent: parent, inserted_at: DateTime.utc_now()},
      on_conflict: {:replace, [:kind, :parent, :inserted_at]},
      conflict_target: :agent
    )

    :ok
  end

  @doc "Forgets an agent's kind and parent."
  def delete(agent) do
    Repo.delete_all(from m in __MODULE__, where: m.agent == ^agent)
    :ok
  end

  @doc "Kind and parent for each of `agents` that has them, as `%{name => %{kind, parent}}`."
  def for_agents(agents) do
    from(m in __MODULE__, where: m.agent in ^agents, select: {m.agent, m.kind, m.parent})
    |> Repo.all()
    |> Map.new(fn {a, k, p} -> {a, %{"kind" => k, "parent" => p}} end)
  end
end
