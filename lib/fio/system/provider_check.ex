defmodule Fio.System.ProviderCheck do
  @moduledoc """
  A check that one backend's command line tool is installed and logged in,
  without starting a model turn. fio names no provider in its facilities:
  checks are listed by backend name in `config :fio, Fio.System,
  provider_checks: %{"claude" => Fio.System.Checks.Claude, ...}`, and a
  backend with no check is reported as `unknown`, never as failing.

  A check runs the tool found on the node's PATH with the node's own
  environment. A persona that points at another binary or sets its own
  environment (an API key, a config directory) is not what is checked.
  """

  @typedoc "`:pass` or `:fail`, and one line saying why."
  @type result :: {:pass | :fail, String.t()}

  @doc "Checks the backend. Must finish within a few seconds."
  @callback check() :: result()

  @doc false
  # Runs `cmd args` with a timeout and kills the OS process if it runs over.
  # `{:missing, _}` when it is not on PATH.
  @spec run(String.t(), [String.t()], timeout()) ::
          {:ok, String.t(), non_neg_integer()} | {:missing, String.t()} | {:timeout, String.t()}
  def run(cmd, args, timeout \\ 10_000) do
    case Elixir.System.find_executable(cmd) do
      nil ->
        {:missing, "#{cmd} is not installed (not on PATH)"}

      path ->
        port =
          Port.open({:spawn_executable, path}, [
            :binary,
            :exit_status,
            :stderr_to_stdout,
            :hide,
            args: args
          ])

        {:os_pid, os_pid} = Port.info(port, :os_pid)
        guard = guard(os_pid)
        deadline = Elixir.System.monotonic_time(:millisecond) + timeout

        try do
          case collect(port, [], deadline) do
            {:ok, out, status} ->
              {:ok, out, status}

            :timeout ->
              kill(port, os_pid)

              {:timeout,
               "#{cmd} #{Enum.join(args, " ")} did not answer in #{div(timeout, 1000)}s"}
          end
        after
          send(guard, :done)
        end
    end
  end

  # Closing a port does not stop its OS process. If the caller is killed
  # before the tool exits (a doctor run that timed out, a crashed screen),
  # this process kills the tool so a hung CLI is not left running.
  defp guard(os_pid) do
    caller = self()

    spawn(fn ->
      ref = Process.monitor(caller)

      receive do
        :done ->
          :ok

        {:DOWN, ^ref, :process, _pid, _reason} ->
          Elixir.System.cmd("kill", ["-KILL", Integer.to_string(os_pid)], stderr_to_stdout: true)
      end
    end)
  end

  defp collect(port, acc, deadline) do
    left = max(deadline - Elixir.System.monotonic_time(:millisecond), 0)

    receive do
      {^port, {:data, data}} -> collect(port, [acc, data], deadline)
      {^port, {:exit_status, status}} -> {:ok, IO.iodata_to_binary(acc), status}
    after
      left -> :timeout
    end
  end

  defp kill(port, os_pid) do
    Elixir.System.cmd("kill", ["-KILL", Integer.to_string(os_pid)], stderr_to_stdout: true)
    Port.close(port)
  catch
    _, _ -> :ok
  after
    receive do
      {^port, _} -> :ok
    after
      0 -> :ok
    end
  end
end
