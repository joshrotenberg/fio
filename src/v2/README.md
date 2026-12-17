# fio 2 (prototype)

fio 2 is the front end for [regia](https://github.com/joshrotenberg/regia): one conversation
for every workstream, a tasks rail, and a board, with Claude and Codex working side by side on
shared context. This folder is milestone M1: a clickable prototype on sample data. fio 1 is
untouched and still runs as before.

```sh
npm run dev:v2     # http://localhost:5175
npm run build:v2   # dist-v2/
```

## Layout

- `api/types.ts`: the records and ops the UI uses, shaped after regia's op contract
  (`{:op :task/list :input {...}}`). In M2 these are generated from regia's Malli schemas.
- `api/client.ts`: the one seam. Components call `call(op, input)`. With `VITE_REGIA_URL`
  unset it answers from `api/fake.ts`. Set it (and `VITE_REGIA_TOKEN`) to send each request to
  regia's `POST /request`.
- `components/`: Everything (Chat, Split and Board focus), tasks rail, stream, decision and
  shared context views. Below 1024 px the app switches to a phone layout.

Design mockups: https://claude.ai/artifact/XtPZ1JYgZUNHrTzYUFNq8q
