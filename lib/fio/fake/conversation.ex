defmodule Fio.Fake.Conversation do
  @moduledoc """
  Stand-in for `Fio.Conversation` (stage two): `list/1` is
  `conversation_list` and `post/1` is `conversation_post`. Records are
  Message as in design.md. The fake leader does not reply.
  """

  alias Fio.Fake
  alias Fio.Fake.Store

  @doc "Subscribes to `{:conversation, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Fake.subscribe("conversation")

  @doc "`conversation_list`: the leader thread's messages, oldest first."
  @spec list(map()) :: {:ok, map()}
  def list(_args), do: {:ok, %{"messages" => Enum.sort_by(Store.get(:conversation), & &1["at"])}}

  @doc "`conversation_post`: adds a message from `from` (default `you`) and broadcasts."
  @spec post(map()) :: {:ok, map()} | {:error, :invalid_input, String.t()}
  def post(%{"text" => text} = args) when is_binary(text) do
    case String.trim(text) do
      "" ->
        {:error, :invalid_input, "text is empty"}

      text ->
        message = %{
          "id" => Store.id("message"),
          "thread" => "#{Fio.Node.name()}/thread/leader",
          "from" => args["from"] || "you",
          "text" => text,
          "at" => Store.ago(0),
          "refs" => []
        }

        Store.update(:conversation, &(&1 ++ [message]))
        Fake.broadcast(:conversation, %{"change" => "posted", "id" => message["id"]})
        {:ok, %{"message" => message}}
    end
  end

  def post(_args), do: {:error, :invalid_input, "text is required"}
end
