defmodule Fio.Tasks.Commit do
  @moduledoc false
  # Commits a task worktree for a worker that cannot commit itself (Codex
  # under workspace_write keeps every .git read-only). The worker edits;
  # fio commits its changes on a branch of the task's own when it reports
  # ready_for_review.
  #
  # The worktree's files are the worker's, and so is anything fio committed
  # from them, so git reads attributes from the task's start commit only
  # (see Fio.Tasks.Git), recorded as refs/fio/start/<task id> before fio's
  # first commit. The steps for one worktree run one at a time. A failed
  # commit unstages what it staged.

  alias Fio.Tasks.Git

  @conventional ~r/^([a-z]+)(\([^)]*\))?!?: \S/

  @spec commit(Path.t(), map()) ::
          {:ok, :nothing | %{branch: String.t(), sha: String.t()}} | {:error, String.t()}
  def commit(path, task) do
    :global.trans({{__MODULE__, path}, self()}, fn -> commit_locked(path, task) end, [node()])
  end

  defp commit_locked(path, task) do
    {subject, type} = subject(task["title"], task["id"])
    plain = &Git.run(path, &1)

    with :ok <- own_worktree(path, plain),
         {:ok, start} <- start_commit(plain, task["id"]),
         git = &Git.run(path, &1, attr_source: start),
         {:ok, status} <- git.(["status", "--porcelain", "-uall"]),
         false <- String.trim(status) == "",
         {:ok, branch} <- branch(git, "#{type}/#{task["id"]}"),
         {:ok, sha} <- add_and_commit(git, subject, body(task)) do
      {:ok, %{branch: branch, sha: sha}}
    else
      true -> {:ok, :nothing}
      {:error, out} -> {:error, String.trim(out)}
    end
  end

  # The path must be the top of its own worktree, not a directory inside
  # some other repository.
  defp own_worktree(path, git) do
    with {:ok, top} <- git.(["rev-parse", "--show-toplevel"]) do
      if real(String.trim(top)) == real(path),
        do: :ok,
        else: {:error, "#{path} is not the top of its own worktree"}
    end
  end

  # The commit the worker started from. Before fio's first commit the
  # worktree is still detached at it (a worker that cannot commit cannot
  # move HEAD), so it is recorded then; later commits read the record.
  defp start_commit(git, id) do
    ref = "refs/fio/start/#{id}"

    case git.(["rev-parse", "--verify", "--quiet", ref <> "^{commit}"]) do
      {:ok, sha} ->
        {:ok, String.trim(sha)}

      {:error, _} ->
        with {:error, _} <- git.(["symbolic-ref", "--quiet", "HEAD"]),
             {:ok, sha} <- git.(["rev-parse", "--verify", "HEAD^{commit}"]),
             sha = String.trim(sha),
             {:ok, _} <- git.(["update-ref", ref, sha, ""]) do
          {:ok, sha}
        else
          {:ok, _branch} -> {:error, "the worktree left its start commit and none is recorded"}
          error -> error
        end
    end
  end

  defp add_and_commit(git, subject, body) do
    with {:ok, _} <- git.(["add", "-A"]),
         {:ok, _} <- git.(["commit", "-q", "-m", subject, "-m", body]),
         {:ok, sha} <- git.(["rev-parse", "--short", "HEAD"]) do
      {:ok, String.trim(sha)}
    else
      error ->
        _ = git.(["reset", "-q"])
        error
    end
  end

  @doc false
  # The title as a conventional commit subject, and its type. A blank title
  # becomes "chore: task <id>".
  def subject(title, id \\ nil) do
    title = (title || "") |> String.split("\n") |> hd() |> String.trim()

    cond do
      title == "" -> {"chore: task #{id}", "chore"}
      match = Regex.run(@conventional, title) -> {title, Enum.at(match, 1)}
      true -> {"chore: " <> title, "chore"}
    end
  end

  # The branch the worktree is on, or a new one for a detached worktree.
  defp branch(git, new) do
    case git.(["symbolic-ref", "--quiet", "--short", "HEAD"]) do
      {:ok, current} ->
        {:ok, String.trim(current)}

      {:error, _} ->
        with {:ok, _} <- git.(["switch", "-q", "-c", new]), do: {:ok, new}
    end
  end

  defp real(path) do
    case Fio.Policy.real_path(path) do
      {:ok, real} -> real
      _ -> path
    end
  end

  defp body(task) do
    "Changes by the worker of task #{task["id"]} (persona #{task["persona"]}, agent " <>
      "#{task["agent"]}). fio committed them because the worker's sandbox cannot write to git."
  end
end
