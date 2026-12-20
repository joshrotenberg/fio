defmodule Fio.Tasks.Commit do
  @moduledoc false
  # Commits a task worktree for a worker that cannot commit itself (Codex
  # under workspace_write keeps every .git read-only). The worker edits;
  # fio commits its changes on a branch of the task's own when it reports
  # ready_for_review.

  alias Fio.Tasks.Git

  @conventional ~r/^([a-z]+)(\([^)]*\))?!?: \S/

  @spec commit(Path.t(), map()) ::
          {:ok, :nothing | %{branch: String.t(), sha: String.t()}} | {:error, String.t()}
  def commit(path, task) do
    {subject, type} = subject(task["title"] || "task #{task["id"]}")

    with {:ok, status} <- Git.run(path, ["status", "--porcelain"]),
         false <- String.trim(status) == "",
         {:ok, branch} <- branch(path, "#{type}/#{task["id"]}"),
         {:ok, _} <- Git.run(path, ["add", "-A"]),
         {:ok, _} <- Git.run(path, ["commit", "-q", "-m", subject, "-m", body(task)]),
         {:ok, sha} <- Git.run(path, ["rev-parse", "--short", "HEAD"]) do
      {:ok, %{branch: branch, sha: String.trim(sha)}}
    else
      true -> {:ok, :nothing}
      {:error, out} -> {:error, String.trim(out)}
    end
  end

  @doc false
  # The title as a conventional commit subject, and its type.
  def subject(title) do
    title = title |> String.split("\n") |> hd() |> String.trim()

    case Regex.run(@conventional, title) do
      [_, type | _] -> {title, type}
      nil -> {"chore: " <> title, "chore"}
    end
  end

  # The branch the worktree is on, or a new one for a detached worktree.
  defp branch(path, new) do
    case Git.run(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]) do
      {:ok, current} ->
        {:ok, String.trim(current)}

      {:error, _} ->
        with {:ok, _} <- Git.run(path, ["switch", "-q", "-c", new]), do: {:ok, new}
    end
  end

  defp body(task) do
    "Changes by the worker of task #{task["id"]} (persona #{task["persona"]}, agent " <>
      "#{task["agent"]}). fio committed them because the worker's sandbox cannot write to git."
  end
end
