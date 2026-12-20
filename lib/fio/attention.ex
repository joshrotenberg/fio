defmodule Fio.Attention do
  @moduledoc """
  The Attention facility: everything waiting on Josh, in one list
  (design.md, Attention).

  Records are Ask (a question, with options or free text) and Gate (an
  action waiting for approval). `kind` is an open string, so a third kind
  (Suggestions) can join; the list orders open items per kind, questions
  before approvals, oldest first within each.

  Admins raise, list and settle anything. An owner, identified by its
  session's context key on the scoped token, raises items as
  `owner/<name>` and lists only its own, settled ones included, so it can
  read the outcome also after it rotates. Only admins settle items; the
  leader answering on Josh's word is Policy, not something this server
  checks. An owner can never settle an item, so it cannot answer what it
  raised itself.

  Every raise and settle is an Activity event and a `{:attention, change}`
  broadcast on topic `"attention"`.
  """

  use Fio.Facility,
    name: "attention",
    description: "What is waiting on you: questions to answer and actions to approve.",
    errors: [:not_found, :conflict]

  import Ecto.Query, only: [from: 2]

  alias Fio.Attention.Item
  alias Fio.Context.Keys
  alias Fio.Repo

  @max_text 4_096
  @max_options 10
  @settled ~w(answered dismissed approved rejected)

  # Open items sort by kind first: questions, then approvals, then any other
  # kind, oldest first within each.
  @kind_rank %{"ask" => 0, "gate" => 1}

  @item %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "kind" => %{"type" => "string", "description" => "ask or gate"},
      "from" => %{"type" => "string", "description" => "owner/<name> or admin"},
      "question" => %{"type" => "string"},
      "options" => %{"type" => "array", "items" => %{"type" => "string"}},
      "answer" => %{"type" => ["string", "null"]},
      "action" => %{"type" => "string"},
      "risk" => %{"type" => ["string", "null"]},
      "context" => %{"type" => ["string", "null"]},
      "if_unanswered" => %{"type" => ["string", "null"]},
      "state" => %{"type" => "string"},
      "decided_by" => %{"type" => ["string", "null"]},
      "reason" => %{"type" => ["string", "null"]},
      "at" => %{"type" => "string"},
      "settled_at" => %{"type" => ["string", "null"]}
    },
    "required" => ~w(id kind from state at)
  }

  @one %{
    "type" => "object",
    "properties" => %{"item" => @item},
    "required" => ["item"]
  }

  @id_arg %{"id" => %{"type" => "string", "description" => "The item's id."}}

  tool(:list,
    description:
      "Items waiting on Josh. state open (default): questions before approvals, oldest " <>
        "first. settled: answered, dismissed, approved and rejected items, newest settled " <>
        "first. all: both. Owners see only their own items.",
    access: [:admin, :scoped],
    annotations: %{"readOnlyHint" => true},
    input: %{
      "state" => %{"type" => "string", "enum" => ~w(open settled all)},
      "kind" => %{"type" => "string"},
      "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 200}
    },
    output: %{
      "type" => "object",
      "properties" => %{"items" => %{"type" => "array", "items" => @item}},
      "required" => ["items"]
    }
  )

  tool(:ask,
    description:
      "Raise an item for Josh. kind ask (default): a question, with options (the first is " <>
        "the recommended one) or none for a free-text answer. kind gate: an action that " <>
        "waits for approval, with its risk. context is what it is about; if_unanswered " <>
        "says what happens if nobody answers. The item is from the caller.",
    access: [:admin, :scoped],
    input: %{
      "type" => "object",
      "properties" => %{
        "kind" => %{"type" => "string", "enum" => ~w(ask gate)},
        "question" => %{"type" => "string", "description" => "For an ask."},
        "options" => %{
          "type" => "array",
          "items" => %{"type" => "string"},
          "maxItems" => @max_options,
          "description" => "For an ask; the first is the recommended one."
        },
        "action" => %{"type" => "string", "description" => "For a gate."},
        "risk" => %{"type" => "string", "description" => "For a gate."},
        "context" => %{"type" => "string"},
        "if_unanswered" => %{"type" => "string"}
      }
    },
    output: @one
  )

  tool(:answer,
    description: "Answer an open ask: one of its options, or text when it has none. Admin only.",
    access: [:admin],
    input: %{
      "type" => "object",
      "properties" => Map.merge(@id_arg, %{"answer" => %{"type" => "string"}}),
      "required" => ["id", "answer"]
    },
    output: @one
  )

  tool(:dismiss,
    description: "Close an open item without answering or deciding it. Admin only.",
    access: [:admin],
    input: %{
      "type" => "object",
      "properties" => Map.merge(@id_arg, %{"reason" => %{"type" => "string"}}),
      "required" => ["id"]
    },
    output: @one
  )

  tool(:approve,
    description: "Approve an open gate. Admin only.",
    access: [:admin],
    input: %{"type" => "object", "properties" => @id_arg, "required" => ["id"]},
    output: @one
  )

  tool(:reject,
    description: "Reject an open gate. Admin only.",
    access: [:admin],
    input: %{
      "type" => "object",
      "properties" => Map.merge(@id_arg, %{"reason" => %{"type" => "string"}}),
      "required" => ["id"]
    },
    output: @one
  )

  @doc "The PubSub topic raises and settles are broadcast on."
  @spec topic() :: String.t()
  def topic, do: "attention"

  @doc "Subscribes to `{:attention, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Phoenix.PubSub.subscribe(Fio.PubSub, topic())

  # ------------------------------------------------------------------ list

  @doc "The tool `attention_list`."
  @spec list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def list(args, caller) do
    with {:ok, who} <- identify(caller) do
      state = args["state"] || "open"
      limit = args["limit"] || 100

      items =
        from(i in Item, limit: ^limit)
        |> by_state(state)
        |> by_from(who)
        |> by_kind(args["kind"])
        |> Repo.all()
        |> order(state)
        |> Enum.map(&Item.to_data/1)

      {:ok, %{"items" => items}}
    end
  end

  defp by_state(q, "open"), do: from(i in q, where: i.state == "open", order_by: i.at)

  defp by_state(q, "settled"),
    do: from(i in q, where: i.state in @settled, order_by: [desc: i.settled_at])

  defp by_state(q, _all), do: from(i in q, order_by: [desc: i.at])

  defp by_from(q, :admin), do: q
  defp by_from(q, {"owner", name}), do: from(i in q, where: i.from == ^"owner/#{name}")

  defp by_kind(q, nil), do: q
  defp by_kind(q, kind), do: from(i in q, where: i.kind == ^kind)

  # Open items: per kind, then oldest first (the query's order, kept by the
  # stable sort). Settled and all keep the query's order.
  defp order(items, "open"), do: Enum.sort_by(items, &Map.get(@kind_rank, &1.kind, 2))
  defp order(items, _state), do: items

  # ------------------------------------------------------------------ raise

  @doc "The tool `attention_ask`: raise an ask or a gate from the caller."
  @spec ask(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def ask(args, caller) do
    with {:ok, who} <- identify(caller),
         {:ok, attrs} <- raise_attrs(args) do
      item =
        Repo.insert!(
          struct(
            Item,
            Map.merge(attrs, %{
              id: "atn_" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower),
              from: from_string(who),
              state: "open",
              at: DateTime.utc_now()
            })
          )
        )

      changed(
        item,
        "attention_raised",
        "#{item.from} raised #{item.kind} #{item.id}: #{headline(item)}"
      )

      {:ok, %{"item" => Item.to_data(item)}}
    end
  end

  defp raise_attrs(%{"kind" => "gate"} = args) do
    with {:ok, action} <- text(args, "action", required: true),
         {:ok, risk} <- text(args, "risk"),
         {:ok, common} <- common(args) do
      {:ok, Map.merge(common, %{kind: "gate", action: action, risk: risk})}
    end
  end

  defp raise_attrs(args) do
    options = args["options"] || []

    with {:ok, question} <- text(args, "question", required: true),
         :ok <- options_ok(options),
         {:ok, common} <- common(args) do
      {:ok, Map.merge(common, %{kind: "ask", question: question, options: options})}
    end
  end

  defp common(args) do
    with {:ok, context} <- text(args, "context"),
         {:ok, if_unanswered} <- text(args, "if_unanswered") do
      {:ok, %{context: context, if_unanswered: if_unanswered}}
    end
  end

  defp text(args, key, opts \\ []) do
    value = args[key] && String.trim(args[key])

    cond do
      value in [nil, ""] and opts[:required] -> {:error, :invalid_input, "#{key} is required"}
      value in [nil, ""] -> {:ok, nil}
      byte_size(value) > @max_text -> {:error, :invalid_input, "#{key} is longer than 4 KiB"}
      true -> {:ok, value}
    end
  end

  defp options_ok(options) do
    cond do
      Enum.any?(options, &(String.trim(&1) == "")) ->
        {:error, :invalid_input, "options must not be empty"}

      length(Enum.uniq(options)) != length(options) ->
        {:error, :invalid_input, "options must be distinct"}

      Enum.any?(options, &(byte_size(&1) > 500)) ->
        {:error, :invalid_input, "an option is longer than 500 bytes"}

      true ->
        :ok
    end
  end

  # ----------------------------------------------------------------- settle

  @doc "The tool `attention_answer`."
  @spec answer(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def answer(%{"id" => id, "answer" => answer}, caller) do
    settle(id, caller, fn
      %Item{kind: "ask", options: []} ->
        if String.trim(answer) == "",
          do: {:error, :invalid_input, "the answer is empty"},
          else: {:ok, %{state: "answered", answer: String.trim(answer)}}

      %Item{kind: "ask", options: options} ->
        if answer in options,
          do: {:ok, %{state: "answered", answer: answer}},
          else: {:error, :invalid_input, "not one of the options: #{Enum.join(options, ", ")}"}

      %Item{kind: kind} ->
        {:error, :conflict, "this item is a #{kind}; only an ask is answered"}
    end)
  end

  @doc "The tool `attention_dismiss`."
  @spec dismiss(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def dismiss(%{"id" => id} = args, caller) do
    settle(id, caller, fn _item -> {:ok, %{state: "dismissed", reason: reason(args)}} end)
  end

  @doc "The tool `attention_approve`."
  @spec approve(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def approve(%{"id" => id}, caller), do: decide(id, caller, "approved", nil)

  @doc "The tool `attention_reject`."
  @spec reject(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def reject(%{"id" => id} = args, caller), do: decide(id, caller, "rejected", reason(args))

  defp decide(id, caller, state, reason) do
    settle(id, caller, fn
      %Item{kind: "gate"} -> {:ok, %{state: state, reason: reason}}
      %Item{kind: kind} -> {:error, :conflict, "this item is a #{kind}; only a gate is #{state}"}
    end)
  end

  defp reason(args), do: args["reason"] && String.slice(String.trim(args["reason"]), 0, @max_text)

  # Settles an open item in one conditional update, so two settles of one
  # item cannot both win.
  defp settle(id, caller, changes_for) do
    with :admin <- admin(caller),
         %Item{} = item <- Repo.get(Item, local_id(id)) || missing(id),
         :ok <- open(item),
         {:ok, changes} <- changes_for.(item) do
      changes =
        Map.merge(changes, %{decided_by: decided_by(caller), settled_at: DateTime.utc_now()})

      {n, _} =
        from(i in Item, where: i.id == ^item.id and i.state == "open")
        |> Repo.update_all(set: Map.to_list(changes))

      if n == 1 do
        item = Repo.get!(Item, item.id)

        changed(
          item,
          "attention_settled",
          "#{item.decided_by} settled #{item.kind} #{item.id}: #{item.state}#{outcome(item)}"
        )

        {:ok, %{"item" => Item.to_data(item)}}
      else
        {:error, :conflict, "#{id} was settled meanwhile"}
      end
    end
  end

  defp admin(%{"access" => "admin"}), do: :admin
  defp admin(_caller), do: {:error, :forbidden, "only admins settle attention items"}

  defp open(%Item{state: "open"}), do: :ok
  defp open(%Item{id: id, state: state}), do: {:error, :conflict, "#{id} is already #{state}"}

  # `decided_by` says who settled it: the caller's principal, else its
  # access level. The screens pass `"decided_by" => "screen"` in-process.
  defp decided_by(%{"decided_by" => by}) when is_binary(by), do: by
  defp decided_by(%{"principal" => p}) when is_binary(p) and p != "", do: p
  defp decided_by(%{"access" => access}), do: access

  defp outcome(%Item{answer: a}) when is_binary(a), do: " (#{String.slice(a, 0, 80)})"
  defp outcome(_item), do: ""

  # --------------------------------------------------------------- identity

  defp identify(%{"access" => "admin"}), do: {:ok, :admin}

  defp identify(%{"access" => "scoped"} = caller) do
    case Keys.resolve(caller["context_key_hash"]) do
      {"owner", name} ->
        {:ok, {"owner", name}}

      nil ->
        {:error, :forbidden,
         "an owner's context key is required: this session has none, or it was replaced"}

      _ ->
        {:error, :forbidden, "this context key does not go with this token"}
    end
  end

  defp identify(_caller), do: {:error, :forbidden, "not allowed"}

  defp from_string(:admin), do: "admin"
  defp from_string({"owner", name}), do: "owner/#{name}"

  # ----------------------------------------------------------------- shared

  defp changed(item, kind, summary) do
    Fio.Activity.append(%{
      "facility" => "attention",
      "kind" => kind,
      "subject" => Fio.Node.id("attention", item.id),
      "summary" => String.slice(summary, 0, 500)
    })

    Phoenix.PubSub.broadcast(
      Fio.PubSub,
      topic(),
      {:attention, %{"change" => item.state, "id" => Fio.Node.id("attention", item.id)}}
    )
  end

  defp headline(%Item{kind: "gate", action: a}), do: String.slice(a, 0, 120)
  defp headline(%Item{question: q}), do: String.slice(q || "", 0, 120)

  defp missing(id), do: {:error, :not_found, "no attention item #{id}"}

  defp local_id(id) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(id) do
      {:ok, %{"node" => ^node, "kind" => "attention", "local" => local}} -> local
      _ -> id
    end
  end
end
