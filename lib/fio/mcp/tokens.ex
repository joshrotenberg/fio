defmodule Fio.MCP.Tokens do
  @moduledoc """
  One bearer token per access level: admin, scoped and runner.

  Tokens come from `config :fio, Fio.MCP, tokens: %{admin: ..., ...}`, then
  from `FIO_ADMIN_TOKEN`, `FIO_SCOPED_TOKEN` and `FIO_RUNNER_TOKEN`, and
  otherwise from `<data_dir>/tokens.json`, which is created with random tokens
  (mode 0600) on first start so they survive restarts.

  Scoped principals add more scoped tokens, each with a name, from
  `config :fio, Fio.MCP, principals: %{"cars" => %{"token" => ..., "scope" => %{...}}}`.
  A principal's token grants scoped access as that principal; what it reaches
  is its `scope`, which the agents facility reads with `scope/1`.
  """

  @levels [:admin, :scoped, :runner]

  @type t :: %{
          required(:admin) => String.t(),
          required(:scoped) => String.t(),
          required(:runner) => String.t(),
          optional(:principals) => %{String.t() => String.t()}
        }

  @principal_re ~r/\A[a-z][a-z0-9_-]{0,47}\z/
  @reserved ~w(admin scoped runner none)

  @doc "Loads the tokens, creating the token file if needed."
  @spec load!(String.t()) :: t()
  def load!(data_dir) do
    tokens = configured() || from_env() || load_file!(path(data_dir))
    tokens |> validate!() |> Map.put(:principals, principal_tokens!(tokens))
  end

  @doc """
  The configured scoped principals as `%{name => scope_config}`, checked:
  names are lower case (`a-z0-9_-`, at most 48), not a level name, and each
  has a token of at least 16 bytes that no other token uses.
  """
  @spec principals() :: %{String.t() => map()}
  def principals do
    configured = Application.get_env(:fio, Fio.MCP, [])[:principals] || %{}
    names = Enum.map(configured, fn {name, _} -> to_string(name) end)

    if length(Enum.uniq(names)) != length(names),
      do: raise(ArgumentError, "a principal name is given twice")

    Map.new(configured, fn {name, config} -> principal!(to_string(name), config) end)
  end

  defp principal!(name, config) do
    config = Map.new(config, fn {k, v} -> {to_string(k), v} end)

    unless Regex.match?(@principal_re, name) and name not in @reserved do
      raise ArgumentError, "invalid principal name #{inspect(name)}"
    end

    unless is_binary(config["token"]) and byte_size(config["token"]) >= 16 do
      raise ArgumentError, "principal #{name}: token must be a string of at least 16 bytes"
    end

    unless is_map(config["scope"] || %{}) do
      raise ArgumentError, "principal #{name}: scope must be a map"
    end

    {name, config}
  end

  @doc "A principal's scope config (string keys), or nil for an unknown name."
  @spec scope(String.t()) :: map() | nil
  def scope(name) do
    case principals()[name] do
      nil -> nil
      config -> Map.new(config["scope"] || %{}, fn {k, v} -> {to_string(k), v} end)
    end
  end

  defp principal_tokens!(levels) do
    tokens = Map.new(principals(), fn {name, config} -> {name, config["token"]} end)
    all = Map.values(tokens) ++ Enum.map(@levels, &Map.fetch!(levels, &1))

    if length(Enum.uniq(all)) != length(all),
      do: raise(ArgumentError, "every MCP token, principals' included, must differ")

    tokens
  end

  @doc """
  Reads the token file at `path`, creating it with random tokens if missing.

  The file must be readable by its owner only (mode 0600); anything wider
  refuses to start. A new file is written inside a directory made private
  (0700) first, under a unique temporary name, and published with a hard
  link so two nodes starting at once never overwrite each other: the second
  reads the first one's file.
  """
  @spec load_file!(String.t()) :: t()
  def load_file!(path) do
    if File.exists?(path), do: read_private!(path), else: create!(path)
  end

  defp read_private!(path) do
    %File.Stat{mode: mode} = File.stat!(path)

    if Bitwise.band(mode, 0o077) != 0 do
      raise ArgumentError,
            "#{path} is readable by other users (mode #{Integer.to_string(Bitwise.band(mode, 0o777), 8)}); " <>
              "run chmod 600 on it, or delete it to get new tokens"
    end

    path
    |> File.read!()
    |> Jason.decode!()
    |> Map.new(fn {k, v} -> {to_level(k), v} end)
    |> validate!()
  end

  defp create!(path) do
    dir = Path.dirname(path)

    unless File.dir?(dir) do
      File.mkdir_p!(dir)
      File.chmod!(dir, 0o700)
    end

    tokens = Map.new(@levels, &{&1, generate()})
    tmp = Path.join(dir, ".tokens-#{System.unique_integer([:positive])}-#{generate()}.tmp")

    try do
      # Created empty, made private, then filled: the tokens are never in a
      # file anyone else can read.
      File.write!(tmp, "", [:exclusive])
      File.chmod!(tmp, 0o600)
      File.write!(tmp, Jason.encode_to_iodata!(tokens, pretty: true))

      case :file.make_link(tmp, path) do
        :ok -> tokens
        {:error, :eexist} -> read_private!(path)
        {:error, reason} -> raise File.Error, reason: reason, action: "link", path: path
      end
    after
      File.rm(tmp)
    end
  end

  @doc "The path of the token file for a data directory."
  @spec path(String.t()) :: String.t()
  def path(data_dir), do: Path.join(data_dir, "tokens.json")

  @doc "The access level a presented token grants, compared in constant time."
  @spec access_for(t(), String.t()) :: {:ok, atom(), String.t()} | :error
  def access_for(tokens, given) when is_binary(given) do
    level = Enum.find(@levels, &same?(given, Map.fetch!(tokens, &1)))
    principal = Enum.find(Map.get(tokens, :principals, %{}), fn {_, t} -> same?(given, t) end)

    case {level, principal} do
      {nil, nil} -> :error
      {nil, {name, _}} -> {:ok, :scoped, name}
      {level, _} -> {:ok, level, Atom.to_string(level)}
    end
  end

  defp configured do
    case Application.get_env(:fio, Fio.MCP, [])[:tokens] do
      %{} = t -> Map.new(t, fn {k, v} -> {to_level(k), v} end)
      nil -> nil
    end
  end

  defp from_env do
    env =
      for l <- @levels, v = System.get_env("FIO_#{String.upcase(to_string(l))}_TOKEN"), do: {l, v}

    case env do
      [] ->
        nil

      pairs when length(pairs) == 3 ->
        Map.new(pairs)

      _ ->
        raise ArgumentError,
              "set all of FIO_ADMIN_TOKEN, FIO_SCOPED_TOKEN, FIO_RUNNER_TOKEN, or none"
    end
  end

  defp validate!(tokens) do
    values = Enum.map(@levels, &Map.get(tokens, &1))

    cond do
      Enum.any?(values, &(not is_binary(&1) or byte_size(&1) < 16)) ->
        raise ArgumentError, "each MCP token must be a string of at least 16 bytes"

      length(Enum.uniq(values)) != 3 ->
        raise ArgumentError, "the admin, scoped and runner tokens must differ"

      true ->
        Map.take(tokens, @levels)
    end
  end

  defp to_level(k) when k in @levels, do: k
  defp to_level(k) when is_binary(k), do: Enum.find(@levels, &(Atom.to_string(&1) == k)) || k
  defp to_level(k), do: k

  defp generate, do: 32 |> :crypto.strong_rand_bytes() |> Base.url_encode64(padding: false)

  defp same?(given, token),
    do: byte_size(given) == byte_size(token) and :crypto.hash_equals(given, token)
end
