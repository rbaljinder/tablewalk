import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';

/** Suggestions are evidence for a person to review. Keep them separate from
 * the FK graph used by joins, lint, fixture extraction and change impact. */
export interface RelationshipSuggestion {
  source: string;
  column: string;
  target: string;
  key: string;
  type: string;
}

/** Only the already-visible catalog is needed. A duplicate name, even across
 * schemas, is ambiguous. Never pick whichever table happens to come first. */
export function suggestRelationships(schema: Pick<DatabaseSchema, 'tables' | 'foreignKeys'>): RelationshipSuggestion[] {
  const byName = new Map<string, TableMeta | null>();
  for (const table of schema.tables) {
    const name = table.name.toLowerCase();
    byName.set(name, byName.has(name) ? null : table);
  }
  const declared = new Map<string, Set<string>>();
  for (const { from } of schema.foreignKeys) {
    const fields = declared.get(from.table) ?? new Set<string>();
    for (const name of from.columns) fields.add(name);
    declared.set(from.table, fields);
  }
  const targets = new Map<string, { table: TableMeta; key: string; type: string }>();
  for (const [name, table] of byName) {
    if (!table || table.isView) continue;
    const keys = table.columns.filter((c) => c.primaryKey);
    if (keys.length !== 1 || keys[0].name.toLowerCase() !== 'id' || !keys[0].type.trim()) continue;
    targets.set(name, { table, key: keys[0].name, type: keys[0].type });
  }

  const suggestions: RelationshipSuggestion[] = [];
  for (const source of schema.tables) {
    if (source.isView) continue;
    for (const column of source.columns) {
      if (column.references || declared.get(source.id)?.has(column.name)) continue;
      const match = /^(.+)_id$/i.exec(column.name);
      if (!match) continue;
      const stem = match[1].toLowerCase();
      const plural = stem + 's';
      if (byName.has(stem) && byName.has(plural)) continue;
      const target = targets.get(stem) ?? targets.get(plural);
      if (!target || target.table === source || target.table.schema !== source.schema) continue;
      if (column.type.trim().toLowerCase() !== target.type.trim().toLowerCase()) continue;
      suggestions.push({ source: source.id, column: column.name, target: target.table.id, key: target.key, type: target.type });
    }
  }
  return suggestions;
}
