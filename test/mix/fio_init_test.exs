defmodule Mix.Tasks.Fio.InitTest do
  use ExUnit.Case, async: true
  import ExUnit.CaptureIO

  alias Mix.Tasks.Fio.Init

  @moduletag :tmp_dir
  @id "fio@fio-local"
  @market "fio-local"
  @url "http://127.0.0.1:4747/mcp"
  @token "admin-secret-token-0000"

  defp dir(tmp, host), do: Path.join([tmp, "data", "fio", "marketplace", host])

  defp read(tmp, host, path),
    do: Path.join(dir(tmp, host), path) |> File.read!() |> JSON.decode!()

  defp flush do
    receive do
      _ -> flush()
    after
      0 -> :ok
    end
  end

  defp token_file(tmp) do
    path = Path.join(tmp, "tokens.json")

    File.write!(
      path,
      JSON.encode!(%{admin: @token, runner: "runner-token", scoped: "scoped-token"})
    )

    File.chmod!(path, 0o600)
    path
  end

  # What the stand-in client CLIs answer.
  defp client(host, ~w(plugin marketplace list --json), tmp, opts) do
    entries = if opts[:registered], do: [entry(host, tmp, opts)], else: []

    if host == "codex",
      do: {JSON.encode!(%{marketplaces: entries}), 0},
      else: {JSON.encode!(entries), 0}
  end

  defp client("claude", ~w(plugin list --json), _tmp, opts) do
    existing = if opts[:registered], do: [%{id: @id, scope: "user", enabled: true}], else: []
    {JSON.encode!(opts[:plugins] || existing), 0}
  end

  defp client(_host, _args, _tmp, opts), do: {"", opts[:status] || 0}

  defp entry(host, tmp, opts) do
    %{
      "name" => @market,
      "path" => dir(tmp, host),
      "source" => "directory",
      "root" => opts[:other_root] || dir(tmp, host)
    }
  end

  defp install(tmp, args, opts \\ []) do
    test = self()
    find = fn exe -> if exe in Keyword.get(opts, :hosts, ~w(claude codex)), do: exe end

    cmd = fn host, args ->
      send(test, {host, args})
      client(host, args, tmp, opts)
    end

    check = fn url, token ->
      send(test, {:check, url, token})

      opts[:check] ||
        {:ok, %{"node" => %{"name" => "laptop", "access" => "admin"}, "tools" => ["nodes_self"]}}
    end

    args = Keyword.get(opts, :token_args, ["--token-file", token_file(tmp)]) ++ args

    capture_io(fn ->
      assert :ok =
               Init.install(args,
                 find: find,
                 cmd: cmd,
                 data_home: Path.join(tmp, "data"),
                 check: check
               )
    end)
  end

  test "dry run checks the node and shows the plan without touching either client or disk", %{
    tmp_dir: tmp
  } do
    output = install(tmp, ["--dry-run"])
    assert output =~ @id
    assert output =~ ".agents/plugins/marketplace.json"
    assert output =~ ".claude-plugin/marketplace.json"
    assert output =~ "plugin/bin/fio-auth-header"
    assert output =~ "http://localhost:4747/mcp"
    refute File.exists?(Path.join(tmp, "data"))
    assert_received {:check, "http://localhost:4747/mcp", @token}
    refute_received {"claude", _}
    refute_received {"codex", _}
  end

  test "both clients get a plugin that reaches the node and keeps the token out", %{tmp_dir: tmp} do
    install(tmp, ["--url", @url])

    for host <- ~w(claude codex) do
      path = dir(tmp, host)
      assert_received {^host, ["plugin", "marketplace", "add", ^path | _]}

      server = read(tmp, host, "plugin/.mcp.json")["mcpServers"]["fio"]
      assert server["url"] == @url
      helper = server["headersHelper"] || server["http_headers_helper"]
      assert helper == Path.join(path, "plugin/bin/fio-auth-header")

      assert {out, 0} = System.cmd(helper, [])
      assert JSON.decode!(out) == %{"Authorization" => "Bearer #{@token}"}

      for skill <- ~w(fio-leader fio-check) do
        assert File.read!(Path.join(path, "plugin/skills/#{skill}/SKILL.md")) ==
                 File.read!("plugin/skills/#{skill}/SKILL.md")
      end

      for file <- Path.wildcard(path <> "/**", match_dot: true), File.regular?(file) do
        refute File.read!(file) =~ @token
      end
    end

    assert_received {"claude", ["plugin", "install", @id, "--scope", "user", "--json"]}
    assert_received {"codex", ["plugin", "add", @id, "--json"]}

    assert [%{"source" => "./plugin"}] =
             read(tmp, "claude", ".claude-plugin/marketplace.json")["plugins"]

    assert [%{"source" => %{"path" => "./plugin", "source" => "local"}}] =
             read(tmp, "codex", ".agents/plugins/marketplace.json")["plugins"]
  end

  test "rerunning with a new URL updates both clients and changes the version", %{tmp_dir: tmp} do
    versions = fn ->
      for host <- ~w(claude codex),
          do: read(tmp, host, "plugin/.#{host}-plugin/plugin.json")["version"]
    end

    install(tmp, [])
    before = versions.()
    flush()
    install(tmp, ["--url", @url], registered: true)
    assert_received {"claude", ["plugin", "marketplace", "update", @market, "--json"]}
    assert_received {"claude", ["plugin", "update", @id, "--scope", "user", "--json"]}
    refute_received {"codex", ["plugin", "marketplace", "add" | _]}

    updated = versions.()
    assert Enum.all?(Enum.zip(before, updated), fn {a, b} -> a != b end)
    install(tmp, ["--url", @url], registered: true)
    assert versions.() == updated
  end

  test "refuses a token that is not the admin token or a node that does not answer", %{
    tmp_dir: tmp
  } do
    runner = {:ok, %{"node" => %{"name" => "laptop", "access" => "runner"}, "tools" => []}}
    assert_raise Mix.Error, ~r/admin token/, fn -> install(tmp, [], check: runner) end

    assert_raise Mix.Error, ~r/--no-check/, fn ->
      install(tmp, [], check: {:error, "cannot connect"})
    end

    refute File.exists?(Path.join(tmp, "data"))
    flush()

    install(tmp, ["--no-check"], check: {:error, "cannot connect"})
    refute_received {:check, _, _}
    assert File.dir?(dir(tmp, "claude"))
  end

  test "refuses unsafe URLs and unusable token files before calling anything", %{tmp_dir: tmp} do
    for url <- [
          "http://example.org/mcp",
          "http://localhost:4747/mcp?token=x",
          "http://localhost:4747"
        ] do
      assert_raise Mix.Error, fn -> install(tmp, ["--url", url]) end
    end

    open = Path.join(tmp, "open")
    File.write!(open, "token")
    File.chmod!(open, 0o644)

    assert_raise Mix.Error, ~r/chmod 600/, fn ->
      install(tmp, [], token_args: ["--token-file", open])
    end

    assert_raise Mix.Error, ~r/cannot read/, fn ->
      install(tmp, [], token_args: ["--token-file", Path.join(tmp, "absent")])
    end

    refute_received {:check, _, _}
    refute_received {"claude", _}
  end

  test "default skips missing clients and explicit selection requires the CLI", %{tmp_dir: tmp} do
    install(tmp, [], hosts: ["codex"])
    assert File.dir?(dir(tmp, "codex"))
    refute File.exists?(dir(tmp, "claude"))

    assert_raise Mix.Error, ~r/no requested client/, fn ->
      install(tmp, ~w(--host claude), hosts: ["codex"])
    end

    assert_raise Mix.Error, ~r/--host/, fn -> install(tmp, ~w(--host other)) end
  end

  test "preserves unrelated files and conflicting marketplace registrations", %{tmp_dir: tmp} do
    path = dir(tmp, "claude")
    File.mkdir_p!(path)
    File.write!(Path.join(path, "keep"), "untouched")
    assert_raise Mix.Error, ~r/unmanaged/, fn -> install(tmp, []) end
    assert File.ls!(path) == ["keep"]

    assert_raise Mix.Error, ~r/elsewhere/, fn ->
      install(tmp, ~w(--host codex), registered: true, other_root: path)
    end

    refute File.exists?(dir(tmp, "codex"))
  end

  test "respects a disabled install", %{tmp_dir: tmp} do
    disabled = %{id: @id, scope: "user", enabled: false}
    assert_raise Mix.Error, ~r/is disabled/, fn -> install(tmp, [], plugins: [disabled]) end
    refute File.exists?(dir(tmp, "claude"))
  end

  test "a failed client command stops and the partial install can be retried", %{tmp_dir: tmp} do
    assert_raise Mix.Error, ~r/exited 7/, fn -> install(tmp, [], status: 7) end
    refute_received {"codex", _}
    assert File.exists?(dir(tmp, "claude"))
    install(tmp, [])
    assert_received {"codex", ["plugin", "add", @id, "--json"]}
  end
end
