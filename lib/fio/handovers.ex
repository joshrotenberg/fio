defmodule Fio.Handovers do
  @moduledoc """
  Handover notes written at a session rotation (design.md, Session
  rotation). A note is written by the outgoing session's caller, applied
  when the session is reset, and delivered when the new session's first
  prompt carries it. An owner's note is a Context entry (kind note, owner
  scope, marked as a handover); this table keeps its delivery state and the
  entry id. A named agent's note stays here until Context has an agent
  scope.
  """

  import Ecto.Query, only: [from: 2]

  alias Fio.Handovers.Handover
  alias Fio.Repo

  @max_note 20_000

  @doc "The longest note, in characters."
  def max_note, do: @max_note

  @doc "Records a note for `scope` (`owner` or `agent`) and `subject`."
  @spec write(String.t(), String.t(), integer() | nil, String.t(), String.t()) :: Handover.t()
  def write("owner", subject, epoch, note, written_by) do
    Repo.transaction(fn ->
      entry = Fio.Context.write_handover(subject, note, written_by)
      insert("owner", subject, epoch, "", written_by, entry.id)
    end)
    |> then(fn {:ok, h} -> h end)
  end

  def write(scope, subject, epoch, note, written_by),
    do: insert(scope, subject, epoch, note, written_by, nil)

  defp insert(scope, subject, epoch, note, written_by, entry_id) do
    Repo.insert!(%Handover{
      scope: scope,
      subject: subject,
      epoch: epoch,
      note: note,
      written_by: written_by,
      entry_id: entry_id,
      inserted_at: DateTime.utc_now()
    })
  end

  @doc "A note's text: its Context entry's for an owner, else its own."
  @spec text(Handover.t()) :: String.t()
  def text(%Handover{entry_id: nil, note: note}), do: note

  def text(%Handover{entry_id: id, note: note}) do
    case Repo.get(Fio.Context.Entry, id) do
      %{text: text} -> text
      nil -> note
    end
  end

  @doc "Who wrote a note last: its Context entry's author for an owner."
  @spec author(Handover.t()) :: String.t()
  def author(%Handover{entry_id: nil, written_by: by}), do: by

  def author(%Handover{entry_id: id, written_by: by}) do
    case Repo.get(Fio.Context.Entry, id) do
      %{author: author} -> author
      nil -> by
    end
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
  def delivered(%Handover{id: id} = h) do
    # The mark and its event commit together; the event is announced after.
    result =
      Repo.transaction(fn ->
        {n, _} =
          from(h in Handover, where: h.id == ^id and is_nil(h.delivered_at))
          |> Repo.update_all(set: [delivered_at: DateTime.utc_now()])

        if n == 1, do: delivered_event(h)
      end)

    case result do
      {:ok, event} when is_map(event) -> Fio.Activity.publish(event)
      _ -> :ok
    end

    :ok
  end

  defp delivered_event(h) do
    case Fio.Activity.record(%{
           "facility" => if(h.scope == "owner", do: "owners", else: "agents"),
           "kind" => "handover_delivered",
           "subject" => "#{h.scope}/#{h.subject}",
           "summary" =>
             "the handover note for #{h.scope} #{h.subject} (epoch #{h.epoch}) reached its fresh session"
         }) do
      {:ok, event} -> event
      {:error, _, message} -> Repo.rollback(message)
    end
  end

  @doc "The opening a fresh session's first prompt gets: brief, then the note."
  @spec opening(String.t(), Handover.t() | nil, String.t(), String.t()) :: String.t()
  def opening(brief, handover, heading, prompt) do
    parts =
      [
        brief != "" && brief,
        handover &&
          "## Handover note (from the previous session, #{author(handover)})\n\n" <>
            String.trim(text(handover))
      ]
      |> Enum.filter(& &1)

    if parts == [],
      do: prompt,
      else: Enum.join(parts, "\n\n") <> "\n\n## #{heading}\n\n" <> prompt
  end
end
