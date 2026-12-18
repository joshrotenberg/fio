defmodule Fio.Nodes do
  @moduledoc """
  The Nodes facility: this node, and later its peers. See "Nodes" in
  `docs/fio2/design.md`. Package A ships `nodes_self` only.
  """

  use Fio.Facility,
    name: "nodes",
    description: "This node, its peers, and delegating across them."

  tool(:self,
    description:
      "This node: its name (the first segment of every record id here), fio version, " <>
        "the facilities it serves, and the access level of the token you called with.",
    access: [:admin, :scoped, :runner],
    annotations: %{"readOnlyHint" => true},
    output: %{
      "type" => "object",
      "properties" => %{
        "name" => %{"type" => "string"},
        "version" => %{"type" => "string"},
        "facilities" => %{"type" => "array", "items" => %{"type" => "string"}},
        "access" => %{"type" => "string", "enum" => ["admin", "scoped", "runner"]}
      },
      "required" => ["name", "version", "facilities", "access"]
    }
  )

  @doc "This node's identity, as plain data."
  @spec self(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def self(_args, caller) do
    {:ok,
     %{
       "name" => Fio.Node.name(),
       "version" => Fio.Node.version(),
       "facilities" => Enum.map(Fio.Facilities.all(), & &1.name),
       "access" => caller["access"]
     }}
  end
end
