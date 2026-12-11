import fs from 'node:fs';

export type SessionLabel = { kind: 'fork'; title: string } | { kind: 'side'; parentSessionId: string };
type StoredLabel = SessionLabel | { kind: 'name'; title: string };

export class SessionLabels {
  private readonly entries = new Map<string, StoredLabel>();

  constructor(private readonly filePath?: string) {
    if (!filePath || !fs.existsSync(filePath)) return;
    const records: Array<[string, StoredLabel]> = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const [id, label] of records) this.entries.set(id, label);
  }

  set(id: string, label: StoredLabel): void {
    this.save(new Map(this.entries).set(id, label));
    this.entries.set(id, label);
  }

  rename(id: string, title: string): string {
    const kind = this.entries.get(id)?.kind === 'fork' ? 'fork' : 'name';
    const name = kind === 'fork' && !title.startsWith('fork: ') ? `fork: ${title}` : title;
    this.set(id, { kind, title: name });
    return name;
  }

  delete(id: string): void {
    if (!this.entries.delete(id)) return;
    this.save(this.entries);
  }

  private save(entries: Map<string, StoredLabel>): void {
    if (!this.filePath) return;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...entries]) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  isSide(id: string): boolean {
    return this.entries.get(id)?.kind === 'side';
  }

  title(id: string): string | undefined {
    const label = this.entries.get(id);
    if (label?.kind === 'side') return '侧聊 /btw';
    return label?.title;
  }
}
