defmodule Fio.Repo do
  use Ecto.Repo,
    otp_app: :fio,
    adapter: Ecto.Adapters.SQLite3
end
