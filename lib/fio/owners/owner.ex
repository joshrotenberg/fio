defmodule Fio.Owners.Owner do
  @moduledoc false
  use Ecto.Schema

  import Ecto.Changeset

  @kinds ~w(repo project topic)
  @states ~w(active paused retired)
  @name_format ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

  @primary_key {:name, :string, autogenerate: false}
  schema "owners" do
    field :kind, :string
    field :subject, :string
    field :checkouts, {:array, :string}, default: []
    field :persona, :string
    field :agent, :string
    field :state, :string, default: "active"
    field :epoch, :integer, default: 1
    timestamps(type: :utc_datetime_usec)
  end

  def kinds, do: @kinds

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:name, :kind, :subject, :checkouts, :persona])
    |> validate_required([:name, :kind, :subject, :persona])
    |> validate_length(:name, max: 42)
    # "leader" stands for no owner in task records and labels.
    |> validate_exclusion(:name, ["leader"])
    |> validate_format(:name, @name_format,
      message: "must be lower case letters, digits and inner dashes"
    )
    |> validate_common()
    |> then(&put_change(&1, :agent, "owner-" <> (get_field(&1, :name) || "")))
    |> put_change(:state, "active")
    |> unique_constraint(:name, name: "owners_pkey", message: "already exists")
  end

  def update_changeset(owner, attrs) do
    owner
    |> cast(attrs, [:kind, :subject, :checkouts, :persona])
    |> validate_required([:kind, :subject, :persona])
    |> validate_common()
  end

  def state_changeset(owner, state) when state in @states, do: change(owner, state: state)

  defp validate_common(changeset) do
    changeset
    |> validate_inclusion(:kind, @kinds)
    |> validate_length(:subject, min: 1, max: 512)
    |> validate_length(:persona, min: 1, max: 128)
    |> validate_change(:checkouts, fn :checkouts, list ->
      if Enum.all?(list, &(is_binary(&1) and &1 != "")),
        do: [],
        else: [checkouts: "must be non-empty strings"]
    end)
  end

  def to_data(%__MODULE__{} = o) do
    %{
      "id" => Fio.Node.id("owner", o.name),
      "name" => o.name,
      "kind" => o.kind,
      "subject" => o.subject,
      "checkouts" => o.checkouts,
      "persona" => o.persona,
      "agent" => o.agent,
      "state" => o.state,
      "epoch" => o.epoch,
      "node" => Fio.Node.name()
    }
  end
end
