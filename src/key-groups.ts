// The key-group engine identifies the index key groups a bounded-result
// statement seeks. The plan says which predicates became seek keys, but a
// read returning one row after walking an accumulating group looks like one
// that walks almost nothing. The extracted identity lets a caller keep the
// evidence for each group's bound in a reviewed roster.

import type { IndexWalkPlanRow } from "./index-walk-plans";
import { group, parseSearchRow, resolvePlanTables } from "./plan-lint";

export interface KeyGroup {
  // Present on a group with post-seek filters measured by explainIndexWalks.
  residual?: readonly string[];
  table: string;
  index: string;
  constraint: string;
  // The index's partial predicate, or undefined for a full index. Part of the
  // key: a seek's bound can rest entirely on the predicate, and dropping one
  // changes neither the index name nor the constraint paren, so an entry keyed
  // without it would keep excusing a walk the predicate no longer bounds.
  partialPredicate?: string;
}

export interface KeyGroupContext {
  userTableNames: ReadonlySet<string>;
  uniqueIndexNames: ReadonlySet<string>;
  // Partial-index predicates by index name, normalized to single spaces. Absent
  // for a full index.
  partialIndexPredicates: ReadonlyMap<string, string>;
  // UNIQUE indexes with a key column that admits NULL. SQLite's UNIQUE lets
  // any number of rows share a key holding a NULL, and the plan prints an
  // `IS NULL` (or `IS ?`) term exactly like an equality, `col=?`, so a fully
  // matched key on one of these can be a group, not a row.
  nullableKeyIndexNames: ReadonlySet<string>;
  // Named columns per index. An index carrying an EXPRESSION column is absent
  // here: pragma_index_info reports a NULL name for one, so its column set
  // cannot be matched against the constraint's terms and the pinned test below
  // must fail closed rather than guess.
  indexNamedColumnCounts: ReadonlyMap<string, number>;
}

// The key a roster entry is written against. Contains the constraint paren
// because that is the whole point: re-key the index under a read and the paren
// changes, so the entry that justified the old walk stops matching and the gate
// fails instead of inheriting an excuse nobody re-examined.
export function keyGroupId(group: KeyGroup): string {
  const index =
    group.partialPredicate === undefined
      ? group.index
      : `${group.index} WHERE ${group.partialPredicate}`;
  const id = `${group.table} | ${index} | (${group.constraint})`;
  return group.residual?.length
    ? `${id} | filters ${group.residual.join(", ")}`
    : id;
}

// The SQL with its string literals and comments blanked, for a check whose
// MATCH grants an exemption: `GROUP BY` inside a literal must not take an
// aggregate out of the key groups. Checks whose match adds a finding read the
// raw text instead, since stripping there could only remove one.
//
// One pass of SQLite's lexer for the classes involved: '...' with '' inside,
// -- to the end of the line, /* ... */. Each literal or comment becomes one
// space. An unterminated literal or block comment runs to the end of the
// text, as SQLite's tokenizer reads it - and a pattern that looked for its
// close from every later start instead would take time quadratic in the
// text's length.
function withoutLiteralsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql.charAt(i);
    let end = -1;
    if (c === "'") {
      let j = i + 1;
      end = sql.length;
      while (j < sql.length) {
        const quote = sql.indexOf("'", j);
        if (quote < 0) break;
        if (sql[quote + 1] === "'") {
          j = quote + 2;
        } else {
          end = quote + 1;
          break;
        }
      }
    } else if (c === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i + 2);
      end = newline < 0 ? sql.length : newline;
    } else if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      end = close < 0 ? sql.length : close + 2;
    }
    if (end < 0) {
      out += c;
      i += 1;
    } else {
      out += " ";
      i = end;
    }
  }
  return out;
}

// A statement whose result set is structurally bounded regardless of how much
// data it walks: a LIMIT with a literal count, or a bare aggregate with no
// GROUP BY (one row out, whatever came in). That gap - bounded result over an
// unbounded walk - is the cost no EXPLAIN-based reader can price, so it is
// what selects the population.
//
// A LIMIT bound by a parameter is deliberately not this shape: the count comes
// from the caller, so the result is not structurally bounded.
//
// ON A MUTATION, A TOP-LEVEL LIMIT IS A BATCH SIZE, NOT A BOUNDED RESULT. A
// retention sweep ranges over the old end of a table on purpose, deletes what
// it matches so the set shrinks, and caps the batch with LIMIT - the opposite
// of the harm here, and the reason the range rule skips mutations too. But
// that is the LIMIT's doing, not the statement's: a DELETE or UPDATE whose own
// predicate reads a bare aggregate over an accumulating group (a `COUNT(*)`
// cap check, a recomputed `MAX(ts)`) is exactly this shape, and excluding
// every mutation to be rid of the sweeps takes those with it. Scoping the
// exclusion to the LIMIT keeps the sweeps out and lets the rest in.
export function hasStructurallyBoundedResult(sql: string): boolean {
  const isMutation = /^\s*(?:DELETE|UPDATE)\b/i.test(sql);
  if (!isMutation && /\bLIMIT\s+\d+\b/i.test(sql)) return true;
  return (
    /\b(?:COUNT|MAX|MIN|SUM|TOTAL|AVG)\s*\(/i.test(sql) &&
    !/\bGROUP\s+BY\b/i.test(withoutLiteralsAndComments(sql))
  );
}

// Any IS-family comparison - `IS`, `IS NULL`, `IS ?`, `IS NOT DISTINCT FROM`,
// the postfix `ISNULL` - can reach a NULL-holding key while printing as an
// equality in the plan. `IS NOT` and `NOTNULL` match too: reading them as
// harmless would mean parsing the operator, and a match only keeps the group.
function usesIsComparison(sql: string): boolean {
  return /\b(?:IS|ISNULL|NOTNULL)\b/i.test(sql);
}

// The key groups one statement's plan seeks, minus every seek already pinned
// to at most one row. Returns [] for a statement out of scope.
//
// Scope: any statement whose result is structurally bounded, mutations
// included - hasStructurallyBoundedResult is what keeps the retention sweeps
// out, by discounting their batch LIMIT rather than by their statement kind.
// An INSERT's ceiling subqueries and INSERT ... SELECT drivers are reads, and
// so are an UPDATE's.
//
// Second scope rule, borrowed from the SCAN rule for the same reason: only
// tables the statement's SQL NAMES count, so the deferred FK-integrity probes
// SQLite lists for a parent-table write are not enrolled.
export function qKeyGroups(
  sql: string,
  plan: readonly IndexWalkPlanRow[],
  ctx: KeyGroupContext,
): KeyGroup[] {
  if (!hasStructurallyBoundedResult(sql)) return [];
  // Only index access paths carry a key group. A rowid equality reaches one row
  // by definition, and a rowid RANGE is the range rule's upper-bound case -
  // neither is a group whose size someone has to reason about. A bare `PRIMARY
  // KEY` seek is NOT that: it is a WITHOUT ROWID table's key, which may be
  // composite, and a prefix of a composite key matches a group. Every method
  // other than an index or the rowid throws rather than being skipped: a
  // skipped row enrolls nothing, so an AUTOMATIC index, a WITHOUT ROWID key, or
  // a method SQLite adds later would leave the roster without a seeker it never
  // saw.
  const indexRe = /^(?:COVERING\s+)?INDEX\s+(\w+)$/;
  const rowidRe = /^INTEGER\s+PRIMARY\s+KEY$/;
  const { userTableNames, uniqueIndexNames, indexNamedColumnCounts } = ctx;
  const { primaryTables, aliasToTable } = resolvePlanTables(
    sql,
    userTableNames,
  );
  const groups: KeyGroup[] = [];
  for (const row of plan) {
    const search = parseSearchRow(row.detail);
    if (
      search?.constraint === undefined ||
      search.method === undefined ||
      search.terms === undefined
    ) {
      continue;
    }
    const indexMatch = indexRe.exec(search.method);
    if (!indexMatch) {
      if (rowidRe.test(search.method)) continue;
      throw new Error(
        `d1-query-plan-gate has no key-group reading for the access method "${search.method}" in "${row.detail}"; it needs classifying in qKeyGroups before a roster can see its seekers`,
      );
    }
    const { target, constraint } = search;
    const index = group(indexMatch, 1);
    const realTable = userTableNames.has(target)
      ? target
      : aliasToTable.get(target);
    if (realTable === undefined) continue;
    if (!primaryTables.has(realTable)) continue;
    // Pinned to at most one row: the index is UNIQUE and every one of its
    // columns carries an equality term, so the constraint names a key rather
    // than a prefix of one - unless a key column admits NULL and the statement
    // uses an IS-family comparison anywhere, since the plan cannot tell
    // `col IS ?` from `col = ?`. The scan reads the raw text, so a match in a
    // comment keeps the group: that errs toward enrolling it. A UNIQUE index only partly matched (`(a_id=?)` on
    // UNIQUE(a_id, b_id)) pins a group, not a key, so it stays. `<expr>` is
    // left out: an expression column has no name to count against, which is
    // why the index's named-column count is absent below.
    const equalityTerms = search.terms.filter(
      (term) => term.op === "=" && term.column !== "<expr>",
    ).length;
    const namedColumns = indexNamedColumnCounts.get(index);
    const nullSafe =
      !ctx.nullableKeyIndexNames.has(index) || !usesIsComparison(sql);
    if (
      uniqueIndexNames.has(index) &&
      namedColumns !== undefined &&
      equalityTerms >= namedColumns &&
      nullSafe
    ) {
      continue;
    }
    const partialPredicate = ctx.partialIndexPredicates.get(index);
    groups.push({
      ...(row.residual?.length ? { residual: row.residual } : {}),
      table: realTable,
      index,
      constraint,
      ...(partialPredicate === undefined ? {} : { partialPredicate }),
    });
  }
  return groups;
}
