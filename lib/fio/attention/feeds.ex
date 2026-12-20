defmodule Fio.Attention.Feeds do
  @moduledoc false
  # What raises and resolves automatic Attention items: tasks waiting on a
  # question, failed Codex commits, mirror conflicts and failed syncs. One
  # condition is one item (source and subject); it resolves when the
  # condition clears. Failures here never fail the work that reported them.

  require Logger

  alias Fio.Attention

  @doc "After a task changed: its question opens or resolves an ask."
  def task(%{"id" => id} = task, kind) do
    guard(fn ->
      case task do
        %{"state" => "needs_input", "question" => q} when is_binary(q) and q != "" ->
          Attention.raise_auto("task", id, %{
            kind: "ask",
            question: q,
            options: task["options"] || [],
            owner: owner(task["owner"]),
            expected: q,
            context: "task #{id}: #{task["title"]}"
          })

        _ ->
          Attention.resolve("task", id, "the task is #{task["state"]}")
      end

      if kind in ~w(task_committed task_closed task_stopped),
        do: Attention.resolve("task_commit", id, kind)
    end)
  end

  @doc "A message reached a task: its open question, if any, was answered."
  def task_messaged(id, text, by) do
    guard(fn ->
      Attention.resolve("task", id, "answered by #{by}",
        state: "answered",
        answer: String.slice(text, 0, 4096),
        by: by
      )
    end)
  end

  @doc "fio could not commit a Codex worker's changes."
  def commit_failed(task, why) do
    guard(fn ->
      Attention.raise_auto("task_commit", task["id"], %{
        kind: "alert",
        question: "fio could not commit task #{task["id"]}'s changes: #{why}",
        owner: owner(task["owner"]),
        expected: why
      })
    end)
  end

  @doc "A rebase kept the repository's version of an entry's file."
  def mirror_conflict(entry_id, path) do
    guard(fn ->
      Attention.raise_auto("mirror_conflict", entry_id, %{
        kind: "alert",
        question:
          "the context repository's version of #{path} was kept over fio's; entry #{entry_id} is marked conflict",
        expected: path
      })
    end)
  end

  @doc "An entry was pushed again: its conflict cleared."
  def mirror_cleared(entry_ids) do
    guard(fn -> for id <- entry_ids, do: Attention.resolve("mirror_conflict", id, "pushed") end)
  end

  @doc "A sync or push failed (the first of a streak)."
  def mirror_failed(repo, message) do
    guard(fn ->
      Attention.raise_auto("mirror_sync", repo, %{
        kind: "alert",
        question: Fio.Activity.redact("the context repository sync failed: #{message}"),
        expected: "failing"
      })
    end)
  end

  @doc "A sync succeeded."
  def mirror_ok(repo), do: guard(fn -> Attention.resolve("mirror_sync", repo, "synced") end)

  defp owner(nil), do: nil
  defp owner("leader"), do: nil
  defp owner(name), do: name

  defp guard(fun) do
    fun.()
    :ok
  rescue
    e ->
      Logger.error("attention feed failed: #{Exception.message(e)}")
      :ok
  end
end
