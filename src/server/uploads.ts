import { randomUUID } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Attachment,
  AttachmentId,
  IMAGE_TYPES,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
} from "../shared/attachments.ts";
import { OutputFiles } from "./outputs.ts";

export class UploadError extends Error {}

/** Opaque IDs keep user filenames out of filesystem paths. Reads reject symlinks. */
export class UploadFiles {
  private files: OutputFiles;
  private root?: string;

  constructor(root?: string) {
    this.root = root;
    this.files = new OutputFiles(root);
  }

  async save(file: File): Promise<Attachment> {
    if (!this.root) throw new UploadError("Uploads are not configured.");
    if (!file.size) throw new UploadError("The file is empty.");
    if (file.size > MAX_IMAGE_BYTES) throw new UploadError("Files must be at most 5 MiB.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const mime = file.type.toLowerCase();
    const image = IMAGE_TYPES.includes(mime as (typeof IMAGE_TYPES)[number]);
    if (image) {
      const detected = imageType(bytes);
      if (detected !== mime) throw new UploadError("The image does not match its file type.");
    } else {
      if (
        !mime.startsWith("text/") &&
        ![
          "application/json",
          "application/xml",
          "application/yaml",
          "application/toml",
          "application/javascript",
          "",
          "application/x-yaml",
          "application/x-ndjson",
          "application/octet-stream",
        ].includes(mime) &&
        !/\.(txt|md|csv|json|jsonl|yaml|yml|toml|xml|log|ts|tsx|js|jsx|py|rs|go|sh|css|html)$/i.test(
          file.name,
        )
      )
        throw new UploadError("Choose a PNG, JPEG, GIF, WebP, or UTF-8 text file.");
      if (bytes.length > MAX_DOCUMENT_BYTES)
        throw new UploadError("Text files must be at most 256 KiB.");
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (
          [...text].some(
            (c) => c.charCodeAt(0) < 9 || (c.charCodeAt(0) > 13 && c.charCodeAt(0) < 32),
          )
        )
          throw new Error("binary");
      } catch {
        throw new UploadError("Text files must contain UTF-8 text.");
      }
    }
    const name =
      file.name
        .split(/[\\/]/)
        .at(-1)
        ?.split("")
        .filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)
        .join("")
        .trim()
        .slice(0, 255)
        .toWellFormed() || "attachment";
    const attachment = Attachment.parse({
      id: randomUUID(),
      name,
      bytes: bytes.length,
      type: image ? "image" : "document",
      media_type: image ? mime : "text/plain",
    });
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new UploadError("Invalid uploads directory.");
    const path = join(this.root, attachment.id);
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    try {
      await writeFile(`${path}.json`, JSON.stringify(attachment), { flag: "wx", mode: 0o600 });
    } catch (e) {
      await rm(path, { force: true });
      throw e;
    }
    return attachment;
  }

  async read(id: string): Promise<{ attachment: Attachment; content: Buffer } | null> {
    if (!AttachmentId.safeParse(id).success) return null;
    const metadata = await this.files.read(`${id}.json`);
    if (!metadata) return null;
    let attachment: Attachment;
    try {
      attachment = Attachment.parse(JSON.parse(metadata.toString("utf8")));
    } catch {
      return null;
    }
    if (attachment.id !== id) return null;
    const content = await this.files.read(id);
    if (!content || content.length !== attachment.bytes) return null;
    return { attachment, content };
  }

  async resolve(id: string): Promise<Attachment> {
    const file = await this.read(id);
    if (!file) throw new UploadError(`Attachment ${id} is unavailable. Attach the file again.`);
    return file.attachment;
  }

  async data(attachment: Attachment): Promise<string> {
    const file = await this.read(attachment.id);
    if (!file) throw new UploadError(`Attachment ${attachment.name} is unavailable.`);
    return file.content.toString(attachment.type === "image" ? "base64" : "utf8");
  }
}

function imageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return null;
}
