defmodule Fio.MCP.Tokens do
  @moduledoc """
  One bearer token per access level: admin, scoped and runner.

  Tokens come from `config :fio, Fio.MCP, tokens: %{admin: ..., ...}`, then
  from `FIO_ADMIN_TOKEN`, `FIO_SCOPED_TOKEN` and `FIO_RUNNER_TOKEN`, and
  otherwise from `<data_dir>/tokens.json`, which is created with random tokens
  (mode 0600) on first start so they survive restarts.
  """

  @levels [:admin, :scoped, :runner]

  @type t :: %{admin: String.t(), scoped: String.t(), runner: String.t()}

  @doc "Loads the tokens, creating the token file if needed."
  @spec load!(String.t()) :: t()
  def load!(data_dir) do
    tokens = configured() || from_env() || load_file!(path(data_dir))
    validate!(tokens)
  end

  @doc "Reads the token file at `path`, creating it with random tokens if missing."
  @spec load_file!(String.t()) :: t()
  def load_file!(path) do
    if File.exists?(path) do
      path |> File.read!() |> Jason.decode!() |> Map.new(fn {k, v} -> {to_level(k), v} end)
    else
      tokens = Map.new(@levels, &{&1, generate()})
      File.mkdir_p!(Path.dirname(path))
      tmp = path <> ".tmp"
      File.write!(tmp, Jason.encode_to_iodata!(tokens, pretty: true))
      File.chmod!(tmp, 0o600)
      File.rename!(tmp, path)
      tokens
    end
    |> validate!()
  end

  @doc "The path of the token file for a data directory."
  @spec path(String.t()) :: String.t()
  def path(data_dir), do: Path.join(data_dir, "tokens.json")

  @doc "The access level a presented token grants, compared in constant time."
  @spec access_for(t(), String.t()) :: {:ok, atom()} | :error
  def access_for(tokens, given) when is_binary(given) do
    case Enum.find(@levels, &same?(given, Map.fetch!(tokens, &1))) do
      nil -> :error
      level -> {:ok, level}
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
