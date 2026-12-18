defmodule Fio.MCP.PrincipalsTest do
  # Changes the :fio, Fio.MCP application env.
  use ExUnit.Case, async: false

  alias Fio.MCP.Tokens

  setup do
    env = Application.get_env(:fio, Fio.MCP)
    on_exit(fn -> Application.put_env(:fio, Fio.MCP, env) end)
    %{env: env}
  end

  defp with_principals(env, principals),
    do: Application.put_env(:fio, Fio.MCP, Keyword.put(env, :principals, principals))

  test "a principal's token grants scoped access as that principal", %{env: env} do
    tokens = %{admin: String.duplicate("a", 20), scoped: String.duplicate("s", 20)}
    tokens = Map.put(tokens, :runner, String.duplicate("r", 20))
    tokens = Map.put(tokens, :principals, %{"cars" => String.duplicate("c", 20)})

    assert Tokens.access_for(tokens, String.duplicate("c", 20)) == {:ok, :scoped, "cars"}
    assert Tokens.access_for(tokens, String.duplicate("a", 20)) == {:ok, :admin, "admin"}

    with_principals(env, %{
      "cars" => %{"token" => String.duplicate("c", 20), "scope" => %{"personas" => ["p"]}}
    })

    assert Tokens.scope("cars") == %{"personas" => ["p"]}
    assert Tokens.scope("nope") == nil
  end

  test "bad principal config is refused", %{env: env} do
    for {principals, message} <- [
          {%{"Cars" => %{"token" => String.duplicate("c", 20)}}, ~r/invalid principal name/},
          {%{"scoped" => %{"token" => String.duplicate("c", 20)}}, ~r/invalid principal name/},
          {%{"cars" => %{"token" => "short"}}, ~r/at least 16 bytes/},
          {%{
             :cars => %{"token" => String.duplicate("c", 20)},
             "cars" => %{"token" => String.duplicate("d", 20)}
           }, ~r/given twice/}
        ] do
      with_principals(env, principals)
      assert_raise ArgumentError, message, fn -> Tokens.principals() end
    end
  end

  test "a principal's token must differ from every other token", %{env: env} do
    with_principals(env, %{"cars" => %{"token" => env[:tokens][:admin]}})
    assert_raise ArgumentError, ~r/must differ/, fn -> Tokens.load!("/nonexistent") end
  end
end
