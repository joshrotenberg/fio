defmodule Fio.Facility.ToolModule do
  @moduledoc """
  The body of each generated `Snodo.Tool` module. It reads everything from
  the declaration and forwards calls to `Fio.Facility.Call`, which owns
  access, shapes and errors.
  """

  defmacro __using__(opts) do
    quote bind_quoted: [tool: opts[:tool]] do
      @behaviour Snodo.Tool
      @tool tool

      alias Fio.Facility.{Call, Tool}

      @impl true
      def name, do: @tool.name
      @impl true
      def title, do: nil
      @impl true
      def description, do: @tool.description
      @impl true
      def input_schema, do: @tool.input
      @impl true
      def output_schema, do: Tool.advertised_output(@tool)
      @impl true
      def annotations, do: @tool.annotations
      @impl true
      def icons, do: []
      @impl true
      def metadata, do: %{}
      @impl true
      def call(args, ctx), do: Call.run(@tool, args, ctx)
    end
  end
end
