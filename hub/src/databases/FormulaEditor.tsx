import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useQuery } from 'convex/react';
import { AlertCircle, ChevronRight } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { formulaFunctions, formulaLimits } from '../../shared/databaseFormula';
import { displayValue, type Property } from '../../shared/databases';
import { OptionSelect } from '@/components/OptionSelect';
import { Card } from '@/components/ui/card';
import { formulaProblem } from './propertyChecks';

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
  const partial = formula.expression.match(/prop\(["']?([^"']*)$/)?.[1] ?? '';
  // An empty expression is not wrong yet: the problem shows once something has been typed. The editor's own check
  // answers at once, so a fixed expression never shows the error the preview had for the one before it.
  const error = formula.expression.trim() ? formulaProblem(property, properties) : undefined;
  // The preview runs the expression on a few rows, so it has nothing to show until the expression works.
  const working = !!formula.expression.trim() && !error && !preview?.error;
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <span className="block text-sm font-medium">Result</span>
        <OptionSelect
          aria-label="Formula result type"
          className="w-full max-md:min-h-11"
          size="default"
          value={formula.resultType}
          onChange={(value) => change({ ...formula, resultType: value as typeof formula.resultType })}
          options={(['number', 'text', 'date', 'checkbox'] as const).map((type) => ({
            value: type,
            label: type[0].toUpperCase() + type.slice(1),
          }))}
        />
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${errorId}-expr`} className="text-sm font-medium">
          Expression
        </label>
        <Textarea
          id={`${errorId}-expr`}
          ref={editor}
          spellCheck={false}
          className="db-formula-input block min-h-28 max-h-60 rounded-lg bg-background p-2.5 font-mono text-sm leading-5"
          aria-label="Formula expression"
          aria-invalid={!!error}
          aria-describedby={error ? errorId : formula.expression.trim() ? undefined : `${errorId}-hint`}
          maxLength={formulaLimits.length}
          value={formula.expression}
          onChange={(e) => change({ ...formula, expression: e.target.value })}
        />
        {!formula.expression.trim() && (
          <p id={`${errorId}-hint`} className="text-xs text-muted-foreground">
            Write an expression to save this property.
          </p>
        )}
        {error && (
          <p id={errorId} role="alert" className="flex items-start gap-1.5 text-sm text-danger-fg">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}
      </div>
      <div aria-label="Property autocomplete" className="flex flex-wrap gap-1.5">
        {properties
          .filter((p) => p.id !== property.id && p.name.toLowerCase().includes(partial.toLowerCase()))
          .map((p) => (
            <Button variant="secondary" size="xs" key={p.id} onClick={() => insert(p.name)}>
              {p.name}
            </Button>
          ))}
      </div>
      <div aria-live="polite" className="space-y-1.5 rounded-lg bg-ink-50 p-3">
        <p className="text-xs font-medium text-muted-foreground">Preview</p>
        {!working && <p className="text-sm text-muted-foreground">Values show here once the expression works.</p>}
        {working && preview?.rows.length === 0 && <p className="text-sm text-muted-foreground">No rows yet.</p>}
        {working &&
          preview?.rows.map(
            (row: { id: string; title: string; value: Parameters<typeof displayValue>[0]; error?: string }) => (
              <p key={row.id} className="flex min-w-0 items-baseline gap-2 text-sm">
                <span className="min-w-0 truncate text-ink-600">{row.title}</span>
                <span className={`ml-auto shrink-0 font-mono text-sm ${row.error ? 'text-danger-fg' : ''}`}>
                  {row.error ?? (displayValue(row.value) || 'Empty')}
                </span>
              </p>
            ),
          )}
      </div>
      <Card render={<details />} className="group p-3">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm font-medium text-ink-700 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden
            className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90"
          />
          Functions and syntax
        </summary>
        <p className="my-2 text-xs text-muted-foreground">
          Math: + − * / % ^. Comparisons: == != &gt; &gt;= &lt; &lt;=. Logic: and, or, not. Use parentheses to group
          expressions.
        </p>
        <dl className="space-y-2">
          {formulaFunctions.map(([name, syntax, description]) => (
            <div key={name}>
              <dt>
                <code className="font-mono text-xs text-ink-800">{syntax}</code>
              </dt>
              <dd className="text-xs text-muted-foreground">{description}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
