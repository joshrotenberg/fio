defmodule Fio.Plugin do
  @moduledoc """
  The fio plugin for Claude Code and Codex: what `mix fio.init` writes into a
  local marketplace for each client.

  The plugin connects a session to a node's MCP endpoint over Streamable HTTP
  and carries the leader skills from `plugin/skills`. The token never goes
  into a plugin file: the plugin runs a small header helper on every connect,
  and the helper reads the token from the token file named at install time.
  Claude Code calls it through `headersHelper`, Codex through
  `http_headers_helper`.

  Everything here is plain data and file contents. `Mix.Tasks.Fio.Init` does
  the writing and the client commands.
  """

  @name "fio"
  @market "fio-local"
  @server "fio"
  @helper "bin/fio-auth-header"
  @token_format ~r/\A[A-Za-z0-9._~+\/=-]+\z/
  @loopback ~w(localhost 127.0.0.1 ::1)

  @type host :: String.t()
  @type file :: {relative_path :: String.t(), contents :: iodata(), mode :: non_neg_integer()}

  @doc "The plugin's name."
  @spec name() :: String.t()
  def name, do: @name

  @doc "The local marketplace's name."
  @spec market() :: String.t()
  def market, do: @market

  @doc "The plugin id the clients use: `fio@fio-local`."
  @spec id() :: String.t()
  def id, do: "#{@name}@#{@market}"

  @doc "The MCP server name inside the plugin."
  @spec server() :: String.t()
  def server, do: @server

  @doc "Where the header helper sits inside the plugin folder."
  @spec helper() :: String.t()
  def helper, do: @helper

  @doc "The release's default MCP URL."
  @spec default_url() :: String.t()
  def default_url, do: "http://localhost:4747/mcp"

  @doc """
  The default token file: `tokens.json` in `FIO_DATA_DIR`, else in `~/.fio`,
  where a release keeps it.
  """
  @spec default_token_file(%{optional(String.t()) => String.t()}) :: String.t()
  def default_token_file(env \\ System.get_env()) do
    case env["FIO_DATA_DIR"] do
      dir when is_binary(dir) and dir != "" -> Path.join(Path.expand(dir), "tokens.json")
      _ -> Path.expand("~/.fio/tokens.json")
    end
  end

  @doc """
  Checks a node URL. Plain HTTP is allowed only to a loopback host, since the
  token would otherwise cross the network in the clear. A remote node needs
  HTTPS. No user info, query or fragment, so no credential ends up in a
  plugin file.
  """
  @spec validate_url(String.t()) :: {:ok, String.t()} | {:error, String.t()}
  def validate_url(url) when is_binary(url) do
    case URI.new(url) do
      {:ok, %URI{scheme: scheme, host: host, userinfo: nil, query: nil, fragment: nil} = uri}
      when scheme in ["http", "https"] and is_binary(host) and host != "" ->
        url_problem(url, uri)

      _ ->
        {:error, "expected an http or https URL without user info, query or fragment"}
    end
  end

  defp url_problem(url, %URI{scheme: scheme, host: host, path: path}) do
    cond do
      path in [nil, "", "/"] ->
        {:error, "#{url} has no path. The node serves MCP at /mcp"}

      scheme == "http" and host not in @loopback ->
        {:error, "plain http is for a node on this machine. Use https for #{host}"}

      String.contains?(url, ["'", "\"", " ", "\\"]) ->
        {:error, "#{url} contains a quote, space or backslash"}

      true ->
        {:ok, url}
    end
  end

  @doc """
  Reads the bearer token from a token file: a node's `tokens.json` (its
  `admin` entry) or a file that holds only the token. The file must be
  readable only by its owner.
  """
  @spec read_token(String.t()) :: {:ok, String.t()} | {:error, String.t()}
  def read_token(path) when is_binary(path) do
    with {:ok, %File.Stat{type: :regular, mode: mode}} <- File.stat(path),
         :ok <- private(path, mode),
         {:ok, contents} <- File.read(path) do
      token = extract(contents)

      if is_binary(token) and Regex.match?(@token_format, token),
        do: {:ok, token},
        else:
          {:error,
           "no usable token in #{path}. Use a tokens.json with the admin token on one line, or a file holding only the token"}
    else
      {:ok, %File.Stat{}} -> {:error, "#{path} is not a regular file"}
      {:error, reason} when is_atom(reason) -> {:error, "cannot read #{path} (#{reason})"}
      {:error, message} -> {:error, message}
    end
  end

  defp private(path, mode) do
    if Bitwise.band(mode, 0o077) == 0,
      do: :ok,
      else: {:error, "#{path} is readable by other users. Run chmod 600 on it"}
  end

  # The same rules as the header helper's shell code, so init accepts exactly
  # the files the helper can read: an `"admin": "<token>"` pair on one line,
  # else the whole file, trimmed.
  defp extract(contents) do
    case Regex.run(~r/"admin"[[:blank:]]*:[[:blank:]]*"([A-Za-z0-9._~+\/=-]*)"/, contents) do
      [_, token] -> token
      nil -> contents |> String.trim()
    end
  end

  @doc """
  The files of one client's marketplace, relative to its directory.

  `root` is the fio checkout (its `plugin/` folder is the source),
  `helper_path` the absolute path the header helper will have once written,
  and `url` and `token_file` the node to connect to.
  """
  @spec files(host(), String.t(), keyword()) :: [file()]
  def files(host, root, opts) when host in ["claude", "codex"] do
    url = Keyword.fetch!(opts, :url)
    token_file = Keyword.fetch!(opts, :token_file)
    helper_path = Keyword.fetch!(opts, :helper_path)

    source = Path.join(root, "plugin")
    manifest = ".#{host}-plugin/plugin.json"
    manifest_source = File.read!(Path.join(source, manifest))
    info = JSON.decode!(manifest_source)
    skills = skills(source)
    helper = helper_script(token_file)
    mcp = JSON.encode!(%{mcpServers: %{@server => server(host, url, helper_path)}})

    # Both clients key their plugin caches on the full version string. A new
    # endpoint, token file or skill text gets a new version, so the client
    # takes the update.
    hash =
      :crypto.hash(:sha256, [manifest_source, helper, mcp | Enum.map(skills, &elem(&1, 1))])
      |> Base.encode16(case: :lower)
      |> binary_part(0, 12)

    version = info["version"] <> "+local." <> hash
    {catalog, entry} = marketplace(host, info, version)

    [
      {catalog, JSON.encode!(entry), 0o644},
      {"plugin/#{manifest}", JSON.encode!(Map.put(info, "version", version)), 0o644},
      {"plugin/.mcp.json", mcp, 0o644},
      {"plugin/#{@helper}", helper, 0o700}
      | Enum.map(skills, fn {path, body} -> {"plugin/#{path}", body, 0o644} end)
    ]
  end

  defp skills(source) do
    for path <- Path.wildcard(Path.join(source, "skills/*/SKILL.md")) |> Enum.sort(),
        do: {Path.relative_to(path, source), File.read!(path)}
  end

  defp server("claude", url, helper), do: %{type: "http", url: url, headersHelper: helper}
  defp server("codex", url, helper), do: %{url: url, http_headers_helper: helper}

  defp marketplace("claude", info, version) do
    entry = %{name: @name, source: "./plugin", version: version, description: info["description"]}
    {".claude-plugin/marketplace.json", %{name: @market, owner: info["author"], plugins: [entry]}}
  end

  defp marketplace("codex", _info, _version) do
    entry = %{
      name: @name,
      source: %{source: "local", path: "./plugin"},
      policy: %{installation: "AVAILABLE", authentication: "ON_INSTALL"},
      category: "Developer Tools"
    }

    {".agents/plugins/marketplace.json",
     %{name: @market, interface: %{displayName: "fio local"}, plugins: [entry]}}
  end

  @doc """
  The header helper: a POSIX shell script that prints
  `{"Authorization":"Bearer <token>"}` from `token_file`, read on every
  connect. Only the file's path is in the script.
  """
  @spec helper_script(String.t()) :: String.t()
  def helper_script(token_file) do
    if String.contains?(token_file, ["'", "\n"]),
      do: raise(ArgumentError, "token file path contains a quote or newline")

    """
    #!/bin/sh
    # Written by mix fio.init. Prints the Authorization header for the fio
    # node. The token is read from the file below on every connect and is
    # never stored in the plugin. Rerun mix fio.init to change it.
    set -eu
    file='#{token_file}'
    if [ ! -r "$file" ]; then
      echo "fio: cannot read the token file $file. Rerun mix fio.init." >&2
      exit 1
    fi
    case "$(ls -ln "$file" | cut -c5-10)" in
      ------) ;;
      *)
        echo "fio: $file is readable by other users. Run chmod 600 on it." >&2
        exit 1
        ;;
    esac
    token=$(sed -n 's|.*"admin"[[:blank:]]*:[[:blank:]]*"\\([A-Za-z0-9._~+/=-]*\\)".*|\\1|p' "$file" | head -n 1)
    if [ -z "$token" ]; then
      token=$(sed -e '/^[[:space:]]*$/d' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$file")
    fi
    case "$token" in
      '' | *[!A-Za-z0-9._~+/=-]*)
        echo "fio: no usable token in $file" >&2
        exit 1
        ;;
    esac
    printf '{"Authorization":"Bearer %s"}\\n' "$token"
    """
  end
end
