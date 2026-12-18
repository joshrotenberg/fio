defmodule Fio.FakeProvidersTest do
  use ExUnit.Case, async: false

  alias Fio.FakeProviders

  setup do
    FakeProviders.reset()
    on_exit(&FakeProviders.reset/0)
    :ok
  end

  test "claude and codex on PATH are the stand-ins" do
    for program <- ["claude", "codex"] do
      path = System.find_executable(program)
      assert path =~ "test/support/fake_providers/bin", "#{program} resolved to #{path}"
    end
  end

  test "invocations are recorded and get the canned reply" do
    FakeProviders.reply("claude", ~s({"result":"scripted"}))

    {out, 0} = System.cmd("claude", ["-p", "hello world"])
    {codex_out, 0} = System.cmd("codex", ["exec", "x"])

    assert out == ~s({"result":"scripted"})
    assert codex_out =~ "fake codex reply"
    assert FakeProviders.calls() == [["claude", "-p", "hello world"], ["codex", "exec", "x"]]
  end
end
