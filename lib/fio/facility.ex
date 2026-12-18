defmodule Fio.Facility do
  @moduledoc """
  The facility template: declare a tool next to the function it calls.

      defmodule Fio.Notes do
        use Fio.Facility,
          name: "notes",
          description: "Short notes, for the example.",
          errors: [:not_found]

        tool :get,
          description: "One note by id.",
          access: [:admin, :scoped],
          input: %{
            "type" => "object",
            "properties" => %{"id" => %{"type" => "string"}},
            "required" => ["id"]
          },
          output: %{"id" => %{"type" => "string"}, "text" => %{"type" => "string"}}

        def get(%{"id" => id}) do
          case lookup(id) do
            nil -> {:error, :not_found, "no note \#{id}"}
            text -> {:ok, %{"id" => id, "text" => text}}
          end
        end
      end

  That module is the whole facility. Listing it under `config :fio, :facilities`
  serves `notes_get` over MCP to admin and scoped callers, in the generated tool
  reference, with the shared result and error shapes. No MCP code is written.

  ## The declaration

  `tool verb, opts` declares the tool `<facility>_<verb>`, which calls the
  public function `verb` (or `fun:`) of the same module:

    * `:description` (required) - shown to agents choosing a tool.
    * `:access` (required) - which of `:admin`, `:scoped` and `:runner` may
      call it. Other callers do not see it in `tools/list`.
    * `:input` - JSON Schema for the arguments: a whole object schema, or just
      its properties map (then nothing is required). Default: no arguments.
    * `:output` - JSON Schema for the success payload, in the same two forms.
      `ok: true` is added by the template.
    * `:fun` - the function to call, when it is not named after the verb.
    * `:annotations` - MCP tool annotations, such as `%{"readOnlyHint" => true}`.

  ## The function

  It takes the arguments as a map with string keys, and optionally the caller
  as a second argument (`%{"access" => "admin", "principal" => "..."}`). It
  returns plain data:

    * `{:ok, map}` - the payload, checked against `:output`. The caller gets
      `{"ok": true, ...payload}`.
    * `{:error, code, message}` - `code` is one of the facility's `:errors`
      or a common code (`#{inspect(~w(invalid_input forbidden internal))}`).
      The caller gets `{"ok": false, "error": {"code": ..., "message": ...}}`.

  Anything else, or an exception, becomes an `internal` error. See
  `Fio.Facility.Call` for where these rules are enforced.
  """

  alias Fio.Facility.Tool

  @common_errors ~w(invalid_input forbidden internal)

  @typedoc "What a facility function returns."
  @type result :: {:ok, map()} | {:error, atom() | String.t(), String.t()}

  @typedoc "The caller passed to a facility function of arity 2."
  @type caller :: %{String.t() => String.t()}

  @doc "Error codes every facility may return."
  @spec common_errors() :: [String.t()]
  def common_errors, do: @common_errors

  defmacro __using__(opts) do
    name = Keyword.fetch!(opts, :name)
    errors = Keyword.get(opts, :errors, [])
    description = Keyword.get(opts, :description, "")

    quote do
      unless is_binary(unquote(name)) and Regex.match?(~r/^[a-z][a-z0-9]*$/, unquote(name)) do
        raise ArgumentError, "facility name must be lower case letters and digits"
      end

      @fio_facility_name unquote(name)
      @fio_facility_description unquote(description)
      @fio_facility_errors Enum.map(unquote(errors), &to_string/1)
      Module.register_attribute(__MODULE__, :fio_tools, accumulate: true)
      import Fio.Facility, only: [tool: 2]
      @before_compile Fio.Facility
    end
  end

  @doc "Declares a tool. See the module documentation."
  defmacro tool(verb, opts) do
    quote bind_quoted: [verb: verb, opts: opts] do
      @fio_tools Tool.new(__MODULE__, @fio_facility_name, verb, opts)
    end
  end

  defmacro __before_compile__(env) do
    tools =
      env.module
      |> Module.get_attribute(:fio_tools)
      |> Enum.reverse()
      |> Enum.map(&resolve(&1, env))

    duplicates = tools |> Enum.frequencies_by(& &1.name) |> Enum.filter(fn {_, n} -> n > 1 end)

    if duplicates != [] do
      raise CompileError,
        file: env.file,
        description: "tool declared twice: #{inspect(Enum.map(duplicates, &elem(&1, 0)))}"
    end

    tool_modules = Enum.map(tools, &tool_module_ast/1)

    quote do
      @doc false
      def __fio_facility__ do
        %{
          name: @fio_facility_name,
          description: @fio_facility_description,
          errors: @fio_facility_errors ++ Fio.Facility.common_errors(),
          tools: unquote(Macro.escape(tools))
        }
      end

      unquote_splicing(tool_modules)
    end
  end

  defp resolve(%Tool{} = tool, env) do
    arity =
      cond do
        Module.defines?(env.module, {tool.fun, 2}, :def) ->
          2

        Module.defines?(env.module, {tool.fun, 1}, :def) ->
          1

        true ->
          raise CompileError,
            file: env.file,
            description:
              "tool #{tool.name} calls #{inspect(env.module)}.#{tool.fun}/1 or /2, which is not defined"
      end

    camel = tool.verb |> Atom.to_string() |> Macro.camelize()
    %{tool | arity: arity, tool_module: Module.concat([env.module, MCPTools, camel])}
  end

  # One Snodo.Tool module per declaration; see Fio.Facility.ToolModule.
  defp tool_module_ast(%Tool{} = tool) do
    quote do
      defmodule unquote(tool.tool_module) do
        @moduledoc false
        use Fio.Facility.ToolModule, tool: unquote(Macro.escape(tool))
      end
    end
  end
end
