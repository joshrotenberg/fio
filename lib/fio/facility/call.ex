defmodule Fio.Facility.Call do
  @moduledoc """
  The one place a tool call is checked, run and shaped.

  Every MCP tool call goes through `run/3`:

    1. The caller's access level must be one the tool lists. (The MCP policy
       also hides the tool from `tools/list` for other levels.)
    2. The facility function runs with plain data.
    3. Its return is shaped. Success is `{"ok": true, ...}` as structured
       content, after the payload is checked against the declared output
       schema. Failure is `{"ok": false, "error": {"code", "message"}}` as an
       `isError` result whose text is that JSON (MCP checks no schema on
       errors and snodo sends no structured content with them), with `code`
       checked against the facility's declared list.
    4. One `tool_call` event is appended to Activity (in the database before
       the call returns) and a `[:fio, :tool, :call]` telemetry event is
       emitted.

  Unexpected failures (an exception, an undeclared code, a payload that is
  not plain data or breaks its schema) become `internal` with a fixed public
  message; the detail goes to the node's log only.

  Arguments are checked against the input schema here (`invalid_input`). One
  exception to the shape: a call that misses a `required` key is refused by
  snodo before it reaches here, as an `isError` result with a plain text
  message.
  """

  require Logger

  alias Fio.Facility.Tool
  alias Snodo.Result
  alias Snodo.Schema.Validator.Basic, as: Validator

  @internal_message "internal error; the node's log has the details"

  @doc "True when `access` (an atom or its string) may call `tool`."
  @spec allowed?(Tool.t(), term()) :: boolean()
  def allowed?(%Tool{access: levels}, access) when is_atom(access), do: access in levels

  def allowed?(%Tool{access: levels}, access) when is_binary(access),
    do: Enum.any?(levels, &(Atom.to_string(&1) == access))

  def allowed?(_tool, _access), do: false

  @doc "The caller as plain data, from the transport's auth assign."
  @spec caller(map() | nil) :: Fio.Facility.caller()
  def caller(%{auth: %{access: access} = auth}) when is_atom(access) do
    caller = %{"access" => Atom.to_string(access), "principal" => to_string(auth[:principal])}

    case auth[:context_key_hash] do
      hash when is_binary(hash) -> Map.put(caller, "context_key_hash", hash)
      _ -> caller
    end
  end

  def caller(_ctx), do: %{"access" => "none", "principal" => ""}

  @doc false
  @spec run(Tool.t(), map(), map()) :: {:ok, Result.t()}
  def run(%Tool{} = tool, args, ctx) do
    caller = caller(ctx)
    start = System.monotonic_time()
    payload = payload(tool, args, caller)
    ok? = payload["ok"] == true
    code = if ok?, do: nil, else: payload["error"]["code"]
    record(tool, caller, code)

    :telemetry.execute(
      [:fio, :tool, :call],
      %{duration: System.monotonic_time() - start},
      %{
        tool: tool.name,
        facility: tool.facility,
        access: caller["access"],
        principal: caller["principal"],
        ok: ok?,
        code: code
      }
    )

    result =
      if ok?,
        do: Result.structured(payload),
        else: Result.error(Jason.encode!(payload))

    {:ok, result}
  end

  # Reading Activity writes no event of its own, so a reader's cursor can
  # reach the end of the log.
  defp record(%Tool{facility: "activity"}, _caller, _code), do: :ok

  # A failed append is logged and never fails the tool call it describes.
  defp record(tool, caller, code) do
    summary = "#{tool.name} by #{who(caller)}: #{code || "ok"}"

    case Fio.Activity.append(%{
           facility: tool.facility,
           kind: "tool_call",
           subject: tool.name,
           summary: summary
         }) do
      {:ok, _} -> :ok
      other -> Logger.error("activity append failed for #{tool.name}: #{inspect(other)}")
    end
  rescue
    e -> Logger.error("activity append raised for #{tool.name}: #{Exception.message(e)}")
  end

  @doc """
  Runs a facility function as a tool call would and returns the shaped
  payload as plain data: `%{"ok" => true, ...}` or the error shape. Always
  JSON-encodable. Used by `run/3`, and by in-process callers and tests.
  """
  @spec payload(Tool.t(), map(), Fio.Facility.caller()) :: map()
  def payload(%Tool{} = tool, args, caller) do
    outcome =
      cond do
        not allowed?(tool, caller["access"]) ->
          {:error, "forbidden", "#{tool.name} is not available with #{caller["access"]} access"}

        problem = input_problem(tool, args) ->
          {:error, "invalid_input", problem}

        true ->
          invoke(tool, args, caller)
      end

    case normalize(tool, outcome) do
      {:ok, map} -> map
      {:error, code, message} -> error_payload(code, message)
    end
  rescue
    e ->
      log(tool, "failed while shaping its result", Exception.format(:error, e, __STACKTRACE__))
      error_payload("internal", @internal_message)
  end

  defp input_problem(tool, args) do
    case Validator.validate(args, tool.input) do
      :ok -> nil
      {:error, %{path: path, message: msg}} -> Enum.join(["arguments" | path], ".") <> ": " <> msg
      {:error, _} -> "arguments do not match the input schema"
    end
  end

  defp invoke(%Tool{module: module, fun: fun, arity: arity} = tool, args, caller) do
    argv = if arity == 2, do: [args, caller], else: [args]
    apply(module, fun, argv)
  rescue
    e ->
      log(tool, "raised", Exception.format(:error, e, __STACKTRACE__))
      {:error, "internal", @internal_message}
  end

  # Returns {:ok, payload_with_ok} | {:error, code, message}.
  defp normalize(tool, {:ok, payload}) when is_map(payload) do
    with {:ok, map} <- to_json(payload),
         :ok <- Validator.validate(map, tool.output) do
      {:ok, Map.put(map, "ok", true)}
    else
      :error ->
        log(tool, "returned a payload that is not plain data", inspect(payload, limit: 20))
        {:error, "internal", @internal_message}

      {:error, reason} ->
        log(tool, "broke its output schema", inspect(reason))
        {:error, "internal", @internal_message}
    end
  end

  defp normalize(tool, {:error, code, message})
       when (is_atom(code) or is_binary(code)) and is_binary(message) do
    code = to_string(code)

    cond do
      code not in tool.module.__fio_facility__().errors ->
        log(tool, "returned undeclared error code #{inspect(code)}", "")
        {:error, "internal", @internal_message}

      not String.valid?(message) ->
        log(tool, "returned an error message that is not UTF-8", "")
        {:error, code, "(message was not valid UTF-8)"}

      true ->
        {:error, code, message}
    end
  end

  defp normalize(tool, other) do
    log(tool, "returned an invalid result", inspect(other, limit: 20))
    {:error, "internal", @internal_message}
  end

  defp error_payload(code, message),
    do: %{"ok" => false, "error" => %{"code" => code, "message" => message}}

  # Plain data only: string or atom keys, JSON values. A round trip through
  # Jason gives string keys and refuses anything else.
  defp to_json(payload) do
    case Jason.encode(payload) do
      {:ok, json} -> {:ok, Jason.decode!(json)}
      {:error, _} -> :error
    end
  rescue
    _ -> :error
  end

  defp log(tool, what, detail),
    do: Logger.error("tool #{tool.name} #{what}#{if detail != "", do: ": " <> detail, else: ""}")

  # A named principal shows as "scoped cars"; level tokens as the level.
  defp who(%{"access" => access, "principal" => p}) when is_binary(p) and p not in ["", access],
    do: "#{access} #{p}"

  defp who(caller), do: to_string(caller["access"])
end
