defmodule FioWeb.PageController do
  use FioWeb, :controller

  def home(conn, _params) do
    render(conn, :home)
  end
end
