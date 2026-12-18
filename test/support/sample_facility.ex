defmodule Fio.Test.Sample do
  @moduledoc """
  A facility that exists only in tests. It is the proof that a second
  facility is one module and no MCP code: test config lists it under
  `:facilities`, and its tools are served with everything else.
  """

  use Fio.Facility,
    name: "sample",
    description: "Test-only facility exercising the template.",
    errors: [:not_found]

  tool(:echo,
    description: "Echo the text back.",
    access: [:admin, :scoped, :runner],
    input: %{
      "type" => "object",
      "properties" => %{"text" => %{"type" => "string"}},
      "required" => ["text"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"text" => %{"type" => "string"}},
      "required" => ["text"]
    }
  )

  def echo(%{"text" => text}), do: {:ok, %{text: text}}

  tool(:admin_only,
    description: "Only admin may call this.",
    access: [:admin],
    fun: :whoami
  )

  def whoami(_args, caller), do: {:ok, %{"principal" => caller["principal"]}}

  tool(:find,
    description: "Always not found.",
    access: [:admin],
    input: %{"id" => %{"type" => "string"}}
  )

  def find(args), do: {:error, :not_found, "no thing #{args["id"]}"}

  tool(:undeclared,
    description: "Returns an error code it did not declare.",
    access: [:admin]
  )

  def undeclared(_args), do: {:error, :surprise, "boom"}

  tool(:crash,
    description: "Raises.",
    access: [:admin]
  )

  def crash(_args), do: raise("kaboom SECRET")

  tool(:bad_output,
    description: "Returns a payload that breaks its own output schema.",
    access: [:admin],
    output: %{
      "type" => "object",
      "properties" => %{"n" => %{"type" => "integer"}},
      "required" => ["n"]
    }
  )

  def bad_output(_args), do: {:ok, %{"n" => "not a number"}}

  tool(:not_json,
    description: "Returns a payload that is not plain data.",
    access: [:admin]
  )

  def not_json(_args), do: {:ok, %{"pid" => self()}}

  tool(:tuple_keys,
    description: "Returns a map with a key that is not a string or atom.",
    access: [:admin]
  )

  def tuple_keys(_args), do: {:ok, %{{:a, "SECRET"} => 1}}

  tool(:bad_utf8,
    description: "Returns an error message that is not UTF-8.",
    access: [:admin]
  )

  def bad_utf8(_args), do: {:error, :not_found, <<0xFF, 0xFE>>}

  tool(:one_key,
    description: "One property, with maxProperties 1.",
    access: [:admin],
    output: %{
      "type" => "object",
      "properties" => %{"only" => %{"type" => "integer"}},
      "maxProperties" => 1
    }
  )

  def one_key(_args), do: {:ok, %{"only" => 1}}
end
