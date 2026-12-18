defmodule Fio.Facility.Tool do
  @moduledoc """
  One tool declaration, built at compile time by `Fio.Facility.tool/2`.

  This struct is the single description of a tool: the MCP endpoint, the
  access policy, the call wrapper and the generated tool reference all read
  it, so none of them can drift from the facility.
  """

  @access_levels [:admin, :scoped, :runner]

  @enforce_keys [:name, :facility, :verb, :module, :fun, :description, :access, :input, :output]
  defstruct [
    :name,
    :facility,
    :verb,
    :module,
    :tool_module,
    :fun,
    :arity,
    :description,
    :access,
    :input,
    :output,
    annotations: %{}
  ]

  @type access :: :admin | :scoped | :runner
  @type t :: %__MODULE__{
          name: String.t(),
          facility: String.t(),
          verb: atom(),
          module: module(),
          tool_module: module() | nil,
          fun: atom(),
          arity: 1 | 2 | nil,
          description: String.t(),
          access: [access()],
          input: map(),
          output: map(),
          annotations: map()
        }

  @doc "The access levels, most to least privileged."
  @spec access_levels() :: [access()]
  def access_levels, do: @access_levels

  @doc false
  @spec new(module(), String.t(), atom(), keyword()) :: t()
  def new(module, facility, verb, opts) do
    unless is_atom(verb) and Regex.match?(~r/^[a-z][a-z0-9_]*$/, Atom.to_string(verb)) do
      raise ArgumentError, "tool verb must be a lower case atom, got: #{inspect(verb)}"
    end

    known = [:description, :access, :input, :output, :fun, :annotations]

    case Keyword.keys(opts) -- known do
      [] -> :ok
      extra -> raise ArgumentError, "unknown tool option(s) #{inspect(extra)} for #{verb}"
    end

    %__MODULE__{
      name: "#{facility}_#{verb}",
      facility: facility,
      verb: verb,
      module: module,
      fun: Keyword.get(opts, :fun, verb),
      description: fetch_description!(opts, verb),
      access: fetch_access!(opts, verb),
      input: object_schema!(Keyword.get(opts, :input, %{}), :input, verb),
      output: object_schema!(Keyword.get(opts, :output, %{}), :output, verb),
      annotations: Keyword.get(opts, :annotations, %{})
    }
  end

  @doc """
  The output schema advertised over MCP: the declared payload plus `ok: true`.
  Errors are `isError` results, which MCP does not check against it.
  """
  @spec advertised_output(t()) :: map()
  def advertised_output(%__MODULE__{output: output}) do
    output
    |> Map.update(
      "properties",
      %{"ok" => %{"const" => true}},
      &Map.put(&1, "ok", %{"const" => true})
    )
    |> Map.update("required", ["ok"], &["ok" | List.delete(&1, "ok")])
  end

  defp fetch_description!(opts, verb) do
    case Keyword.get(opts, :description) do
      d when is_binary(d) and d != "" -> d
      _ -> raise ArgumentError, "tool #{verb} needs a :description"
    end
  end

  defp fetch_access!(opts, verb) do
    access = Keyword.get(opts, :access)

    if is_list(access) and access != [] and Enum.all?(access, &(&1 in @access_levels)) do
      Enum.filter(@access_levels, &(&1 in access))
    else
      raise ArgumentError,
            "tool #{verb} needs :access, a non-empty list of #{inspect(@access_levels)}"
    end
  end

  # A schema may be given whole (`%{"type" => "object", ...}`) or as just its
  # properties map, which then means an object with no required keys.
  defp object_schema!(%{"type" => "object"} = schema, _which, _verb),
    do: Map.put_new(schema, "properties", %{})

  defp object_schema!(%{"type" => _} = _schema, which, verb),
    do: raise(ArgumentError, "tool #{verb} #{which} schema must be an object schema")

  defp object_schema!(props, _which, _verb) when is_map(props),
    do: %{"type" => "object", "properties" => props}

  defp object_schema!(_other, which, verb),
    do: raise(ArgumentError, "tool #{verb} #{which} schema must be a map")
end
