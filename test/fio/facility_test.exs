defmodule Fio.FacilityTest do
  use Fio.MCPCase, async: true

  alias Fio.Facility.{Call, Tool}
  alias Fio.Test.Sample

  # The template logs the faults these tests provoke on purpose.
  @moduletag :capture_log

  describe "declarations" do
    test "a facility exposes its declaration as data" do
      decl = Sample.__fio_facility__()

      assert decl.name == "sample"
      assert "not_found" in decl.errors
      assert "internal" in decl.errors

      echo = Enum.find(decl.tools, &(&1.name == "sample_echo"))

      assert %Tool{facility: "sample", verb: :echo, arity: 1, access: [:admin, :scoped, :runner]} =
               echo

      assert echo.tool_module == Sample.MCPTools.Echo

      assert %Tool{fun: :whoami, arity: 2, access: [:admin]} =
               Enum.find(decl.tools, &(&1.name == "sample_admin_only"))
    end

    test "a properties map is shorthand for an object schema" do
      {:ok, find} = Fio.MCP.tool("sample_find")
      assert find.input == %{"type" => "object", "properties" => %{"id" => %{"type" => "string"}}}
    end

    test "the advertised output schema adds ok: true" do
      {:ok, echo} = Fio.MCP.tool("sample_echo")
      out = Tool.advertised_output(echo)
      assert out["properties"]["ok"] == %{"const" => true}
      assert "ok" in out["required"] and "text" in out["required"]
    end

    test "bad declarations fail at compile time" do
      assert_raise ArgumentError, ~r/needs a :description/, fn ->
        compile("tool :x, access: [:admin]\ndef x(_), do: {:ok, %{}}")
      end

      assert_raise ArgumentError, ~r/needs :access/, fn ->
        compile("tool :x, description: \"d\", access: [:root]\ndef x(_), do: {:ok, %{}}")
      end

      assert_raise ArgumentError, ~r/unknown tool option/, fn ->
        compile(
          "tool :x, description: \"d\", access: [:admin], acess: 1\ndef x(_), do: {:ok, %{}}"
        )
      end

      assert_raise ArgumentError, ~r/single underscores/, fn ->
        compile(
          "tool :foo__bar, description: \"d\", access: [:admin]\ndef foo__bar(_), do: {:ok, %{}}"
        )
      end

      assert_raise ArgumentError, ~r/"oneOf" .* is not enforced/, fn ->
        compile("""
        tool :x, description: "d", access: [:admin],
          input: %{"v" => %{"oneOf" => [%{"type" => "string"}]}}
        def x(_), do: {:ok, %{}}
        """)
      end

      assert_raise ArgumentError, ~r/"ok" is reserved/, fn ->
        compile("""
        tool :x, description: "d", access: [:admin], output: %{"ok" => %{"type" => "boolean"}}
        def x(_), do: {:ok, %{}}
        """)
      end

      assert_raise CompileError, ~r/not defined/, fn ->
        compile("tool :x, description: \"d\", access: [:admin]")
      end

      assert_raise CompileError, ~r/declared twice/, fn ->
        compile("""
        tool :x, description: "d", access: [:admin]
        tool :x, description: "d", access: [:admin]
        def x(_), do: {:ok, %{}}
        """)
      end
    end
  end

  describe "calls over MCP" do
    test "arity 1 and 2 functions, atom keys normalized to strings" do
      assert %{"ok" => true, "text" => "hi"} =
               "sample_echo" |> call_tool(%{"text" => "hi"}) |> payload!()

      assert %{"ok" => true, "principal" => "admin"} =
               "sample_admin_only" |> call_tool() |> payload!()
    end

    test "a declared error comes back in the error shape, as isError" do
      resp = call_tool("sample_find", %{"id" => "7"})
      assert resp["result"]["isError"] == true

      assert payload!(resp) == %{
               "ok" => false,
               "error" => %{"code" => "not_found", "message" => "no thing 7"}
             }
    end

    test "an undeclared code, an exception, or non-plain data becomes internal, with no detail" do
      for name <- ~w(sample_undeclared sample_crash sample_not_json sample_tuple_keys) do
        resp = call_tool(name)
        assert resp["result"]["isError"] == true, name

        assert %{"ok" => false, "error" => %{"code" => "internal", "message" => msg}} =
                 payload!(resp)

        refute msg =~ "SECRET", name
        refute msg =~ "kaboom", name
      end
    end

    test "an error message that is not UTF-8 is replaced" do
      assert %{"error" => %{"code" => "not_found", "message" => "(message was not valid UTF-8)"}} =
               "sample_bad_utf8" |> call_tool() |> payload!()
    end

    test "output count limits are checked on the payload, not counting ok" do
      assert %{"ok" => true, "only" => 1} = "sample_one_key" |> call_tool() |> payload!()
    end

    test "a payload that breaks its output schema becomes internal" do
      resp = call_tool("sample_bad_output")
      assert resp["result"]["isError"] == true
      assert %{"ok" => false, "error" => %{"code" => "internal"}} = payload!(resp)
    end

    test "missing required input never reaches the function" do
      resp = call_tool("sample_echo", %{})
      assert resp["result"]["isError"] == true
    end

    test "input that breaks the schema is invalid_input in fio's shape" do
      assert %{"ok" => false, "error" => %{"code" => "invalid_input", "message" => msg}} =
               "sample_echo" |> call_tool(%{"text" => 5}) |> payload!()

      assert msg =~ "arguments.text"
    end
  end

  describe "access" do
    test "tools/list shows each level only what it may call" do
      admin = Enum.map(list_tools(:admin), & &1["name"])
      runner = Enum.map(list_tools(:runner), & &1["name"])
      scoped = Enum.map(list_tools(:scoped), & &1["name"])

      assert "sample_admin_only" in admin
      refute "sample_admin_only" in runner
      refute "sample_admin_only" in scoped
      assert "nodes_self" in runner and "nodes_self" in scoped
    end

    test "a level that may not call a tool gets fio's forbidden shape" do
      resp = call_tool("sample_admin_only", %{}, access: :runner)
      assert resp["result"]["isError"] == true

      assert %{"ok" => false, "error" => %{"code" => "forbidden"}} = payload!(resp)
    end

    test "nodes_self reports the caller's level" do
      assert %{"access" => "runner"} =
               "nodes_self" |> call_tool(%{}, access: :runner) |> payload!()

      assert %{"access" => "scoped"} =
               "nodes_self" |> call_tool(%{}, access: :scoped) |> payload!()
    end
  end

  test "Call.payload gives the wire shape without MCP" do
    {:ok, find} = Fio.MCP.tool("sample_find")

    assert Call.payload(find, %{"id" => "1"}, %{"access" => "admin"}) ==
             %{"ok" => false, "error" => %{"code" => "not_found", "message" => "no thing 1"}}

    assert %{"ok" => false, "error" => %{"code" => "forbidden"}} =
             Call.payload(find, %{}, %{"access" => "runner"})
  end

  defp compile(body) do
    n = System.unique_integer([:positive])

    Code.compile_string("""
    defmodule Fio.FacilityTest.Bad#{n} do
      use Fio.Facility, name: "bad#{n}"
      #{body}
    end
    """)
  end
end
