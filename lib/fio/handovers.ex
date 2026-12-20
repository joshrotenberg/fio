defmodule Fio.Handovers do
  @moduledoc """
  The interim store of handover notes written at a session rotation
  (design.md, Session rotation), until Context lands. A note is written by
  the outgoing session's caller, applied when the session is reset, and
  delivered when the new session's first prompt carries it.
  """

  import Ecto.Query, only: [from: 2]

  alias Fio.Handovers.Handover
  alias Fio.Repo

  @max_note 20_000

  @doc "The longest note, in characters."
  def max_note, do: @max_note

  @doc "Records a note for `scope` (`owner` or `agent`) and `subject`."
  @spec write(String.t(), String.t(), integer() | nil, String.t(), String.t()) :: Handover.t()
  def write(scope, subject, epoch, note, written_by) do
    Repo.insert!(%Handover{
      scope: scope,
      subject: subject,
      epoch: epoch,
      note: note,
      written_by: written_by,
      inserted_at: DateTime.utc_now()
    })
  end

  @doc "The newest note for a subject, or nil."
  def latest(scope, subject) do
    from(h in Handover,
      where: h.scope == ^scope and h.subject == ^subject,
      order_by: [desc: h.inserted_at, desc: h.id],
      limit: 1
    )
    |> Repo.one()
  end

  @doc "The newest note not yet applied (its session not reset yet), or nil."
  def pending(scope, subject) do
    case latest(scope, subject) do
      %Handover{applied_at: nil} = h -> h
      _ -> nil
    end
  end

  @doc "The newest note applied but not yet given to the new session, or nil."
  def undelivered(scope, subject) do
    case latest(scope, subject) do
      %Handover{applied_at: %DateTime{}, delivered_at: nil} = h -> h
      _ -> nil
    end
  end

  @doc "Marks every unapplied note for the subject as applied."
  def applied(scope, subject) do
    from(h in Handover,
      where: h.scope == ^scope and h.subject == ^subject and is_nil(h.applied_at)
    )
    |> Repo.update_all(set: [applied_at: DateTime.utc_now()])

    :ok
  end

  @doc """
  The note the next prompt for the subject must carry, or nil. A note counts
  as delivered only once the job whose prompt carried it completes: while
  that job is queued or running nothing more carries it, and if it failed,
  was cancelled or was lost the next prompt carries it again.
  """
  @spec to_carry(String.t(), String.t()) :: Handover.t() | nil
  def to_carry(scope, subject) do
    case undelivered(scope, subject) do
      nil -> nil
      %Handover{carried_by_job: nil} = h -> h
      %Handover{carried_by_job: job} = h -> carried_status(h, job)
    end
  end

  defp carried_status(h, job) do
    case Fio.Agents.job_get(%{"job_id" => job}, %{"access" => "admin", "principal" => ""}) do
      {:ok, %{"job" => %{"status" => "completed"}}} ->
        delivered(h)
        nil

      {:ok, %{"job" => %{"status" => status}}} when status in ~w(queued running) ->
        nil

      _ ->
        h
    end
  end

  @doc "Records the job whose prompt carries the note."
  def carried(%Handover{id: id}, job_id) do
    from(h in Handover, where: h.id == ^id)
    |> Repo.update_all(set: [carried_by_job: job_id])

    :ok
  end

  @doc "Marks a note as delivered."
  def delivered(%Handover{id: id}) do
    from(h in Handover, where: h.id == ^id)
    |> Repo.update_all(set: [delivered_at: DateTime.utc_now()])

    :ok
  end

  @doc "The opening a fresh session's first prompt gets: brief, then the note."
  @spec opening(String.t(), Handover.t() | nil, String.t(), String.t()) :: String.t()
  def opening(brief, handover, heading, prompt) do
    parts =
      [
        brief != "" && brief,
        handover &&
          "## Handover note (from the previous session, #{handover.written_by})\n\n" <>
            String.trim(handover.note)
      ]
      |> Enum.filter(& &1)

    if parts == [],
      do: prompt,
      else: Enum.join(parts, "\n\n") <> "\n\n## #{heading}\n\n" <> prompt
  end
end
