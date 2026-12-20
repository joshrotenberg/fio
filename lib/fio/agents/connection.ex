defmodule Fio.Agents.Connection do
  @moduledoc """
  Agent options that connect an agent session to this node's MCP endpoint,
  so an owner can call fio's tools with the scoped token and a task's worker
  can report with the runner token.

  How a backend is given an MCP server is backend configuration, not facility
  code: `config :fio, Fio.Agents, connect: %{backend => %{...}}`, where each
  entry has

    * `"options"` - agent options to set. In strings, `{url}`, `{data_dir}`, `{token}` and
      `{mcp_config}` (the path of a file holding the server entry and its
      token, mode 0600) are filled in. A token is never written into an
      option value directly by the shipped configuration, since admins can
      read options back; it goes into a file or into `env`, which no reader
      sees.
    * `"append"` - list options whose values are added to the persona's own,
      such as tool permissions.
    * `"scoped"` and `"runner"` - optional maps with their own `"append"`,
      applied only at that access level, such as the worker's tool limits.
    * `"context"` - optional `"options"` and `"append"` applied only when
      the session has a context key (`Fio.Context.Keys`). The key itself is
      never written into an option, since gen_agent_server saves options:
      `{mcp_config}` becomes a file of the session's own that also sends the
      key as the `x-fio-context-key` header, `{context_key_file}` is a 0600
      file holding only the key, and `{with_context_key}` is a launcher that
      reads that file into `FIO_CONTEXT_KEY` and runs `FIO_CONTEXT_EXEC`, so
      the key is in the CLI's environment at spawn and nowhere saved.
      A key's files are deleted when it is revoked.

  A backend without an entry gets no connection; `options/3` says so with
  `:not_configured`, and the caller decides whether that is an error.
  """

  alias Fio.Context.Keys

  @server_name "fio"

  @doc """
  The options to merge into an agent's options for `backend`, given the
  persona's own options (for `append`) and the access `level` (`:scoped` or
  `:runner`).
  """
  @spec options(String.t() | nil, map(), :scoped | :runner, String.t() | nil) ::
          {:ok, map()} | {:error, :not_configured}
  def options(backend, persona_options, level, context_key \\ nil)
      when level in [:scoped, :runner] do
    case connect()[backend] do
      nil ->
        {:error, :not_configured}

      entry ->
        values = %{
          "{url}" => url(),
          "{data_dir}" => Fio.Node.data_dir(),
          "{token}" => token(level),
          "{mcp_config}" => mcp_config!(level, context_key),
          "{context_key_file}" => nil,
          "{with_context_key}" => nil
        }

        context = if context_key, do: entry["context"] || %{}, else: %{}

        # The key file and launcher exist only for an entry that uses them.
        values =
          if context["options"],
            do: %{
              values
              | "{context_key_file}" => key_file!(level, context_key),
                "{with_context_key}" => launcher!()
            },
            else: values

        set =
          deep_merge(
            fill(entry["options"] || %{}, values),
            fill(context["options"] || %{}, values)
          )

        extras =
          concat_lists([
            entry["append"],
            get_in(entry, [Atom.to_string(level), "append"]),
            context["append"]
          ])

        appended =
          Map.new(extras, fn {key, extra} ->
            {key, Enum.uniq(List.wrap(persona_options[key]) ++ fill(extra, values))}
          end)

        {:ok, Map.merge(set, appended)}
    end
  end

  @doc "The MCP server name agents see fio's tools under."
  @spec server_name() :: String.t()
  def server_name, do: @server_name

  @doc "This node's MCP endpoint as agents on this machine reach it."
  @spec url() :: String.t()
  def url do
    Application.get_env(:fio, Fio.Agents, [])[:mcp_url] ||
      "http://localhost:#{port()}" <> Fio.MCP.path()
  end

  defp port do
    Application.get_env(:fio, FioWeb.Endpoint, [])
    |> Keyword.get(:http, [])
    |> Keyword.get(:port, 4747)
  end

  defp connect, do: Application.get_env(:fio, Fio.Agents, [])[:connect] || %{}

  defp token(level), do: Map.fetch!(Fio.MCP.state().tokens, level)

  # One file per access level, or per context key, rewritten when its
  # content would change.
  defp mcp_config!(level, context_key) do
    dir = Path.join(Fio.Node.data_dir(), "mcp")
    File.mkdir_p!(dir)
    File.chmod!(dir, 0o700)

    {name, headers} =
      case context_key do
        nil ->
          {"#{level}.json", %{}}

        key ->
          {"#{level}-#{Keys.file_id(key)}.json", %{"x-fio-context-key" => key}}
      end

    path = Path.join(dir, name)

    content =
      JSON.encode!(%{
        "mcpServers" => %{
          @server_name => %{
            "type" => "http",
            "url" => url(),
            "headers" => Map.put(headers, "Authorization", "Bearer " <> token(level))
          }
        }
      })

    if File.read(path) == {:ok, content},
      do: File.chmod!(path, 0o600),
      else: write_private!(path, content)

    path
  end

  defp mcp_dir! do
    dir = Path.join(Fio.Node.data_dir(), "mcp")
    File.mkdir_p!(dir)
    File.chmod!(dir, 0o700)
    dir
  end

  # The key alone, for the launcher to read at spawn.
  defp key_file!(level, key) do
    path = Path.join(mcp_dir!(), "#{level}-#{Keys.file_id(key)}.key")

    if File.read(path) == {:ok, key},
      do: File.chmod!(path, 0o600),
      else: write_private!(path, key)

    path
  end

  @launcher """
  #!/bin/sh
  # Written by fio (Fio.Agents.Connection): puts the session's context key
  # into the environment of the program it runs, so the key is never saved
  # in an agent's options.
  FIO_CONTEXT_KEY=$(cat "$FIO_CONTEXT_KEY_FILE") || exit 1
  export FIO_CONTEXT_KEY
  unset FIO_CONTEXT_KEY_FILE
  exec "$FIO_CONTEXT_EXEC" "$@"
  """

  defp launcher! do
    path = Path.join(mcp_dir!(), "with-context-key")
    unless File.read(path) == {:ok, @launcher}, do: write_private!(path, @launcher)
    File.chmod!(path, 0o700)
    path
  end

  # Created empty with mode 0600 under a name no other writer uses, filled,
  # then moved into place, so the token is never readable by others.
  defp write_private!(path, content) do
    tmp = "#{path}.#{Base.url_encode64(:crypto.strong_rand_bytes(9), padding: false)}.tmp"
    File.write!(tmp, "", [:exclusive])
    File.chmod!(tmp, 0o600)
    File.write!(tmp, content)
    File.rename!(tmp, path)
  end

  # List options merged by key, values concatenated in order.
  defp concat_lists(maps) do
    Enum.reduce(maps, %{}, fn more, acc ->
      Map.merge(acc, more || %{}, fn _key, a, b -> List.wrap(a) ++ List.wrap(b) end)
    end)
  end

  defp deep_merge(a, b),
    do:
      Map.merge(a, b, fn _k, x, y -> if is_map(x) and is_map(y), do: deep_merge(x, y), else: y end)

  defp fill(value, values) when is_binary(value),
    do:
      Enum.reduce(values, value, fn
        {_k, nil}, acc -> acc
        {k, v}, acc -> String.replace(acc, k, v)
      end)

  defp fill(value, values) when is_list(value), do: Enum.map(value, &fill(&1, values))

  defp fill(value, values) when is_map(value),
    do: Map.new(value, fn {k, v} -> {k, fill(v, values)} end)

  defp fill(value, _values), do: value
end
