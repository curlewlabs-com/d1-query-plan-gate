// The package's public surface: the database interface, plan moves per schema
// delta, the plan lint, and production-shape statistics.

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
export * from "./plan-lint";
export * from "./stats";
