defmodule Fio.Policy.Decision do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:subject, :string, autogenerate: false}
  schema "policy_decisions" do
    field :task_id, :string
    field :hook, :string
    field :role, :string
    field :rule, :string
    field :persona, :string
    field :provider, :string
    field :reason, :string
    field :inserted_at, :utc_datetime_usec
  end

  def to_data(%__MODULE__{} = d) do
    %{
      "subject" => d.task_id,
      "hook" => d.hook,
      "role" => d.role,
      "rule" => d.rule,
      "persona" => d.persona,
      "provider" => d.provider,
      "reason" => d.reason,
      "at" => DateTime.to_iso8601(d.inserted_at)
    }
  end
end
