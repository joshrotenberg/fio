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
  # Runs `cmd args` with a timeout and kills the tool and everything it
  # started if it runs over, or if the caller dies first. `{:missing, _}`
  # when it is not on PATH.
  #
  # A separate runner process owns the port and monitors the caller from
  # before the tool starts, so there is no moment when the caller can die
  # and leave the tool running. Closing a port does not stop its OS process,
  # so the runner kills the tool's whole process tree itself.
  @spec run(String.t(), [String.t()], timeout()) ::
          {:ok, String.t(), non_neg_integer()} | {:missing, String.t()} | {:timeout, String.t()}
  def run(cmd, args, timeout \\ 10_000) do
    case Elixir.System.find_executable(cmd) do
      nil ->
        {:missing, "#{cmd} is not installed (not on PATH)"}

      path ->
        caller = self()
        ref = make_ref()
        runner = spawn(fn -> runner(caller, ref, path, args, timeout) end)
        mon = Process.monitor(runner)

        receive do
          {^ref, :timeout} ->
            Process.demonitor(mon, [:flush])
            {:timeout, "#{cmd} #{Enum.join(args, " ")} did not answer in #{div(timeout, 1000)}s"}

          {^ref, result} ->
            Process.demonitor(mon, [:flush])
            result

          {:DOWN, ^mon, :process, _pid, reason} ->
            {:timeout, "#{cmd} check runner stopped: #{inspect(reason)}"}
        end
    end
  end

  defp runner(caller, ref, path, args, timeout) do
    watch = Process.monitor(caller)

    port =
      Port.open({:spawn_executable, path}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        :hide,
        args: args
      ])

    {:os_pid, os_pid} = Port.info(port, :os_pid)
    deadline = Elixir.System.monotonic_time(:millisecond) + timeout

    case collect(port, watch, [], deadline) do
      {:ok, out, status} ->
        send(caller, {ref, {:ok, out, status}})

      :timeout ->
        kill_tree(os_pid)
        send(caller, {ref, :timeout})

      :caller_down ->
        kill_tree(os_pid)
    end
  end

  defp collect(port, watch, acc, deadline) do
    left = max(deadline - Elixir.System.monotonic_time(:millisecond), 0)

    receive do
      {^port, {:data, data}} -> collect(port, watch, [acc, data], deadline)
      {^port, {:exit_status, status}} -> {:ok, IO.iodata_to_binary(acc), status}
      {:DOWN, ^watch, :process, _pid, _reason} -> :caller_down
    after
      left -> :timeout
    end
  end

  @doc false
  # Kills `os_pid` and its descendants, children first, by absolute path so
  # a PATH without kill or ps cannot leave the tool running. The tree is
  # read once: a process the tool starts while being killed can escape.
  def kill_tree(os_pid) do
    # The tool itself is killed even when its children cannot be listed.
    pids = descendants(os_pid) ++ [os_pid]
    kill = Enum.find(~w(/bin/kill /usr/bin/kill), &File.exists?/1)

    if kill do
      Elixir.System.cmd(kill, ["-KILL" | Enum.map(pids, &Integer.to_string/1)],
        stderr_to_stdout: true
      )
    end

    :ok
  catch
    _, _ -> :ok
  end

  defp descendants(pid) do
    case Enum.find(~w(/bin/ps /usr/bin/ps), &File.exists?/1) do
      nil -> []
      ps -> ps |> process_table() |> tree(pid)
    end
  catch
    _, _ -> []
  end

  defp process_table(ps) do
    case Elixir.System.cmd(ps, ["-A", "-o", "pid=", "-o", "ppid="]) do
      {out, 0} ->
        for line <- String.split(out, "\n", trim: true),
            [child, parent] <- [String.split(line)],
            {c, ""} <- [Integer.parse(child)],
            {p, ""} <- [Integer.parse(parent)],
            do: {p, c}

      _ ->
        []
    end
  end

  defp tree(table, pid) do
    children = for {^pid, child} <- table, do: child
    Enum.flat_map(children, &(tree(table, &1) ++ [&1]))
  end
end
