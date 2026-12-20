defmodule Fio.Attention.Item do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:id, :string, autogenerate: false}
  schema "attention_items" do
    field :kind, :string
    field :from, :string
    field :question, :string
    field :action, :string
    field :context, :string
    field :options, Fio.Attention.JsonList, default: []
    field :if_unanswered, :string
    field :risk, :string
    field :state, :string
    field :answer, :string
    field :reason, :string
    field :decided_by, :string
    field :at, :utc_datetime_usec
    field :settled_at, :utc_datetime_usec
    field :request_key, :string
    field :source, :string
    field :subject, :string
    field :owner, :string
    field :expected, :string
    field :error, :string
    field :request_hash, :string
  end

  @doc "The item as plain data: the design's Ask or Gate record, with kind."
  def to_data(%__MODULE__{} = i) do
    base = %{
      "id" => Fio.Node.id("attention", i.id),
      "kind" => i.kind,
      "from" => i.from,
      "context" => i.context,
      "if_unanswered" => i.if_unanswered,
      "state" => i.state,
      "decided_by" => i.decided_by,
      "reason" => i.reason,
      "at" => DateTime.to_iso8601(i.at),
      "settled_at" => i.settled_at && DateTime.to_iso8601(i.settled_at),
      "source" => i.source,
      "subject" => i.subject,
      "owner" => i.owner,
      "error" => i.error
    }

    case i.kind do
      "gate" ->
        Map.merge(base, %{"action" => i.action, "risk" => i.risk})

      "alert" ->
        Map.put(base, "message", i.question)

      _ ->
        Map.merge(base, %{"question" => i.question, "options" => i.options, "answer" => i.answer})
    end
  end
end
