defmodule Fio.Attention.JsonList do
  @moduledoc false
  # A list of strings stored as JSON text.
  use Ecto.Type

  def type, do: :string
  def cast(list) when is_list(list), do: {:ok, list}
  def cast(_), do: :error
  def load(nil), do: {:ok, []}
  def load(text) when is_binary(text), do: Jason.decode(text)
  def dump(list) when is_list(list), do: {:ok, Jason.encode!(list)}
  def dump(_), do: :error
end
