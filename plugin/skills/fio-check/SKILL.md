---
name: fio-check
description: Use when the user asks to check the fio connection, whether this session can reach its fio node, or what the node lets this session call.
---

# Check the fio connection

1. Call `nodes_self` on the `fio` server.
2. If the server is missing from your tools or the call fails, say so and
   give the likely cause:
   - The node is not running. Start it with `scripts/fio` in the fio
     checkout.
   - HTTP 401 or a header helper error. The token file the plugin reads is
     missing, unreadable or for another node. Rerun `mix fio.init` in the
     fio checkout.
   - HTTP 403. The node does not accept this host name. See
     `FIO_ALLOWED_HOSTS` in the fio README.
   - `mix fio.check` in the fio checkout tests the same URL and token from
     a shell.
3. If it works, report in a few lines:
   - the node's name and version from `nodes_self`;
   - the `fio` tools in your catalog, grouped by facility (the part of the
     name before the first underscore), one line per facility;
   - whether `agents_run` is present. Without it this session cannot start
     agents: either the node has no agents facility, or the token is not
     the admin token (`nodes_self` returns its access level).

Do not start any work as part of the check.
