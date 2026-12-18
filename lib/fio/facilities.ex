defmodule Fio.Facilities do
  @moduledoc """
  The facilities this node serves, from `config :fio, :facilities`, and their
  tool declarations.
  """

  alias Fio.Facility.Tool

  @doc "The facility modules, in configuration order."
  @spec modules() :: [module()]
  def modules, do: Application.get_env(:fio, :facilities, [])

  @doc "Each facility's declaration: name, description, errors and tools."
  @spec all() :: [map()]
  def all, do: Enum.map(modules(), & &1.__fio_facility__())

  @doc "Every declared tool, across facilities, sorted by name."
  @spec tools() :: [Tool.t()]
  def tools do
    tools = Enum.flat_map(all(), & &1.tools)

    case tools |> Enum.frequencies_by(& &1.name) |> Enum.filter(fn {_, n} -> n > 1 end) do
      [] -> Enum.sort_by(tools, & &1.name)
      dups -> raise ArgumentError, "tool names declared twice: #{inspect(Keyword.keys(dups))}"
    end
  end

  @doc "A tool by name."
  @spec tool(String.t()) :: {:ok, Tool.t()} | :error
  def tool(name) do
    case Enum.find(tools(), &(&1.name == name)) do
      nil -> :error
      tool -> {:ok, tool}
    end
  end
end
