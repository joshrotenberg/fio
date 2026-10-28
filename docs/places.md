# Places

The Mac is a worker, not the host: it connects out to the capo and holds a long-poll open,
which is also its heartbeat; a busy worker checks in every 30 seconds without taking work, and
a quiet job pulses so a long think is not mistaken for a dead worker. Placement is local
first: a Sprite worker leaves a job that a live local worker could run until it has waited
`FIO_PLACEMENT_PATIENCE` seconds (default 120); jobs with `needs.isolation` go only to Sprites.

Sprite workers run the same code as a service: prepare a Sprite with
`scripts/provision-worker.sh`, then `FIO_URL=<capo> FIO_TOKEN=<token> bb deploy-worker` (or
`scripts/deploy-worker.sh NAME`). A Sprite sleeps when idle and its worker stops polling, so
the capo wakes it: list the names in `FIO_SPRITE_WORKERS`, and when queued work waits that no
live worker can take, the capo runs `sprite exec -s NAME -- true`, at most once per
`FIO_SPRITE_WAKE_MINUTES` (default 5) per Sprite. `bb workers` shows workers, liveness, and
Sprites.
