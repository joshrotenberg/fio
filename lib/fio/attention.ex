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
    errors: [:not_found, :conflict, :closed, :unavailable]

  import Ecto.Query, only: [from: 2]

  alias Fio.Attention.Item
  alias Fio.Context.Keys
  alias Fio.Repo

  @max_text 4_096
  @max_options 10
  # Bytes: JSON Schema's maxLength counts characters.
  @max_answer 4096

  @settled ~w(answered dismissed approved rejected resolved)

  @item %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "kind" => %{"type" => "string", "description" => "ask, gate or alert (raised by fio)"},
      "from" => %{"type" => "string", "description" => "owner/<name>, admin or fio"},
      "question" => %{"type" => "string"},
      "message" => %{"type" => "string", "description" => "For an alert."},
      "source" => %{
        "type" => ["string", "null"],
        "description" =>
          "What raised it automatically (task, task_commit, mirror_conflict, mirror_sync)."
      },
      "subject" => %{"type" => ["string", "null"]},
      "owner" => %{"type" => ["string", "null"], "description" => "The owner it concerns."},
      "error" => %{"type" => ["string", "null"], "description" => "The last failed delivery."},
      "options" => %{"type" => "array", "items" => %{"type" => "string"}},
      "answer" => %{"type" => ["string", "null"]},
      "action" => %{"type" => "string"},
      "risk" => %{"type" => ["string", "null"]},
      "context" => %{"type" => ["string", "null"]},
      "if_unanswered" => %{"type" => ["string", "null"]},
      "state" => %{
        "type" => "string",
        "description" =>
          "open, answered, dismissed, approved, rejected, or resolved (closed by fio)"
      },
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
      "Items waiting on Josh. state open (default): questions, then approvals, then " <>
        "alerts, oldest first within each. settled: answered, dismissed, approved, rejected " <>
        "and resolved items, newest settled first. all: both. Owners see their own items and " <>
        "those raised for them. Items fio raises itself are from fio with a source and " <>
        "subject (a task's question, a failed commit, a mirror conflict or failed sync); " <>
        "fio resolves them when the condition clears.",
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
        "waits for approval, with its risk (required). context is what it is about; if_unanswered " <>
        "says what happens if nobody answers. The item is from the caller.",
    access: [:admin, :scoped],
    input: %{
      "type" => "object",
      "properties" => %{
        "kind" => %{"type" => "string", "enum" => ~w(ask gate)},
        "question" => %{"type" => "string", "description" => "Required for an ask."},
        "options" => %{
          "type" => "array",
          "items" => %{"type" => "string"},
          "maxItems" => @max_options,
          "description" => "For an ask; the first is the recommended one."
        },
        "action" => %{"type" => "string", "description" => "Required for a gate."},
        "risk" => %{
          "type" => "string",
          "minLength" => 1,
          "description" => "Required for a gate: what could go wrong if it is approved."
        },
        "context" => %{"type" => "string"},
        "if_unanswered" => %{"type" => "string"},
        "idempotency_key" => %{
          "type" => "string",
          "maxLength" => 200,
          "description" =>
            "A repeat with the same key and request returns the first item; with another request it is a conflict."
        }
      }
    },
    output: @one
  )

  tool(:answer,
    description: "Answer an open ask: one of its options, or text when it has none. Admin only.",
    access: [:admin],
    input: %{
      "type" => "object",
      "properties" =>
        Map.merge(@id_arg, %{
          "answer" => %{
            "type" => "string",
            "minLength" => 1,
            "maxLength" => 4096,
            "description" => "At most 4096 bytes (checked by fio; maxLength counts characters)."
          }
        }),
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
        |> Enum.map(&Item.to_data/1)

      {:ok, %{"items" => items}}
    end
  end

  # Open items: per kind (questions, approvals, then any other kind), oldest
  # first within each, ordered in the query so the limit keeps the first.
  defp by_state(q, "open"),
    do:
      from(i in q,
        where: i.state == "open",
        order_by: [
          asc: fragment("CASE ? WHEN 'ask' THEN 0 WHEN 'gate' THEN 1 ELSE 2 END", i.kind),
          asc: i.at
        ]
      )

  defp by_state(q, "settled"),
    do: from(i in q, where: i.state in @settled, order_by: [desc: i.settled_at])

  defp by_state(q, _all), do: from(i in q, order_by: [desc: i.at])

  defp by_from(q, :admin), do: q
  # An owner's own items, and those raised for it (its tasks' questions).
  defp by_from(q, {"owner", name}),
    do: from(i in q, where: i.from == ^"owner/#{name}" or i.owner == ^name)

  defp by_kind(q, nil), do: q
  defp by_kind(q, kind), do: from(i in q, where: i.kind == ^kind)

  # ------------------------------------------------------------------ raise

  @doc "The tool `attention_ask`: raise an ask or a gate from the caller."
  @spec ask(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def ask(args, caller) do
    with {:ok, who} <- identify(caller),
         {:ok, attrs} <- raise_attrs(args) do
      from = from_string(who)
      request = args["idempotency_key"] && hash("#{from}\n#{args["idempotency_key"]}")

      request_hash = hash(:erlang.term_to_binary(attrs, [:deterministic]))

      case request && Repo.get_by(Item, request_key: request) do
        nil ->
          raise_item(attrs, from, request, request_hash)

        %Item{request_hash: ^request_hash} = item ->
          {:ok, %{"item" => Item.to_data(item)}}

        %Item{id: id} ->
          {:error, :conflict, "idempotency_key was first used with a different request (#{id})"}
      end
    end
  end

  defp raise_item(attrs, from, request, request_hash) do
    item =
      struct(
        Item,
        Map.merge(attrs, %{
          id: "atn_" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower),
          from: from,
          state: "open",
          at: DateTime.utc_now(),
          request_key: request,
          request_hash: request && request_hash
        })
      )

    # The item and its event commit together; both are announced after.
    Repo.transaction(fn ->
      item = Repo.insert!(item)
      {item, record!(item, "attention_raised", "#{item.from} raised #{item.kind} #{item.id}")}
    end)
    |> announced()
  rescue
    Ecto.ConstraintError -> retry_same(request, request_hash)
  end

  # A concurrent repeat with the same key won the insert.
  defp retry_same(request, request_hash) do
    case Repo.get_by(Item, request_key: request) do
      %Item{request_hash: ^request_hash} = item -> {:ok, %{"item" => Item.to_data(item)}}
      _ -> {:error, :conflict, "idempotency_key was first used with a different request"}
    end
  end

  defp hash(data), do: :crypto.hash(:sha256, data) |> Base.encode16(case: :lower)

  defp raise_attrs(%{"kind" => "gate"} = args) do
    with {:ok, action} <- text(args, "action", required: true),
         {:ok, risk} <- text(args, "risk", required: true),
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
  def answer(%{"answer" => answer}, _caller)
      when not is_binary(answer) or byte_size(answer) > @max_answer,
      do: {:error, :invalid_input, "an answer is text of at most #{@max_answer} bytes"}

  def answer(%{"id" => id, "answer" => answer} = args, caller) do
    case Repo.get(Item, local_id(id)) do
      %Item{source: "task", state: "open"} = item -> answer_task(item, args, caller)
      _ -> answer_item(id, answer, caller)
    end
  end

  # A task's question is answered by sending the answer to the task, bound to
  # the question the item shows: a task that moved on refuses it. The send's
  # own hook settles the item; a failed send leaves it open with the error.
  defp answer_task(item, %{"answer" => answer} = args, caller) do
    with :admin <- admin(caller),
         :ok <- answer_ok(item, answer) do
      message = %{
        "task_id" => item.subject,
        "text" => String.trim(answer),
        "expected_question" => item.expected
      }

      case send_answer(message, Map.put(caller, "decided_by", decided_by(caller))) do
        {:ok, _} -> settled_or_settle(item, args, caller)
        {:error, code, why} -> delivery_failed(item, code, why)
      end
    end
  end

  defp send_answer(message, caller) do
    case Fio.Tasks.message(message, caller) do
      {:ok, _} = ok -> ok
      {:error, code, why} when is_atom(code) and is_binary(why) -> {:error, code, why}
      other -> {:error, :unavailable, "unexpected reply: #{inspect(other, limit: 5)}"}
    end
  catch
    :exit, reason ->
      {:error, :unavailable, "the agent server did not reply: #{inspect(reason, limit: 5)}"}
  end

  # The item stays open with the (redacted) error, and the failure is an
  # Activity event (metadata only).
  defp delivery_failed(item, code, why) do
    why = Fio.Activity.redact(why) |> String.slice(0, 500)

    Repo.transaction(fn ->
      from(i in Item, where: i.id == ^item.id) |> Repo.update_all(set: [error: why])
      summary = "fio could not deliver the answer to #{item.kind} #{item.id} (#{code})"
      record!(item, "attention_delivery_failed", summary)
    end)
    |> case do
      {:ok, event} -> Fio.Activity.publish(event)
      _ -> :ok
    end

    {:error, code, "the answer did not reach task #{item.subject}: #{why}"}
  end

  defp answer_ok(%Item{options: []}, answer) do
    if String.trim(answer) == "", do: {:error, :invalid_input, "the answer is empty"}, else: :ok
  end

  defp answer_ok(%Item{options: options}, answer) do
    if answer in options,
      do: :ok,
      else: {:error, :invalid_input, "not one of the options: #{Enum.join(options, ", ")}"}
  end

  defp settled_or_settle(item, %{"answer" => answer}, caller) do
    case Repo.get!(Item, item.id) do
      %Item{state: "open"} -> answer_item(item.id, answer, caller)
      settled -> {:ok, %{"item" => Item.to_data(settled)}}
    end
  end

  defp answer_item(id, answer, caller) do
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

      Repo.transaction(fn -> settle_now(id, item, changes) end)
      |> announced()
    end
  end

  defp settle_now(id, item, changes) do
    {n, _} =
      from(i in Item, where: i.id == ^item.id and i.state == "open")
      |> Repo.update_all(set: Map.to_list(changes))

    if n != 1, do: Repo.rollback({:conflict, "#{id} was settled meanwhile"})
    item = Repo.get!(Item, item.id)
    summary = "#{item.decided_by} settled #{item.kind} #{item.id}: #{item.state}"
    {item, record!(item, "attention_settled", summary)}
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

  # ----------------------------------------------------------- automatic

  @doc false
  # Raises an automatic item unless one is open for the same source and
  # subject (one condition, one item). attrs: kind, question (the message of
  # an alert), options, owner, expected, context.
  @spec raise_auto(String.t(), String.t(), map()) :: :ok
  def raise_auto(source, subject, attrs) do
    attrs = redact_alert(attrs)
    open = open_auto(source, subject)

    cond do
      open && open.expected == attrs[:expected] ->
        :ok

      # A question already answered or dismissed is not raised again, as
      # when the task still shows it while the answer is delivered live.
      is_nil(open) and source == "task" and settled_same?(source, subject, attrs[:expected]) ->
        :ok

      open ->
        # The same source asks something new: the old item is resolved.
        resolve(source, subject, "superseded")
        raise_auto(source, subject, attrs)

      true ->
        insert_auto(source, subject, attrs)
    end
  end

  defp insert_auto(source, subject, attrs) do
    item =
      struct(
        Item,
        Map.merge(
          %{options: [], kind: "alert"},
          Map.merge(attrs, %{
            id: "atn_" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower),
            from: "fio",
            source: source,
            subject: subject,
            state: "open",
            at: DateTime.utc_now()
          })
        )
      )

    Repo.transaction(fn ->
      item = Repo.insert!(item)

      {item,
       record!(
         item,
         "attention_raised",
         "fio raised #{item.kind} #{item.id} for #{source} #{subject}"
       )}
    end)
    |> announced()

    :ok
  rescue
    # A concurrent raise for the same condition won.
    Ecto.ConstraintError -> :ok
  end

  # Every stored field of an alert is redacted (git and mirror error text).
  defp redact_alert(%{kind: "alert"} = attrs) do
    Map.new(attrs, fn
      {k, v} when k in [:question, :expected, :context] and is_binary(v) ->
        {k, Fio.Activity.redact(v)}

      kv ->
        kv
    end)
  end

  defp redact_alert(attrs), do: attrs

  defp settled_same?(source, subject, expected) do
    Repo.exists?(
      from(i in Item,
        where:
          i.source == ^source and i.subject == ^subject and i.expected == ^expected and
            i.state in ["answered", "dismissed"]
      )
    )
  end

  defp open_auto(source, subject),
    do:
      Repo.one(
        from(i in Item,
          where: i.source == ^source and i.subject == ^subject and i.state == "open"
        )
      )

  @doc false
  # Closes the open automatic item of a condition that cleared: `resolved`
  # by fio, or `answered` when the answer came by another route.
  @spec resolve(String.t(), String.t(), String.t(), keyword()) :: :ok
  def resolve(source, subject, why, opts \\ []) do
    item = open_auto(source, subject)

    # Given `:expected`, only the item for that question: a newer one stays.
    stale? = item && Keyword.has_key?(opts, :expected) && opts[:expected] != item.expected

    if item && !stale? do
      changes = %{
        state: opts[:state] || "resolved",
        answer: opts[:answer],
        reason: why,
        decided_by: opts[:by] || "fio",
        settled_at: DateTime.utc_now()
      }

      Repo.transaction(fn -> settle_now(item.id, item, changes) end)
      |> announced()
    end

    :ok
  end

  @doc false
  # Subjects of open automatic items from these sources.
  @spec open_subjects([String.t()]) :: [String.t()]
  def open_subjects(sources),
    do:
      Repo.all(
        from(i in Item,
          where: i.state == "open" and i.source in ^sources,
          select: i.subject,
          distinct: true
        )
      )

  @doc false
  # Open items per owner, for its signal: %{owner => [kind]}.
  @spec open_kinds_by_owner() :: %{String.t() => [String.t()]}
  def open_kinds_by_owner do
    from(i in Item, where: i.state == "open", select: {i.from, i.owner, i.kind})
    |> Repo.all()
    |> Enum.reduce(%{}, fn {from, owner, kind}, acc ->
      name = owner || owner_name(from)
      if name, do: Map.update(acc, name, [kind], &[kind | &1]), else: acc
    end)
  end

  defp owner_name("owner/" <> name), do: name
  defp owner_name(_from), do: nil

  # --------------------------------------------------------------- identity

  defp identify(%{"access" => "admin"}), do: {:ok, :admin}

  defp identify(%{"access" => "scoped", "principal" => p})
       when is_binary(p) and p not in ["", "scoped"],
       do: {:error, :forbidden, "named principals cannot use attention yet"}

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

  # Event text is metadata only: no question, action or answer text.
  defp record!(item, kind, summary) do
    case Fio.Activity.record(%{
           "facility" => "attention",
           "kind" => kind,
           "subject" => Fio.Node.id("attention", item.id),
           "summary" => summary
         }) do
      {:ok, event} -> event
      {:error, _, message} -> Repo.rollback({:internal, message})
    end
  end

  defp announced({:ok, {item, event}}) do
    Fio.Activity.publish(event)

    Phoenix.PubSub.broadcast(
      Fio.PubSub,
      topic(),
      {:attention, %{"change" => item.state, "id" => Fio.Node.id("attention", item.id)}}
    )

    {:ok, %{"item" => Item.to_data(item)}}
  end

  defp announced({:error, {:conflict, message}}), do: {:error, :conflict, message}

  defp announced({:error, {:internal, message}}),
    do: raise("attention event not recorded: #{message}")

  defp missing(id), do: {:error, :not_found, "no attention item #{id}"}

  defp local_id(id) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(id) do
      {:ok, %{"node" => ^node, "kind" => "attention", "local" => local}} -> local
      _ -> id
    end
  end
end
