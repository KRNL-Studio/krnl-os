import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { formulaFunctions, formulaLimits } from '../../shared/databaseFormula';
import { displayValue, type Property } from '../../shared/databases';

export function FormulaEditor({
  databaseId,
  property,
  properties,
  change,
}: {
  databaseId: Id<'databases'>;
  property: Property;
  properties: Property[];
  change: (formula: NonNullable<NonNullable<Property['settings']>['formula']>) => void;
}) {
  const formula = property.settings?.formula ?? { expression: '', resultType: 'text' as const };
  const [debounced, setDebounced] = useState(formula.expression);
  const editor = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(formula.expression), 250);
    return () => clearTimeout(timer);
  }, [formula.expression]);
  const preview = useQuery(api.databaseFormulas.preview, {
    databaseId,
    propertyId: property.id,
    name: property.name,
    expression: debounced,
    resultType: formula.resultType,
  });
  const insert = (name: string) => {
    const input = editor.current;
    const start = input?.selectionStart ?? formula.expression.length;
    const end = input?.selectionEnd ?? start;
    const text = `prop(${JSON.stringify(name)})`;
    const fragment = formula.expression.slice(0, start).match(/prop\(["']?([^"']*)$/);
    const from = fragment ? start - fragment[0].length : start;
    change({ ...formula, expression: formula.expression.slice(0, from) + text + formula.expression.slice(end) });
    input?.focus();
  };
  return (
    <div className="space-y-3">
      <label>
        Result
        <select
          aria-label="Formula result type"
          value={formula.resultType}
          onChange={(e) => change({ ...formula, resultType: e.target.value as typeof formula.resultType })}
        >
          {['number', 'text', 'date', 'checkbox'].map((type) => (
            <option key={type}>{type}</option>
          ))}
        </select>
      </label>
      <label className="block">
        Expression
        <textarea
          ref={editor}
          className="block w-full min-h-28 rounded border p-2 font-mono text-base"
          aria-label="Formula expression"
          aria-invalid={!!preview?.error}
          aria-describedby={preview?.error ? errorId : undefined}
          maxLength={formulaLimits.length}
          value={formula.expression}
          onChange={(e) => change({ ...formula, expression: e.target.value })}
        />
      </label>
      <div aria-label="Property autocomplete" className="flex flex-wrap gap-1">
        {properties
          .filter(
            (p) =>
              p.id !== property.id &&
              p.name
                .toLowerCase()
                .includes((formula.expression.match(/prop\(["']?([^"']*)$/)?.[1] ?? '').toLowerCase()),
          )
          .map((p) => (
            <button className="rounded border px-2 text-xs" key={p.id} onClick={() => insert(p.name)}>
              {p.name}
            </button>
          ))}
      </div>
      <div aria-live="polite" className="text-base">
        <p className="font-medium">Preview</p>
        {preview?.error && (
          <p id={errorId} className="text-destructive">
            {preview.error}
          </p>
        )}
        {preview?.rows.map(
          (row: { id: string; title: string; value: Parameters<typeof displayValue>[0]; error?: string }) => (
            <p key={row.id}>
              {row.title}:{' '}
              <span className={row.error ? 'text-destructive' : ''}>
                {row.error ?? (displayValue(row.value) || 'Empty')}
              </span>
            </p>
          ),
        )}
      </div>
      <details>
        <summary>Functions and syntax</summary>
        <p className="text-xs my-2">
          Math: + − * / % ^. Comparisons: == != &gt; &gt;= &lt; &lt;=. Logic: and, or, not. Use parentheses to group
          expressions.
        </p>
        {formulaFunctions.map(([name, syntax, description]) => (
          <div className="my-2 text-xs" key={name}>
            <code>{syntax}</code>
            <p className="text-muted-foreground">{description}</p>
          </div>
        ))}
      </details>
    </div>
  );
}
