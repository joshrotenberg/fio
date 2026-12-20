defmodule FioWeb.Sources.Attention do
  @moduledoc """
  The screens' Attention: `Fio.Attention` with an admin caller, and settles
  recorded as `decided_by: screen`. While the screens are read-only (the
  node binds beyond loopback, before sign-in), every settle is refused here,
  whatever the page sends.
  """

  @caller %{"access" => "admin", "principal" => "", "decided_by" => "screen"}

  @doc "Subscribes to `{:attention, change}` messages."
  def subscribe, do: Fio.Attention.subscribe()

  @doc "`attention_list`."
  def list(args), do: Fio.Attention.list(args, @caller)

  @doc "`attention_answer`."
  def answer(args), do: settle(&Fio.Attention.answer/2, args)

  @doc "`attention_approve`."
  def approve(args), do: settle(&Fio.Attention.approve/2, args)

  @doc "`attention_reject`."
  def reject(args), do: settle(&Fio.Attention.reject/2, args)

  @doc "`attention_dismiss`."
  def dismiss(args), do: settle(&Fio.Attention.dismiss/2, args)

  defp settle(fun, args) do
    if FioWeb.Sources.read_only?(),
      do: {:error, :forbidden, "the screens are read-only on this node until sign-in"},
      else: fun.(args, @caller)
  end
end
