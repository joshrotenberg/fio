defmodule Fio.Tasks.Git do
  @moduledoc false
  # git for task worktrees: no hooks, and none of the node's environment that
  # could point it elsewhere (GIT_DIR, GIT_INDEX_FILE and the like) or leak a
  # secret to a hook or helper.

  @keep_env ~w(PATH HOME USER LOGNAME LANG LC_ALL TMPDIR)

  @spec run(Path.t(), [String.t()]) :: {:ok, String.t()} | {:error, String.t()}
  def run(dir, args) do
    case System.find_executable("git") do
      nil ->
        {:error, "git is not installed (not on PATH)"}

      git ->
        case System.cmd(git, ["-c", "core.hooksPath=/dev/null", "-C", dir | args],
               env: scrubbed_env(),
               stderr_to_stdout: true
             ) do
          {out, 0} -> {:ok, out}
          {out, _} -> {:error, out}
        end
    end
  rescue
    e in ErlangError -> {:error, Exception.message(e)}
  end

  defp scrubbed_env do
    for {name, _} <- System.get_env(), name not in @keep_env, do: {name, nil}
  end
end
