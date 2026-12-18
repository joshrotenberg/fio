defmodule Fio.FakeProviders do
  @moduledoc """
  The fake-backend setup for tests: `claude` and `codex` on `PATH` are
  stand-ins that record each invocation and print a canned reply. Installed
  by `test/test_helper.exs` for the whole suite, so a test that would start a
  provider reaches the stand-in instead, never a real account.

  For agent-level fakes, package B should also use `GenAgent.Backends.Mock`
  (scripted turns) from gen_agent; this module guards the command line
  underneath it.

      Fio.FakeProviders.reply("claude", ~s({"type":"result","result":"done"}))
      # ... exercise code that runs `claude` ...
      assert [["claude" | _args]] = Fio.FakeProviders.calls()

  The stand-ins share one log, so tests that assert on calls must not be async.
  """

  @bin Path.expand("fake_providers/bin", __DIR__)

  @doc "Puts the stand-ins first on PATH and starts an empty log."
  @spec install!() :: :ok
  def install! do
    dir = Path.join(System.tmp_dir!(), "fio-fake-providers-#{System.os_time()}")
    File.mkdir_p!(dir)
    System.put_env("FIO_FAKE_PROVIDER_DIR", dir)
    System.put_env("FIO_FAKE_PROVIDER_LOG", Path.join(dir, "calls.log"))
    System.put_env("PATH", @bin <> ":" <> System.get_env("PATH", ""))
    reset()
  end

  @doc "Every recorded invocation, oldest first, as `[program | args]`."
  @spec calls() :: [[String.t()]]
  def calls do
    case File.read(log()) do
      {:ok, text} -> text |> String.split("\n", trim: true) |> Enum.map(&String.split(&1, "\t"))
      {:error, :enoent} -> []
    end
  end

  @doc ~s[Sets the reply a stand-in prints ("claude" or "codex").]
  @spec reply(String.t(), String.t()) :: :ok
  def reply(program, output) when program in ["claude", "codex"],
    do: File.write!(Path.join(dir(), "#{program}.reply"), output)

  @doc "Clears the log and any canned replies."
  @spec reset() :: :ok
  def reset do
    File.write!(log(), "")
    Enum.each(["claude", "codex"], &File.rm(Path.join(dir(), "#{&1}.reply")))
  end

  defp dir, do: System.fetch_env!("FIO_FAKE_PROVIDER_DIR")
  defp log, do: System.fetch_env!("FIO_FAKE_PROVIDER_LOG")
end
