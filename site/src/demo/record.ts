import type { Result } from './query';

// Arbitrary SQL and grouped results have no reliable row identity. They still
// get a field inspector, without inferring relationships from column names.
export function showRecord(panel: HTMLElement, result: Pick<Result, 'detail' | 'rows' | 'columns' | 'base' | 'truncated' | 'start'>, index: number,
  follow: (text: string, single: boolean) => void) {
  const { detail, rows, columns, base, truncated, start } = result;
  const fields = detail?.fields ?? columns.map((name, i) => ({ name, value: rows[index][i] }));
  const heading = panel.querySelector('h3')!;
  const recordName = fields.find(field => field.name === 'name' || field.name === 'reference')?.value;
  panel.querySelector('[data-position]')!.textContent = (start + index + 1) + ' of ' + (start + rows.length) + (truncated && base ? '+' : '');
  panel.querySelector<HTMLButtonElement>('[data-previous-record]')!.disabled = start + index === 0;
  panel.querySelector<HTMLButtonElement>('[data-next-record]')!.disabled = index + 1 >= rows.length && !(truncated && base);
  panel.querySelector('.identity')!.textContent = detail ? base + ' / ' + detail.key : base || 'Query result';
  heading.textContent = detail ? String(recordName || base + ' ' + detail.key) : 'Row ' + (start + index + 1);
  const list = panel.querySelector('dl')!;
  list.replaceChildren();
  for (const { name, value } of fields) {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    const ref = detail?.references.find(link => link.columns.includes(name));
    if (ref) {
      const jump = document.createElement('button');
      jump.textContent = value + ' → ' + ref.table;
      jump.onclick = () => follow(ref.text, true);
      dd.append(jump);
    } else {
      dd.textContent = value === null ? 'NULL' : String(value);
      if (value === null) dd.className = 'empty';
    }
    list.append(dt, dd);
  }

  const related = panel.querySelector<HTMLElement>('.related')!;
  related.hidden = !detail?.related.length;
  const relations = related.querySelector('[data-relations]')!;
  relations.replaceChildren();
  for (const link of detail?.related ?? []) {
    const jump = document.createElement('button');
    const via = document.createElement('small');
    const count = document.createElement('b');
    jump.textContent = link.table;
    via.textContent = 'via ' + link.columns.join(', ');
    count.textContent = link.count + (link.count === 1 ? ' row' : ' rows') + (link.count ? ' →' : '');
    jump.append(via, count);
    jump.disabled = link.count === 0;
    jump.onclick = () => follow(link.text, false);
    relations.append(jump);
  }
  panel.querySelector('.record-body')!.scrollTop = 0;
  heading.focus({ preventScroll: true });
}
