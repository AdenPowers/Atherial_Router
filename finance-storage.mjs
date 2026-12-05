import {DatabaseSync} from "node:sqlite";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {storageToken} from "./catalog.mjs";

export class FinanceStorage {
  constructor(bucket, object) {
    this.bucket = bucket;
    this.object = object;
    this.resource = "https://storage.googleapis.com/storage/v1/b/" +
      encodeURIComponent(bucket) + "/o/" + encodeURIComponent(object);
  }

  prepare(sql) {
    const handle = (params = []) => ({
      bind: (...args) => handle(args),
      all: () => this.execute(sql, params, "all"),
      first: async () => (await this.execute(sql, params, "all")).results[0] ?? null,
      run: () => this.execute(sql, params, "run"),
    });
    return handle();
  }

  async snapshot(token) {
    const headers = {Authorization: "Bearer " + token};
    const details = await fetch(this.resource + "?fields=generation", {headers, signal: AbortSignal.timeout(6000)});
    if (!details.ok) throw Error("The Finance state object is unavailable");
    const {generation} = await details.json();
    const content = await fetch(this.resource + "?alt=media&generation=" + encodeURIComponent(generation),
                               {headers, signal: AbortSignal.timeout(8000)});
    if (!content.ok) throw Error("Finance state changed or is unavailable");
    return {bytes: Buffer.from(await content.arrayBuffer()), generation};
  }

  async execute(sql, params, operation) {
    const write = operation === "run";
    const token = await storageToken();
    const headers = {Authorization: "Bearer " + token};
    for (let attempt = 0; attempt < (write ? 4 : 1); attempt++) {
      const snapshot = !write && this.recent && Date.now() < this.recent.expires
        ? this.recent : await this.snapshot(token);
      const {bytes, generation} = snapshot;
      if (!write) this.recent = {bytes, generation, expires: Date.now() + 3000};
      const dir = await mkdtemp(join(tmpdir(), "finance-sql-"));
      const file = join(dir, "state.sqlite");
      try {
        await writeFile(file, bytes, {mode: 0o600});
        const database = new DatabaseSync(file, {readOnly: !write});
        let result;
        try {
          const statement = database.prepare(sql);
          if (!write) return {results: statement.all(...params)};
          result = statement.run(...params);
        } finally {
          database.close();
        }
        if (result.changes === 0 && !/^\s*CREATE\b/i.test(sql)) return {meta: {changes: 0}};
        const put = new URL("https://storage.googleapis.com/upload/storage/v1/b/" +
                           encodeURIComponent(this.bucket) + "/o");
        put.search = new URLSearchParams({uploadType: "media", name: this.object, ifGenerationMatch: generation});
        const saved = await fetch(put, {
          method: "POST", headers: {...headers, "Content-Type": "application/vnd.sqlite3"},
          body: await readFile(file), signal: AbortSignal.timeout(10000),
        });
        if (saved.status === 412) continue;
        if (!saved.ok) throw Error("Could not persist the Finance update");
        this.recent = undefined;
        return {meta: {changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid)}};
      } finally {
        await rm(dir, {recursive: true, force: true});
      }
    }
    throw Error("Another writer changed the Finance records");
  }
}
