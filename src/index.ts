// The package's public surface: the database interface, plan moves per schema
// delta, the plan lint, key groups, and production-shape statistics.

export { explainAll, explainSql } from "./database";
export type {
  NamedQuery,
  PlanDatabase,
  PlanQuery,
  PlanRow,
  PlanStatement,
} from "./database";
export * from "./index-walk-plans";
export {
  hasStructurallyBoundedResult,
  keyGroupId,
  qKeyGroups,
} from "./key-groups";
export type { KeyGroup, KeyGroupContext } from "./key-groups";
export {
  acknowledgementDrift,
  formatPlanPairs,
  measuredMoves,
  movedQueries,
  planSweep,
  renderPlanMovesModule,
  unplannableQueries,
} from "./plan-delta";
export type {
  AcknowledgementDrift,
  PlanMove,
  PlanMovesModuleOptions,
  PlanPairLabels,
} from "./plan-delta";
export {
  parseSearchRow,
  partialIndexBoundsWorkingSet,
  planVirtualTableSources,
  qRangeSearchFindings,
  qScanFindings,
} from "./plan-lint";
export type {
  ConstraintTerm,
  PlanLintRule,
  QueryPlanFinding,
  ScanRuleContext,
  SearchRow,
} from "./plan-lint";
export * from "./stats";
