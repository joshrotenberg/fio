# Chat

The conversation, its messages, and the providers the capo runs on.
- The chat: one conversation in SQLite, streamed replies, tool activity shown inline, and a
  reply of several short paragraphs shown as one bubble per paragraph.
- Failed chat turns show a compact error row with Retry. Retry resends the original text,
  attachments, reply, and dashboard context. Consecutive identical failed attempts for the
  same message collapse into one row with a count; partial replies stay visible. Error text
  remains in the conversation for the capo on its next turn.
- Replies: the Reply action on a bubble (on hover, always shown on touch) quotes that message
  as a small line above the new one, and the capo sees the quoted text with the reply.
- Reactions: a thumbs up beside Reply on the last bubble of a capo reply, stored per message
  (`POST /api/messages/:id/reaction` with `{"reaction": "+1"}`, or `null` to clear). The capo
  sees a note ahead of a reply that has one, as feedback.
- Attachments: the paperclip in the composer accepts up to four images or UTF-8 text files,
  including messages with no text. Remove a preview before sending, or open a thumbnail or
  file chip in the conversation. PNG, JPEG, GIF, and WebP images are limited to 5 MiB each;
  text and source files to 256 KiB each. Uploads stay under `data/uploads` (`FIO_DATA/uploads`
  when configured), with attachment references in SQLite. Uploads and downloads use the app's
  authentication. Anthropic receives image and document blocks, OpenAI-compatible endpoints
  receive image data URLs and named text blocks, and Claude Code receives images on JSON stdin
  and text documents in its transcript. Image support depends on the selected model. Removing
  a preview does not delete the uploaded file; uploads are kept until removed from disk.
- Providers: Anthropic through the official SDK (with GitHub tools), and `claude -p`
  for a Claude subscription without an API key (no tools; the capo gets a repo status
  snapshot in its system prompt instead), and any OpenAI-compatible endpoint: OpenAI itself,
  or a local model server (Ollama, LM Studio, vLLM), with the same tools.
- Dashboard discussions: an item's leading icon opens chat and starts a turn about it. A
  quoted snapshot keeps the item's context and links in the conversation.
