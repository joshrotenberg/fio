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
    # Single underscores only, so each verb maps to one generated module.
    unless is_atom(verb) and
             Regex.match?(~r/\A[a-z][a-z0-9]*(?:_[a-z0-9]+)*\z/, Atom.to_string(verb)) do
      raise ArgumentError,
            "tool verb must be lower case words joined by single underscores, got: #{inspect(verb)}"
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
      input: opts |> Keyword.get(:input, %{}) |> object_schema!(:input, verb) |> supported!(verb),
      output:
        opts
        |> Keyword.get(:output, %{})
        |> object_schema!(:output, verb)
        |> supported!(verb)
        |> no_ok!(verb),
      annotations: Keyword.get(opts, :annotations, %{})
    }
  end

  @doc """
  The output schema advertised over MCP: the declared payload plus `ok: true`.
  Errors are `isError` results, which MCP does not check against it. Count
  limits on properties are widened by one for `ok`.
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
    |> bump("maxProperties")
    |> bump("minProperties")
  end

  defp bump(schema, key) do
    case schema do
      %{^key => n} when is_integer(n) -> Map.put(schema, key, n + 1)
      _ -> schema
    end
  end

  # Keywords the installed validator (snodo's Basic) enforces, plus pure
  # annotations. Anything else would be advertised but not enforced.
  @enforced ~w(type properties required additionalProperties items enum const
               minLength maxLength pattern minimum maximum exclusiveMinimum
               exclusiveMaximum minItems maxItems uniqueItems minProperties maxProperties)
  @annotations ~w(description title default examples $comment)

  @doc false
  def supported!(schema, verb) do
    check_keywords!(schema, verb, ["#"])
    schema
  end

  defp check_keywords!(schema, verb, path) when is_map(schema),
    do: Enum.each(schema, &check_keyword!(&1, verb, path))

  defp check_keywords!(_other, _verb, _path), do: :ok

  defp check_keyword!({key, _value}, verb, path)
       when key not in @enforced and key not in @annotations do
    raise ArgumentError,
          "tool #{verb}: schema keyword #{inspect(key)} at #{Enum.join(path, "/")} " <>
            "is not enforced by the validator; use #{Enum.join(@enforced, ", ")}"
  end

  defp check_keyword!({"properties", props}, verb, path) when is_map(props),
    do:
      Enum.each(props, fn {name, sub} ->
        check_keywords!(sub, verb, path ++ ["properties", name])
      end)

  defp check_keyword!({key, sub}, verb, path) when key in ["items", "additionalProperties"],
    do: check_keywords!(sub, verb, path ++ [key])

  defp check_keyword!(_pair, _verb, _path), do: :ok

  defp no_ok!(%{"properties" => %{"ok" => _}}, verb),
    do:
      raise(
        ArgumentError,
        "tool #{verb}: \"ok\" is reserved in output schemas; the template adds it"
      )

  defp no_ok!(schema, _verb), do: schema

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
