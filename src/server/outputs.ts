import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { OutputFile } from "../shared/outputs.ts";

/** Only regular files beneath the outputs directory, never symlinks or arbitrary paths. */
export class OutputFiles {
  private root?: string;

  constructor(root?: string) {
    this.root = root;
  }

  async list(): Promise<OutputFile[]> {
    if (!this.root) return [];
    const outputs: OutputFile[] = [];
    const walk = async (dir: string, prefix = "") => {
      const directory = await lstat(dir);
      if (!directory.isDirectory() || directory.isSymbolicLink()) return;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) await walk(file, path);
        else if (entry.isFile()) {
          const stat = await lstat(file);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          outputs.push({
            path,
            bytes: stat.size,
            updated_at: Math.round(stat.mtimeMs),
            download_url: `/api/outputs/download?path=${encodeURIComponent(path)}`,
          });
        }
      }
    };
    try {
      await walk(this.root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return outputs.sort((a, b) => b.updated_at - a.updated_at || a.path.localeCompare(b.path));
  }

  async read(path: string): Promise<Buffer | null> {
    const parts = path.split("/");
    if (
      !this.root ||
      parts.some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          p.includes("\\") ||
          [...p].some((c) => c.charCodeAt(0) < 32),
      )
    )
      return null;
    try {
      let file = this.root;
      const rootStat = await lstat(file);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
      for (const [i, part] of parts.entries()) {
        file = join(file, part);
        const stat = await lstat(file);
        if (stat.isSymbolicLink()) return null;
        if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return null;
      }
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (e) {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? ""))
        return null;
      throw e;
    }
  }
}
