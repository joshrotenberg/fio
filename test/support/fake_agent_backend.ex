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
      model: %{type: :string},
      working_dir: %{type: :string, sensitive: true},
      env: %{type: :map, sensitive: true, secret: true},
      # fio's MCP connection (Fio.Agents.Connection), as the real backends name it.
      mcp_config: %{type: :string, sensitive: true},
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

              "fio-" <> _ ->
                {fio_reply(session, prompt, sid), :done}

              _ ->
                {reply(prompt, sid, history), :done}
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
  defp fio_reply(session, prompt, sid) do
    {tool, args} =
      case prompt do
        "fio-call:" <> rest ->
          [tool, json] = String.split(rest, " ", parts: 2)
          {tool, JSON.decode!(json)}

        "fio-report:" <> rest ->
          [state | _] = String.split(rest, "\n", parts: 2)
          [_, task] = Regex.run(~r/This work is task (task_[0-9a-f]+)/, prompt)
          [_, key] = Regex.run(~r/report_key "([^"]+)"/, prompt)
          {"task_update", %{"task_id" => task, "report_key" => key, "state" => state}}
      end

    # The server entry's own URL and token: a wrong one fails here.
    text =
      case mcp_server(session.opts) do
        nil ->
          "no fio connection"

        {url, token} ->
          %URI{scheme: "http", host: host, port: port, path: path} = URI.parse(url)
          host = if String.contains?(host, ":"), do: "[#{host}]", else: host
          headers = [{"host", "#{host}:#{port}"}, {"authorization", "Bearer " <> token}]
          params = %{"name" => tool, "arguments" => args}

          Fio.MCPCase.rpc("tools/call", params, headers: headers, path: path)
          |> Map.fetch!(:resp_body)
      end

    [
      Event.new(:text, %{text: text}),
      Event.new(:result, %{text: text, session_id: sid})
    ]
  end

  defp mcp_server(opts) do
    with path when is_binary(path) <- opts[:mcp_config] || opts["mcp_config"],
         {:ok, body} <- File.read(path),
         %{"mcpServers" => %{"fio" => %{"url" => url, "headers" => headers}}} <-
           JSON.decode!(body),
         %{"Authorization" => "Bearer " <> token} <- headers do
      {url, token}
    else
      _ -> nil
    end
  end

  defp reply(prompt, sid, history) do
    case prompt do
      "slow:" <> ms -> Process.sleep(String.to_integer(ms))
      _ -> :ok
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
