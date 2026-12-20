defmodule Fio.Context.Keys do
  @moduledoc """
  Context keys: who a scoped or runner caller is, for Context.

  Owners share one scoped token and workers one runner token, so the token
  cannot say which owner or task is calling. Each owner session and each
  task gets a key; the session's MCP connection sends it as the header
  `x-fio-context-key` (see `Fio.Agents.Connection`), and the key fixes the
  caller's scope and id. Only its hash is stored. Issuing a key for a scope
  and id revokes the one before, so a rotated owner's old session loses it.
  """

  import Ecto.Query, only: [from: 2]

  alias Fio.Context.Key
  alias Fio.Repo

  @type scope :: {String.t(), String.t()}

  @doc "A new key for `scope` (`owner` or `task`) and `id`; earlier ones are revoked."
  @spec issue(String.t(), String.t()) :: String.t()
  def issue(scope, id) when scope in ["owner", "task"] and is_binary(id) do
    key = "fck_" <> Base.url_encode64(:crypto.strong_rand_bytes(24), padding: false)
    now = DateTime.utc_now()

    {:ok, _} =
      Repo.transaction(fn ->
        revoke(scope, id, now)

        Repo.insert!(%Key{key_hash: hash(key), scope: scope, scope_id: id, inserted_at: now})
      end)

    key
  end

  @doc "Revokes every key of `scope` and `id`."
  @spec revoke(String.t(), String.t()) :: :ok
  def revoke(scope, id), do: revoke(scope, id, DateTime.utc_now())

  defp revoke(scope, id, now) do
    from(k in Key, where: k.scope == ^scope and k.scope_id == ^id and is_nil(k.revoked_at))
    |> Repo.update_all(set: [revoked_at: now])

    :ok
  end

  @doc "The scope and id a key's hash stands for, or nil if unknown or revoked."
  @spec resolve(String.t() | nil) :: scope() | nil
  def resolve(hash) when is_binary(hash) do
    case Repo.get(Key, hash) do
      %Key{revoked_at: nil, scope: "task", scope_id: "start:" <> start} -> started(start)
      %Key{revoked_at: nil, scope: scope, scope_id: id} -> {scope, id}
      _ -> nil
    end
  end

  def resolve(_), do: nil

  # A task key is issued before gen_agent_server names the task; its start
  # row says which task it became.
  defp started(start) do
    case Repo.get(Fio.Tasks.Meta, start) do
      %{task_id: id} when is_binary(id) -> {"task", id}
      _ -> nil
    end
  end

  @doc "True when `text` contains a live owner key."
  @spec owner_key_in?(String.t()) :: boolean()
  def owner_key_in?(text) when is_binary(text) do
    ~r/fck_[A-Za-z0-9_-]{32}/
    |> Regex.scan(text)
    |> Enum.any?(fn [key] -> match?({"owner", _}, resolve(hash(key))) end)
  end

  @doc false
  def hash(key), do: :crypto.hash(:sha256, key) |> Base.encode16(case: :lower)
end
