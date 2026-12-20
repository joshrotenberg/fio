defmodule Fio.Tasks.Git do
  @moduledoc false
  # git for task worktrees: no hooks, and none of the node's environment that
  # could point it elsewhere (GIT_DIR, GIT_INDEX_FILE and the like) or leak a
  # secret to a hook or helper. No system config and no fsmonitor, which is a
  # command git would run.
  #
  # `attr_source: commit` reads .gitattributes from that commit only, for
  # commands in a worktree a worker edited: a worker-written .gitattributes
  # could otherwise name a configured clean or process filter that git runs
  # outside the worker's sandbox. Needs git 2.40 or later.

  @keep_env ~w(PATH HOME USER LOGNAME LANG LC_ALL TMPDIR)

  @spec run(Path.t(), [String.t()], keyword()) :: {:ok, String.t()} | {:error, String.t()}
  def run(dir, args, opts \\ []) do
    attr = if opts[:attr_source], do: ["--attr-source=" <> opts[:attr_source]], else: []

    case System.find_executable("git") do
      nil ->
        {:error, "git is not installed (not on PATH)"}

      git ->
        base = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]

        case System.cmd(git, base ++ attr ++ ["-C", dir | args],
               env: scrubbed_env(opts[:keep_env] || []) ++ (opts[:env] || []),
               stderr_to_stdout: true
             ) do
          {out, 0} -> {:ok, out}
          {out, _} -> {:error, out}
        end
    end
  rescue
    e in ErlangError -> {:error, Exception.message(e)}
  end

  # `keep_env:` keeps a few more of the node's variables (the mirror's push
  # needs SSH_AUTH_SOCK); `env:` adds fixed ones.
  defp scrubbed_env(keep) do
    unset = for {name, _} <- System.get_env(), name not in (@keep_env ++ keep), do: {name, nil}
    # Fixed values last, so the unset list cannot undo them.
    unset ++ [{"GIT_CONFIG_NOSYSTEM", "1"}]
  end
end
