defmodule Mix.Tasks.Fio.Init do
  @shortdoc "Installs the fio plugin for Claude Code and Codex, pointed at a node"
  @moduledoc """
  Makes an ordinary Claude Code or Codex session fio's leader. Writes a local
  marketplace for each client and registers the `fio` plugin through the
  client's own CLI, at user scope. The plugin connects to the node's MCP
  endpoint and carries the leader skills.

      mix fio.init --dry-run
      mix fio.init [--host claude|codex|both]
      mix fio.init --url https://fio.example.net/mcp --token-file ~/.config/fio/remote-token

  Options:

    * `--url URL` - the node's MCP endpoint. Default `#{Fio.Plugin.default_url()}`.
      Plain http only to localhost, 127.0.0.1 or [::1]; a remote node needs https.
    * `--token-file PATH` - where the plugin reads the token on every connect.
      A node's `tokens.json` (its admin entry) or a file holding only the
      token, readable only by you. Default `tokens.json` in `FIO_DATA_DIR`,
      else `~/.fio`. Only the path goes into the plugin, never the token.
    * `--host claude|codex|both` - which clients. Default both, skipping any
      not on PATH.
    * `--dry-run` - print what would be written and run, change nothing.
      It reads the token file but does not call the node.
    * `--no-check` - skip the call to the node before installing. By default
      init calls `nodes_self` with the token and refuses a token that is not
      the node's admin token.

  Rerun after moving the checkout, changing the URL or token file, or
  updating the skills. Restart the clients afterwards. The README lists the
  commands that remove the plugin.
  """

  use Mix.Task

  alias Fio.Plugin

  @marker ".fio-init"
  @switches [host: :string, url: :string, token_file: :string, dry_run: :boolean, check: :boolean]

  @impl true
  def run(argv) do
    Mix.Task.run("compile")

    install(argv,
      find: &System.find_executable/1,
      cmd: &System.cmd/2,
      data_home: data_home(),
      check: &Plugin.Check.run/2
    )
  end

  defp data_home do
    xdg = System.get_env("XDG_DATA_HOME", "")
    if Path.type(xdg) == :absolute, do: xdg, else: Path.expand("~/.local/share")
  end

  @doc false
  def install(argv, deps) do
    {opts, rest} = OptionParser.parse!(argv, strict: @switches)
    if rest != [], do: Mix.raise("unexpected arguments, see mix help fio.init")

    url = Mix.Tasks.Fio.Check.valid_url!(opts[:url] || Plugin.default_url())
    token_file = token_file!(opts[:token_file])
    token = Mix.Tasks.Fio.Check.token!(token_file)

    if Keyword.get(opts, :check, true) and !opts[:dry_run],
      do: check!(deps[:check], url, token)

    root = root!(Keyword.get(deps, :root, File.cwd!()))
    node = [url: url, token_file: token_file]

    for {host, exe} <- hosts(opts[:host] || "both", deps[:find]) do
      install_host(host, exe, root, node, deps, opts[:dry_run])
    end

    :ok
  end

  defp token_file!(given) do
    path = Path.expand(given || Plugin.default_token_file())

    if String.contains?(path, ["'", "\n"]),
      do: Mix.raise("the token file path must not contain a quote or newline")

    path
  end

  defp root!(root) do
    unless File.regular?(Path.join(root, "plugin/.claude-plugin/plugin.json")),
      do: Mix.raise("run mix fio.init from a fio checkout (no plugin/ folder in #{root})")

    root
  end

  defp install_host(host, exe, root, node, deps, dry_run) do
    dir = Path.join([deps[:data_home], "fio", "marketplace", host])
    helper = Path.join([dir, "plugin", Plugin.helper()])

    # The clients may run the helper through a shell: keep its path plain.
    unless String.match?(helper, ~r{\A[A-Za-z0-9._/-]+\z}),
      do: Mix.raise("the marketplace path #{dir} may use only letters, digits, . _ / and -")

    files = Plugin.files(host, root, [helper_path: helper] ++ node)
    check_directory!(dir)

    Mix.shell().info(
      "#{host}: plugin #{Plugin.id()} in #{dir}, node #{node[:url]}, token file #{node[:token_file]}"
    )

    if dry_run do
      for {path, _, _} <- files, do: Mix.shell().info("  write #{path}")

      Mix.shell().info(
        "  #{host} plugin marketplace add or update, then install or update #{Plugin.id()}"
      )
    else
      invoke = fn args -> invoke!(deps[:cmd], exe, args) end
      commands = registration(host, dir, invoke)
      write_files(dir, files)
      Enum.each(commands, invoke)
      Mix.shell().info("Installed #{Plugin.id()} for #{host}. Restart the client to load it.")
    end
  end

  defp check!(check, url, token) do
    case check.(url, token) do
      {:ok, %{"node" => %{"access" => "admin"} = node, "tools" => tools}} ->
        Mix.shell().info("Node #{node["name"]} answers at #{url} with #{length(tools)} tools.")

      {:ok, %{"node" => node}} ->
        Mix.raise(
          "the token file holds a #{node["access"]} token. The leader seat needs the node's admin token"
        )

      {:error, message} ->
        Mix.raise("#{url}: #{message}. Pass --no-check to install without a running node")
    end
  end

  defp hosts(requested, find) do
    names =
      case requested do
        "both" -> ["claude", "codex"]
        host when host in ["claude", "codex"] -> [host]
        _ -> Mix.raise("--host must be claude, codex or both")
      end

    found = for name <- names, exe = find.(name), do: {name, exe}

    if found == [],
      do: Mix.raise("no requested client found on PATH (#{Enum.join(names, ", ")})")

    found
  end

  defp check_directory!(dir) do
    case File.ls(dir) do
      {:error, :enoent} ->
        :ok

      {:ok, []} ->
        :ok

      {:ok, _} ->
        unless File.read(Path.join(dir, @marker)) == {:ok, Plugin.market()},
          do: Mix.raise("refusing to overwrite an unmanaged marketplace at #{dir}")

      {:error, reason} ->
        Mix.raise("cannot inspect #{dir} (#{reason})")
    end
  end

  defp write_files(dir, files) do
    for {relative, contents, mode} <- [{@marker, Plugin.market(), 0o644} | files] do
      path = Path.join(dir, relative)
      File.mkdir_p!(Path.dirname(path))
      tmp = path <> ".tmp-" <> Base.url_encode64(:crypto.strong_rand_bytes(8))
      File.write!(tmp, contents, [:exclusive])
      File.chmod!(tmp, mode)
      File.rename!(tmp, path)
    end
  end

  defp registration(host, dir, invoke) do
    market = Plugin.market()

    entries =
      case {host, listing(invoke, ~w(plugin marketplace list --json))} do
        {"claude", entries} when is_list(entries) -> entries
        {"codex", %{"marketplaces" => entries}} when is_list(entries) -> entries
        _ -> Mix.raise("unrecognized #{host} marketplace listing")
      end

    registered = registered?(host, dir, Enum.filter(entries, &(&1["name"] == market)))
    commands(host, dir, registered, invoke)
  end

  defp registered?(_host, _dir, []), do: false

  defp registered?(host, dir, [entry]) do
    path =
      if host == "claude" and entry["source"] == "directory",
        do: entry["path"],
        else: entry["root"]

    unless is_binary(path) and same_file?(path, dir),
      do: Mix.raise("#{Plugin.market()} is already registered elsewhere in #{host}")

    true
  end

  defp registered?(host, _dir, _many),
    do: Mix.raise("multiple #{Plugin.market()} registrations in #{host}")

  # A client may canonicalize a path (for example /tmp on macOS).
  defp same_file?(path, other) do
    with {:ok, %{inode: inode, major_device: dev}} <- File.stat(path),
         {:ok, %{inode: ^inode, major_device: ^dev}} <- File.stat(other) do
      true
    else
      _ -> false
    end
  end

  defp commands("codex", dir, registered, _invoke) do
    add = if registered, do: [], else: [["plugin", "marketplace", "add", dir, "--json"]]
    add ++ [~w(plugin add #{Plugin.id()} --json)]
  end

  defp commands("claude", dir, registered, invoke) do
    id = Plugin.id()
    plugins = listing(invoke, ~w(plugin list --json))
    unless is_list(plugins), do: Mix.raise("unrecognized claude plugin listing")

    marketplace =
      if registered,
        do: ~w(plugin marketplace update #{Plugin.market()} --json),
        else: ["plugin", "marketplace", "add", dir, "--scope", "user", "--json"]

    installed = Enum.find(plugins, &(&1["id"] == id and &1["scope"] == "user"))

    if match?(%{"enabled" => false}, installed),
      do: Mix.raise("#{id} is disabled. Run claude plugin enable #{id} --scope user and retry")

    action = if installed, do: "update", else: "install"
    [marketplace, ~w(plugin #{action} #{id} --scope user --json)]
  end

  defp listing(invoke, args) do
    case JSON.decode(invoke.(args)) do
      {:ok, listing} -> listing
      _ -> Mix.raise("invalid JSON from #{Enum.join(args, " ")}")
    end
  end

  defp invoke!(cmd, exe, args) do
    case cmd.(exe, args) do
      {output, 0} ->
        output

      {_, code} ->
        Mix.raise(
          "#{Path.basename(exe)} #{Enum.join(args, " ")} exited #{code}. Fix the client error and rerun init."
        )
    end
  end
end
