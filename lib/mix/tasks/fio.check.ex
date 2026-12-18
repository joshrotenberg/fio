defmodule Mix.Tasks.Fio.Check do
  @shortdoc "Checks that a fio node answers and lists what a token can call"
  @moduledoc """
  Connects to a node's MCP endpoint the way the fio plugin does, calls
  `nodes_self` and lists the tools the token can call, by facility.

      mix fio.check
      mix fio.check --url http://localhost:4747/mcp --token-file ~/.fio/tokens.json

  Defaults: `--url #{Fio.Plugin.default_url()}`, and `--token-file`
  `tokens.json` in `FIO_DATA_DIR`, else `~/.fio`. A `tokens.json` gives its
  admin token; any other file must hold only the token. Starts no agent and
  does not start the node.
  """

  use Mix.Task

  alias Fio.Plugin
  alias Fio.Plugin.Check

  @switches [url: :string, token_file: :string]

  @impl true
  def run(argv) do
    {opts, rest} = OptionParser.parse!(argv, strict: @switches)
    if rest != [], do: Mix.raise("unexpected arguments, see mix help fio.check")
    Mix.Task.run("compile")

    url = valid_url!(opts[:url] || Plugin.default_url())
    file = Path.expand(opts[:token_file] || Plugin.default_token_file())
    token = token!(file)

    case Check.run(url, token) do
      {:ok, report} -> print(url, report)
      {:error, message} -> Mix.raise("#{url}: #{message}")
    end
  end

  @doc false
  def valid_url!(url) do
    case Plugin.validate_url(url) do
      {:ok, url} -> url
      {:error, message} -> Mix.raise(message)
    end
  end

  @doc false
  def token!(file) do
    case Plugin.read_token(file) do
      {:ok, token} ->
        token

      {:error, message} ->
        Mix.raise(message <> ". Start the node once to create it, or pass --token-file")
    end
  end

  @doc false
  def print(url, %{"node" => node, "tools" => tools}) do
    shell = Mix.shell()
    shell.info("#{url}: node #{node["name"]}, fio #{node["version"]}, access #{node["access"]}")

    for {facility, names} <- Check.by_facility(tools),
        do: shell.info("  #{facility}: #{Enum.join(names, ", ")}")

    if node["access"] != "admin",
      do: shell.info("This token is not the admin token. The leader seat needs the admin token.")

    unless Enum.any?(tools, &String.starts_with?(&1, "agents_")),
      do: shell.info("No agents_* tools: this node cannot run agents yet.")

    :ok
  end
end
