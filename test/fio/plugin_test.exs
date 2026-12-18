defmodule Fio.PluginTest do
  use ExUnit.Case, async: true

  alias Fio.Plugin

  @moduletag :tmp_dir

  # Backticked words in the skills that are arguments or error codes, not tools.
  @non_tool_words ~w(idempotency_key invalid_input)

  defp read_json(path), do: path |> File.read!() |> JSON.decode!()

  defp write_private(path, contents) do
    File.write!(path, contents)
    File.chmod!(path, 0o600)
    path
  end

  describe "plugin folder" do
    test "both clients install the same plugin with the same skills" do
      claude = read_json("plugin/.claude-plugin/plugin.json")
      codex = read_json("plugin/.codex-plugin/plugin.json")

      assert %{"name" => "fio", "version" => version} = claude
      assert %{"name" => "fio", "version" => ^version} = codex
      assert {:ok, _} = Version.parse(version)
      assert Path.expand(codex["skills"], "plugin") == Path.expand("plugin/skills")
      assert codex["mcpServers"] == "./.mcp.json"
    end

    test "every skill has frontmatter naming its folder" do
      skills = Path.wildcard("plugin/skills/*/SKILL.md")

      assert Enum.map(skills, &(&1 |> Path.dirname() |> Path.basename())) |> Enum.sort() ==
               ~w(fio-check fio-leader)

      for path <- skills do
        ["", frontmatter, _body] = path |> File.read!() |> String.split("---\n", parts: 3)
        name = path |> Path.dirname() |> Path.basename()
        assert frontmatter =~ ~r/^name: #{name}$/m
        assert frontmatter =~ ~r/^description: \S/m
      end
    end

    # A skill names only served tools. The one exception is a tool of a
    # facility the node does not serve yet, as long as design.md lists it.
    test "skills name only served tools, or design.md tools of facilities not built yet" do
      served = Enum.map(Fio.Facilities.tools(), & &1.name)
      built = Enum.map(Fio.Facilities.all(), & &1.name)
      planned = Enum.reject(design_tools(), &(namespace(&1) in built))

      assert "agents" in namespaces()

      for path <- Path.wildcard("plugin/skills/*/SKILL.md") do
        {named, other} =
          ~r/`([a-z]+_[a-z_]+)`/
          |> Regex.scan(File.read!(path), capture: :all_but_first)
          |> List.flatten()
          |> Enum.uniq()
          |> Enum.split_with(&(namespace(&1) in namespaces()))

        assert named != [], "#{path} names no tools"
        unknown = named -- (served ++ planned)
        assert unknown == [], "#{path} names tools that are not served: #{inspect(unknown)}"

        # Anything else in backticks with an underscore is an argument or an
        # error code, never a misspelled tool such as `agent_run`.
        stray = other -- @non_tool_words
        assert stray == [], "#{path} names unknown tools or words: #{inspect(stray)}"
      end

      leader = File.read!("plugin/skills/fio-leader/SKILL.md")

      for tool <- ~w(nodes_self agents_run agents_job_wait agents_persona_list),
          do: assert(leader =~ "`#{tool}`")
    end
  end

  # Arguments and result fields the leader skill tells a session to use.
  test "the arguments and fields the leader skill uses exist on those tools" do
    leader = File.read!("plugin/skills/fio-leader/SKILL.md")

    for {tool, side, field} <- [
          {"agents_run", :input, "parent"},
          {"agents_run", :input, "persona"},
          {"agents_run", :input, "idempotency_key"},
          {"agents_submit", :input, "idempotency_key"},
          {"agents_job_list", :input, "parent"},
          {"agents_job_wait", :output, "done"}
        ] do
      assert leader =~ field
      %{^side => schema} = Enum.find(Fio.Facilities.tools(), &(&1.name == tool))
      assert Map.has_key?(schema["properties"] || %{}, field), "#{tool} has no #{side} #{field}"
    end
  end

  defp namespace(tool), do: tool |> String.split("_", parts: 2) |> hd()

  # Facility namespaces from design.md's facilities table, such as `agents_*`.
  defp namespaces do
    ~r/`([a-z]+)_\*`/
    |> Regex.scan(File.read!("docs/fio2/design.md"), capture: :all_but_first)
    |> List.flatten()
  end

  # Tool names from the "- Tools:" lines of design.md's facility sections.
  # The agents tools keep gen_agent_server's names under the agents_ prefix.
  defp design_tools do
    "docs/fio2/design.md"
    |> File.read!()
    |> String.split("\n### ")
    |> Enum.flat_map(fn section ->
      [heading | _] = String.split(section, "\n", parts: 2)

      lines =
        for line <- String.split(section, "\n"), String.starts_with?(line, "- Tools"), do: line

      names =
        lines
        |> Enum.flat_map(&Regex.scan(~r/`([a-z_]+)`/, &1, capture: :all_but_first))
        |> List.flatten()

      if String.trim(heading) == "Agents", do: Enum.map(names, &"agents_#{&1}"), else: names
    end)
  end

  describe "validate_url/1" do
    test "plain http only to loopback, https anywhere" do
      for url <-
            ~w(http://localhost:4747/mcp http://127.0.0.1:4747/mcp http://[::1]:4747/mcp https://fio.example.net/mcp) do
        assert {:ok, ^url} = Plugin.validate_url(url)
      end

      for url <- [
            "http://fio.example.net/mcp",
            "http://localhost:4747",
            "http://localhost:4747/",
            "http://user:pw@localhost:4747/mcp",
            "http://localhost:4747/mcp?token=x",
            "http://localhost:4747/mcp#x",
            "ftp://localhost/mcp",
            "localhost:4747/mcp"
          ] do
        assert {:error, _} = Plugin.validate_url(url), url
      end
    end
  end

  describe "read_token/1" do
    test "a node's tokens.json gives its admin token", %{tmp_dir: tmp} do
      json = JSON.encode!(%{admin: "admin-token_1", runner: "r", scoped: "s"})

      assert {:ok, "admin-token_1"} =
               Plugin.read_token(write_private(Path.join(tmp, "t.json"), json))
    end

    test "any other file holds only the token", %{tmp_dir: tmp} do
      assert {:ok, "abc.DEF-123"} =
               Plugin.read_token(write_private(Path.join(tmp, "t"), "abc.DEF-123\n"))
    end

    test "refuses files others can read, missing files and unusable content", %{tmp_dir: tmp} do
      open = Path.join(tmp, "open")
      File.write!(open, "token")
      File.chmod!(open, 0o644)
      assert {:error, msg} = Plugin.read_token(open)
      assert msg =~ "chmod 600"

      assert {:error, _} = Plugin.read_token(Path.join(tmp, "absent"))
      assert {:error, _} = Plugin.read_token(write_private(Path.join(tmp, "a"), "two words"))

      assert {:error, _} =
               Plugin.read_token(write_private(Path.join(tmp, "b"), ~s({"runner":"r"})))

      assert {:error, _} = Plugin.read_token(write_private(Path.join(tmp, "c"), ""))
    end
  end

  describe "helper_script/1" do
    defp run_helper(tmp, token_file) do
      helper = Path.join(tmp, "helper")
      File.write!(helper, Plugin.helper_script(token_file))
      File.chmod!(helper, 0o700)
      System.cmd(helper, [], stderr_to_stdout: true)
    end

    # init checks the file with read_token once; the helper reads it on every
    # connect. They must agree on every file, both ways.
    test "accepts and refuses exactly the files read_token does", %{tmp_dir: tmp} do
      odd = "abc.def+ghi/jkl=0~1_2-3"

      cases = [
        {Jason.encode!(%{admin: "a-1_B", runner: "r", scoped: "s"}, pretty: true), "a-1_B"},
        {JSON.encode!(%{runner: "r", admin: "a-1_B", scoped: "s"}), "a-1_B"},
        {JSON.encode!(%{admin: odd}), odd},
        {"a-1_B\n", "a-1_B"},
        {"\n\n  #{odd}  \n\n", odd},
        {~s({"admin": "a\\/b"}), nil},
        {~s({"admin":\n  "split"}), nil},
        {~s({"runner":"r"}), nil},
        {"two words", nil},
        {"two\nlines", nil},
        {~s(x"}, "Evil": "y), nil},
        {"", nil}
      ]

      for {contents, expected} <- cases do
        file = write_private(Path.join(tmp, "tokens"), contents)
        {out, status} = run_helper(tmp, file)

        case expected do
          nil ->
            assert {:error, _} = Plugin.read_token(file), inspect(contents)
            assert status == 1, inspect(contents)
            refute out =~ "Authorization"

          token ->
            assert {:ok, ^token} = Plugin.read_token(file), inspect(contents)
            assert status == 0, inspect(contents)
            assert JSON.decode!(out) == %{"Authorization" => "Bearer #{token}"}
        end
      end
    end

    test "fails on a missing file or one others can read", %{tmp_dir: tmp} do
      assert {out, 1} = run_helper(tmp, Path.join(tmp, "absent"))
      assert out =~ "cannot read"

      file = write_private(Path.join(tmp, "tokens"), "a-1_B")
      File.chmod!(file, 0o640)
      assert {out, 1} = run_helper(tmp, file)
      assert out =~ "chmod 600"
    end

    test "refuses a path that would break out of the quotes" do
      assert_raise ArgumentError, fn -> Plugin.helper_script("/tmp/it's") end
    end
  end

  describe "files/3" do
    test "carry the path to the token, never the token, and version by content", %{tmp_dir: tmp} do
      token_file = write_private(Path.join(tmp, "tokens.json"), ~s({"admin":"secret-token-xyz"}))

      files = fn host, url ->
        Plugin.files(host, File.cwd!(),
          url: url,
          token_file: token_file,
          helper_path: "/x/fio-auth-header"
        )
      end

      for host <- ~w(claude codex) do
        a = files.(host, "http://localhost:4747/mcp")
        b = files.(host, "http://localhost:4748/mcp")

        for {_path, contents, _mode} <- a,
            do: refute(IO.iodata_to_binary(contents) =~ "secret-token-xyz")

        assert {_, helper, 0o700} = List.keyfind(a, "plugin/bin/fio-auth-header", 0)
        assert helper =~ token_file

        manifest = "plugin/.#{host}-plugin/plugin.json"

        version = fn files ->
          files |> List.keyfind(manifest, 0) |> elem(1) |> JSON.decode!() |> Map.get("version")
        end

        assert version.(a) =~ ~r/^0\.1\.0\+local\.[0-9a-f]{12}$/
        refute version.(a) == version.(b)
        assert version.(a) == version.(files.(host, "http://localhost:4747/mcp"))
      end
    end

    test "each client gets its own helper field", %{tmp_dir: tmp} do
      opts = [
        url: "http://localhost:4747/mcp",
        token_file: Path.join(tmp, "t"),
        helper_path: "/x/h"
      ]

      mcp = fn host ->
        Plugin.files(host, File.cwd!(), opts)
        |> List.keyfind("plugin/.mcp.json", 0)
        |> elem(1)
        |> JSON.decode!()
      end

      assert mcp.("claude")["mcpServers"]["fio"] == %{
               "type" => "http",
               "url" => "http://localhost:4747/mcp",
               "headersHelper" => "/x/h"
             }

      assert mcp.("codex")["mcpServers"]["fio"] == %{
               "url" => "http://localhost:4747/mcp",
               "http_headers_helper" => "/x/h"
             }
    end
  end
end
