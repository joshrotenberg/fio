defmodule Fio.Test.FakeAgentBackend do
  @moduledoc """
  A deterministic gen_agent backend for tests, registered as both `claude`
  and `codex` in config/test.exs. Ported from gen_agent_server's
  `GenAgentServer.FakeBackend`, trimmed.

  Conversations live in a public ETS table keyed by session id, so resuming a
  session restores its history across agent and node restarts. Prompts:

    * `"slow:<ms>"` sleeps before replying
    * `"fail"` ends the turn with an error
    * `"session-slow:<ms>"` reports its session id first, then sleeps
    * anything else replies `"<prompt> | history=<n> | first=<first prompt>"`
  """

  @behaviour GenAgent.Backend
  alias GenAgent.Event

  @impl true
  def options_schema do
    [
      # The options the configured personas use, so they validate here too.
      permission_mode: %{type: :atom, values: [:default, :accept_edits, :plan], sensitive: true},
      sandbox: %{type: :atom, values: [:read_only, :workspace_write], sensitive: true},
      approval_policy: %{type: :atom, values: [:never, :on_request], sensitive: true},
      skip_git_repo_check: %{type: :boolean, sensitive: true},
      allowed_tools: %{type: :list, sensitive: true},
      disallowed_tools: %{type: :list, sensitive: true},
      model: %{type: :string},
      working_dir: %{type: :string, sensitive: true},
      env: %{type: :map, sensitive: true, secret: true},
      # fio's MCP connection (Fio.Agents.Connection), as the real backends name it.
      mcp_config: %{type: :string, sensitive: true},
      binary: %{type: :string, sensitive: true},
      config_overrides: %{type: :list, secret: true}
    ]
  end

  @doc "The table holding conversations by session id. Created by test_helper.exs."
  def table do
    if :ets.whereis(:fio_fake_conversations) == :undefined,
      do: :ets.new(:fio_fake_conversations, [:named_table, :public, :set])

    :fio_fake_conversations
  end

  @impl true
  def start_session(opts), do: {:ok, %{opts: opts, session_id: nil}}

  @impl true
  def resume_session(sid, opts) do
    with {:ok, s} <- start_session(opts), do: {:ok, %{s | session_id: sid}}
  end

  @impl true
  def prompt(session, prompt) do
    sid = session.session_id || "sess-" <> Integer.to_string(System.unique_integer([:positive]))

    history =
      case :ets.lookup(table(), sid) do
        [{_, h}] -> h
        [] -> []
      end

    :ets.insert(table(), {sid, history ++ [prompt]})

    stream =
      Stream.resource(
        fn -> :start end,
        fn
          :start ->
            case prompt do
              "session-slow:" <> ms ->
                {[Event.new(:session, %{session_id: sid})], {:sleep, String.to_integer(ms)}}

              _ ->
                {first_reply(session, prompt, sid, history), :done}
            end

          {:sleep, ms} ->
            Process.sleep(ms)
            {reply(prompt, sid, history), :done}

          :done ->
            {:halt, :done}
        end,
        fn _ -> :ok end
      )

    {:ok, stream, session}
  end

  # A worker or owner calling fio's MCP endpoint with the connection it was
  # launched with (its mcp_config file), as a real session would:
  #   "fio-call:<tool> <json args>"  calls a tool
  #   "fio-report:<state>"           reports on its task with the task id
  #                                  and report key from its own prompt
  defp first_reply(session, prompt, sid, history) do
    if fio_call?(prompt),
      do: fio_reply(session, prompt, sid),
      else: reply(prompt, sid, history)
  end

  # The instruction may follow a brief fio put first: find its line.
  defp fio_call?(prompt), do: fio_line(prompt) != nil

  defp fio_line(prompt) do
    prompt
    |> String.split("\n")
    |> Enum.find(
      &(String.starts_with?(&1, "fio-call:") or String.starts_with?(&1, "fio-report:"))
    )
  end

  defp fio_reply(session, prompt, sid) do
    {tool, args} =
      case fio_line(prompt) do
        "fio-call:" <> rest ->
          [tool, json] = String.split(rest, " ", parts: 2)
          {tool, JSON.decode!(json)}

        "fio-report:" <> state ->
          [_, task] = Regex.run(~r/This work is task (task_[0-9a-f]+)/, prompt)
          [_, key] = Regex.run(~r/report_key "([^"]+)"/, prompt)
          {"task_update", %{"task_id" => task, "report_key" => key, "state" => state}}
      end

    # The server entry's own URL and token: a wrong one fails here.
    text =
      case mcp_server(session.opts) do
        nil ->
          "no fio connection"

        {url, token, context_key} ->
          %URI{scheme: "http", host: host, port: port, path: path} = URI.parse(url)
          host = if String.contains?(host, ":"), do: "[#{host}]", else: host
          headers = [{"host", "#{host}:#{port}"}, {"authorization", "Bearer " <> token}]

          headers =
            if context_key, do: headers ++ [{"x-fio-context-key", context_key}], else: headers

          params = %{"name" => tool, "arguments" => args}

          Fio.MCPCase.rpc("tools/call", params, headers: headers, path: path)
          |> Map.fetch!(:resp_body)
      end

    [
      Event.new(:text, %{text: text}),
      Event.new(:result, %{text: text, session_id: sid})
    ]
  end

  # Either connection shape fio configures: an mcp_config file (as Claude
  # takes it) or config_overrides plus a token in env (as Codex takes it).
  defp mcp_server(opts) do
    from_file(opts) || from_overrides(opts)
  end

  defp from_file(opts) do
    with path when is_binary(path) <- opt(opts, :mcp_config),
         {:ok, body} <- File.read(path),
         %{"mcpServers" => %{"fio" => %{"url" => url, "headers" => headers}}} <-
           JSON.decode!(body),
         %{"Authorization" => "Bearer " <> token} <- headers do
      {url, token, headers["x-fio-context-key"]}
    else
      _ -> nil
    end
  end

  defp from_overrides(opts) do
    overrides = opt(opts, :config_overrides) || []
    env = Map.new(opt(opts, :env) || %{}, fn {k, v} -> {to_string(k), v} end)

    with [_, url] <-
           Enum.find_value(overrides, &Regex.run(~r/^mcp_servers\.fio\.url="(.+)"$/, &1)),
         [_, var] <-
           Enum.find_value(
             overrides,
             &Regex.run(~r/^mcp_servers\.fio\.bearer_token_env_var="(.+)"$/, &1)
           ),
         token when is_binary(token) <- env[var] do
      # The launcher would read the key file into the header's env var.
      key =
        with path when is_binary(path) <- env["FIO_CONTEXT_KEY_FILE"],
             {:ok, k} <- File.read(path),
             do: k,
             else: (_ -> nil)

      {url, token, key}
    else
      _ -> nil
    end
  end

  defp opt(opts, key) when is_map(opts), do: opts[key] || opts[Atom.to_string(key)]
  defp opt(opts, key) when is_list(opts), do: Keyword.get(opts, key)

  defp reply(prompt, sid, history) do
    # The instruction may follow a brief or a handover note fio put first.
    case Enum.find(String.split(prompt, "\n"), &String.starts_with?(&1, "slow:")) do
      "slow:" <> ms -> Process.sleep(String.to_integer(String.trim(ms)))
      nil -> :ok
    end

    text = "#{prompt} | history=#{length(history)} | first=#{List.first(history) || "-"}"

    terminal =
      if prompt == "fail",
        do: Event.new(:error, %{reason: :fake_failure}),
        else: Event.new(:result, %{text: text, session_id: sid})

    [
      Event.new(:text, %{text: text}),
      Event.new(:usage, %{input_tokens: 1, output_tokens: 2}),
      terminal
    ]
  end

  @impl true
  def update_session(session, %{session_id: sid}) when is_binary(sid),
    do: %{session | session_id: sid}

  def update_session(session, _), do: session

  @impl true
  def reset_session(session), do: {:ok, %{session | session_id: nil}}

  @impl true
  def terminate_session(_), do: :ok
end
