defmodule Fio.Plugin.Check do
  @moduledoc """
  Confirms that a node answers at a URL with a token, and lists what that
  token can call. Used by `mix fio.check` and before `mix fio.init` installs
  the plugin. It is an ordinary MCP client of the node and runs no agent.
  """

  @type report :: %{
          required(String.t()) => term()
        }

  @doc """
  Connects to `url` with `token`, calls `nodes_self` and lists the tools.

  Returns `{:ok, report}` with `"node"` (the `nodes_self` payload) and
  `"tools"` (names, sorted), or `{:error, message}`.
  """
  @spec run(String.t(), String.t(), keyword()) :: {:ok, report()} | {:error, String.t()}
  def run(url, token, opts \\ []) do
    {:ok, _} = Application.ensure_all_started(:snodo)
    timeout = Keyword.get(opts, :timeout, 10_000)

    case Snodo.Client.connect({:http, url},
           headers: [{"authorization", "Bearer " <> token}],
           connect_timeout: timeout
         ) do
      {:ok, client} ->
        try do
          with {:ok, node} <- nodes_self(client, timeout),
               {:ok, tools} <- Snodo.Client.list_tools(client, timeout: timeout) do
            {:ok, %{"node" => node, "tools" => tools |> Enum.map(& &1["name"]) |> Enum.sort()}}
          else
            {:error, %Snodo.Error{} = error} -> {:error, describe(error)}
            {:error, message} when is_binary(message) -> {:error, message}
          end
        after
          Snodo.Client.close(client)
        end

      {:error, error} ->
        {:error, describe(error)}
    end
  end

  defp nodes_self(client, timeout) do
    case Snodo.Client.call_tool(client, "nodes_self", %{}, timeout: timeout) do
      {:ok, %{"isError" => true, "content" => [%{"text" => text} | _]}} ->
        {:error, "nodes_self failed: #{text}"}

      {:ok, %{"structuredContent" => %{"ok" => true} = node}} ->
        {:ok, Map.delete(node, "ok")}

      {:ok, _other} ->
        {:error, "nodes_self returned an unexpected result. Is this a fio node?"}

      {:error, _} = error ->
        error
    end
  end

  @doc "Groups tool names by facility, the part before the first underscore."
  @spec by_facility([String.t()]) :: [{String.t(), [String.t()]}]
  def by_facility(names) do
    names
    |> Enum.group_by(fn name -> name |> String.split("_", parts: 2) |> hd() end)
    |> Enum.sort()
  end

  defp describe(%Snodo.Error{cause: {:http_status, 401, _}}),
    do: "the node refused the token (HTTP 401). Check the token file"

  defp describe(%Snodo.Error{cause: {:http_status, 403, _}}),
    do: "the node refused the request (HTTP 403). Check FIO_ALLOWED_HOSTS on the node"

  defp describe(%Snodo.Error{cause: {:http_status, 404, _}}),
    do: "nothing at that URL (HTTP 404). The node serves MCP at /mcp"

  defp describe(%Snodo.Error{cause: {:http_status, status, _}}),
    do: "the node answered HTTP #{status}"

  defp describe(%Snodo.Error{cause: {:failed_connect, reason}}),
    do: "cannot connect (#{inspect(reason)}). Is the node running? Start it with scripts/fio"

  defp describe(%Snodo.Error{message: message}), do: message

  defp describe(other), do: inspect(other)
end
