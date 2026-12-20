defmodule Fio.Policy.Rule do
  @moduledoc false
  use Ecto.Schema

  import Ecto.Changeset

  @scopes ~w(node owner)
  @kinds ~w(instruction mechanical)
  @hooks ~w(agent_start task_start session_rotate)

  @primary_key {:id, :string, autogenerate: false}
  schema "policy_rules" do
    field :scope, :string
    field :scope_id, :string
    field :kind, :string
    field :hook, :string
    field :text, :string
    field :effect, :map
    field :enabled, :boolean, default: true
    field :source, :string
    field :revision, :integer, default: 1
    field :updated_at, :utc_datetime_usec
  end

  def scopes, do: @scopes
  def kinds, do: @kinds
  def hooks, do: @hooks

  def changeset(rule, attrs) do
    rule
    |> cast(attrs, [:scope, :scope_id, :kind, :hook, :text, :effect, :enabled, :source])
    |> validate_required([:scope, :kind, :hook, :source])
    |> validate_inclusion(:scope, @scopes)
    |> validate_inclusion(:kind, @kinds)
    |> validate_inclusion(:hook, @hooks)
    |> validate_length(:source, min: 1, max: 500)
    |> validate_length(:text, max: 20_000)
    |> validate_scope_id()
    |> validate_body()
    |> put_change(:updated_at, DateTime.utc_now())
  end

  defp validate_scope_id(changeset) do
    case {get_field(changeset, :scope), get_field(changeset, :scope_id)} do
      {"node", nil} -> changeset
      {"node", _} -> add_error(changeset, :scope_id, "must be empty for the node scope")
      {"owner", id} when is_binary(id) and id != "" -> changeset
      {"owner", _} -> add_error(changeset, :scope_id, "must name the owner")
      _ -> changeset
    end
  end

  defp validate_body(changeset) do
    case get_field(changeset, :kind) do
      "instruction" -> validate_required(changeset, [:text])
      "mechanical" -> validate_required(changeset, [:effect])
      _ -> changeset
    end
  end

  def to_data(%__MODULE__{} = r) do
    %{
      "id" => r.id,
      "scope" => r.scope,
      "scope_id" => r.scope_id,
      "kind" => r.kind,
      "hook" => r.hook,
      "text" => r.text,
      "effect" => r.effect,
      "enabled" => r.enabled,
      "source" => r.source,
      "revision" => r.revision,
      "override" => r.scope != "node",
      "at" => r.updated_at && DateTime.to_iso8601(r.updated_at)
    }
  end
end
