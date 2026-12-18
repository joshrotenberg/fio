defmodule Fio.ToolReferenceTest do
  use ExUnit.Case, async: true

  alias Fio.Test.Sample
  alias Fio.ToolReference

  test "renders every tool with its access, schemas and the facility's error codes" do
    md =
      ToolReference.render([Fio.Nodes.__fio_facility__(), Sample.__fio_facility__()])

    assert md =~ "| [`nodes_self`](#nodes_self) | admin, scoped, runner |"
    assert md =~ "| [`sample_admin_only`](#sample_admin_only) | admin |"
    assert md =~ "### sample_echo"
    assert md =~ "Error codes: `not_found`, `invalid_input`, `forbidden`, `internal`"
    assert md =~ ~s("required": [\n    "text"\n  ])
  end

  test "is deterministic" do
    facilities = [Fio.Nodes.__fio_facility__(), Sample.__fio_facility__()]
    assert ToolReference.render(facilities) == ToolReference.render(facilities)
  end
end
