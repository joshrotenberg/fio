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
