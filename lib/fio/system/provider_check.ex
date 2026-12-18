defmodule Fio.System.ProviderCheck do
  @moduledoc """
  A check that one backend's command line tool is installed and logged in,
  without starting a model turn. fio names no provider in its facilities:
  checks are listed by backend name in `config :fio, Fio.System,
  provider_checks: %{"claude" => Fio.System.Checks.Claude, ...}`, and a
  backend with no check is reported as `unknown`, never as failing.
  """

  @typedoc "`:pass` or `:fail`, and one line saying why."
  @type result :: {:pass | :fail, String.t()}

  @doc "Checks the backend. Must finish within a few seconds."
  @callback check() :: result()

  @doc false
  # Runs `cmd args` with a timeout. `{:missing, _}` when it is not on PATH.
  @spec run(String.t(), [String.t()], timeout()) ::
          {:ok, String.t(), non_neg_integer()} | {:missing, String.t()} | {:timeout, String.t()}
  def run(cmd, args, timeout \\ 10_000) do
    case Elixir.System.find_executable(cmd) do
      nil ->
        {:missing, "#{cmd} is not installed (not on PATH)"}

      path ->
        task = Task.async(fn -> Elixir.System.cmd(path, args, stderr_to_stdout: true) end)

        case Task.yield(task, timeout) || Task.shutdown(task, :brutal_kill) do
          {:ok, {out, status}} ->
            {:ok, out, status}

          _ ->
            {:timeout, "#{cmd} #{Enum.join(args, " ")} did not answer in #{div(timeout, 1000)}s"}
        end
    end
  end
end
