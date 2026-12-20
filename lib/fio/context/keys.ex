defmodule Fio.Context.Keys do
  @moduledoc """
  Context keys: who a scoped or runner caller is, for Context.

  Owners share one scoped token and workers one runner token, so the token
  cannot say which owner or task is calling. Each owner session and each
  task gets a key; the session's MCP connection sends it as the header
  `x-fio-context-key` (see `Fio.Agents.Connection`), and the key fixes the
  caller's scope and id. Only its hash is stored.

  A new key does not revoke the old one by itself: the caller installs the
  new key in the session, then calls `revoke_others/3`, so a session is
  never left without a working key. Revoking a key also deletes its files
  under `<data_dir>/mcp` (`Fio.Agents.Connection` names them by the key's
  hash).
  """

  import Ecto.Query, only: [from: 2]

  alias Fio.Context.Key
  alias Fio.Repo

  @type scope :: {String.t(), String.t()}

  @doc "A new key for `scope` (`owner` or `task`) and `id`. Earlier keys stay live."
  @spec issue(String.t(), String.t()) :: String.t()
  def issue(scope, id) when scope in ["owner", "task"] and is_binary(id) do
    key = "fck_" <> Base.url_encode64(:crypto.strong_rand_bytes(24), padding: false)

    Repo.insert!(%Key{
      key_hash: hash(key),
      scope: scope,
      scope_id: id,
      inserted_at: DateTime.utc_now()
    })

    key
  end

  @doc "Revokes every key of `scope` and `id`, and deletes their files."
  @spec revoke(String.t(), String.t()) :: :ok
  def revoke(scope, id), do: revoke_where(scope, id, nil)

  @doc "Revokes every key of `scope` and `id` except `key`, and deletes their files."
  @spec revoke_others(String.t(), String.t(), String.t()) :: :ok
  def revoke_others(scope, id, key), do: revoke_where(scope, id, hash(key))

  @doc "Revokes one key, and deletes its files."
  @spec revoke_key(String.t()) :: :ok
  def revoke_key(key) do
    h = hash(key)

    Repo.update_all(from(k in Key, where: k.key_hash == ^h),
      set: [revoked_at: DateTime.utc_now()]
    )

    delete_files(h)
    :ok
  end

  @doc "True when `scope` and `id` have a live key."
  @spec live?(String.t(), String.t()) :: boolean()
  def live?(scope, id) do
    Repo.exists?(
      from(k in Key, where: k.scope == ^scope and k.scope_id == ^id and is_nil(k.revoked_at))
    )
  end

  defp revoke_where(scope, id, keep) do
    q = from(k in Key, where: k.scope == ^scope and k.scope_id == ^id and is_nil(k.revoked_at))
    q = if keep, do: from(k in q, where: k.key_hash != ^keep), else: q
    hashes = Repo.all(from(k in q, select: k.key_hash))
    Repo.update_all(q, set: [revoked_at: DateTime.utc_now()])
    Enum.each(hashes, &delete_files/1)
    :ok
  end

  @doc "The prefix of a key's hash its files are named by."
  @spec file_id(String.t()) :: String.t()
  def file_id(key), do: key |> hash() |> binary_part(0, 16)

  defp delete_files(key_hash) do
    prefix = binary_part(key_hash, 0, 16)

    Path.join([Fio.Node.data_dir(), "mcp", "*-#{prefix}*"])
    |> Path.wildcard()
    |> Enum.each(&File.rm/1)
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
    case Fio.Tasks.task_for_start(start) do
      id when is_binary(id) -> {"task", id}
      nil -> nil
    end
  end

  @doc "The pattern of a context key, unanchored: it matches inside other text."
  @spec pattern() :: Regex.t()
  def pattern, do: ~r/fck_[A-Za-z0-9_-]{32}/

  @doc "True when `text` contains a live owner key."
  @spec owner_key_in?(String.t()) :: boolean()
  def owner_key_in?(text) when is_binary(text) do
    pattern()
    |> Regex.scan(text)
    |> Enum.any?(fn [key] -> match?({"owner", _}, resolve(hash(key))) end)
  end

  @doc "True when `text` contains any live context key."
  @spec key_in?(String.t()) :: boolean()
  def key_in?(text) when is_binary(text) do
    pattern()
    |> Regex.scan(text)
    |> Enum.any?(fn [key] -> resolve(hash(key)) != nil end)
  end

  @doc false
  def hash(key), do: :crypto.hash(:sha256, key) |> Base.encode16(case: :lower)
end
