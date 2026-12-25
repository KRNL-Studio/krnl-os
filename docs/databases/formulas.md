# Database formulas

A formula reads only the current row and its accessible related rows. Results have a selected type: number, text, date or checkbox. Empty results are null. Cells show parser, type and evaluation errors. Property references bind to stable IDs when saved, so renaming local or related properties preserves existing formulas.

Examples:

```text
prop("Amount") * 1.18
if(prop("Paid"), "Paid", "Awaiting payment")
sum(prop("Invoices").prop("Amount"))
dateBetween(now(), prop("Created"), "days")
```

Use quoted text, numbers, `true`, `false`, `null`, and parentheses. Math operators are `+`, `-`, `*`, `/`, `%`, `^`; `+` also joins two text values. Comparisons are `==` (or `=`), `!=`, `>`, `>=`, `<`, `<=`. Values must have compatible types. A blank number in arithmetic (`+ - * / % ^`, `abs`, `round`, `pow` and the like) gives a blank result, so `prop("Amount") * 1.18` is empty for a row with no amount instead of an error. `and`, `or`, `not` also work as operators; `&&`, `||`, `!` are equivalent. Powers associate to the right. Unary signs bind before powers. Text comparison and `contains` are case-sensitive. Dates compare by time. Division by zero and nonfinite math results are cell errors.

| Function | Meaning |
| --- | --- |
| `prop("Name")` | Read a property. `prop("Relation").prop("Name")` reads a list of related values. |
| `if(condition, yes, no)` | Evaluate only the chosen branch. |
| `and(a, b, …)` | True if every checkbox is true; stops at the first false value. |
| `or(a, b, …)` | True if any checkbox is true; stops at the first true value. |
| `not(value)` | Reverse a checkbox. |
| `empty(value)` | True for null, empty text and empty lists. Zero and false have values. |
| `length(text or list)` | Character or item count. |
| `contains(text or list, value)` | Literal text search or exact list membership. |
| `format(value)` | Convert to text; dates use ISO format, lists use commas. |
| `concat(a, b, …)` | Join text values. |
| `lower(text)`, `upper(text)` | Change text case. |
| `trim(text)` | Remove surrounding whitespace. |
| `replace(text, search, replacement)` | Replace all literal matches. Empty search is an error. |
| `substring(text, start, end?)` | Extract text with zero-based positions; end is exclusive. |
| `abs(number)` | Absolute value. |
| `round(number, decimals?)` | Round with 0–10 decimal places; default 0. |
| `floor(number)`, `ceil(number)` | Round down or up. |
| `sqrt(number)` | Square root. |
| `pow(number, exponent)` | Raise to a power. |
| `sum(list or numbers)` | Numeric sum; skips null; empty sum is zero. |
| `average(list or numbers)` | Numeric average; skips null; empty result is null. |
| `min(list or numbers)`, `max(list or numbers)` | Smallest/largest number; skips null; empty result is null. |
| `date("2026-10-09")` | Parse an ISO date or date/time. |
| `dateAdd(date, amount, "days")` | Add seconds/minutes/hours/days/weeks or whole calendar months/years in UTC. Month ends clamp to the final valid day. A day with no time plus whole days, weeks, months or years is a day with no time. |
| `dateBetween(end, start, "days")` | Difference in seconds/minutes/hours/days/weeks. Months compare calendar month positions; years are months divided by 12. |
| `dateEnd(date)` | When a date with an end finishes, or null for one without. `dateBetween(dateEnd(prop("When")), prop("When"), "minutes")` is how long it lasted. |
| `now()` | Current UTC date/time for the evaluation. All rows in one API page use one time. |

Singular and plural date units work. Lists are intermediate values; a final formula result must match the selected scalar type. Formulas have no variables, statements, loops, arbitrary object access, regular expressions, networking or executable JavaScript.

Limits: 4,000 source characters, 512 expression nodes, nesting depth 32, 10,000 evaluation steps per expression, and 100,000 characters/items per intermediate result. Computed dependency depth is limited to 24; circular dependencies produce errors. Page evaluation has a shared dependency-work limit.

Rollups and formulas are evaluated per API page. Saving a view that filters, sorts, groups or totals a computed property stores its value for SQL queries. Removing the final saved view reference removes the stored value. Row edits and undo refresh affected stored values in the same transaction and announce affected page-only cells. Agent queries can use computed filters/sorts after a saved view has initialized them. Restricted related inputs produce a cell error; SQL predicates that depend on restricted databases are refused. Stored `now()` values use the most recent input refresh time; reading a page evaluates `now()` again.

JSON exports include formula definitions and canonical relation IDs. Derived values are omitted because they can be rebuilt. “Include related databases” bundles up to 50 accessible databases, preserving database IDs, property IDs and both sides' row IDs. CSV relation columns accept comma-separated exact titles or IDs; duplicate titles require IDs.
