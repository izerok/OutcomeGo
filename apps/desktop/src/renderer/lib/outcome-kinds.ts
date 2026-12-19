import {
  OUTCOME_KINDS,
  OUTCOME_STATUSES_BY_KIND,
  type OutcomeKind,
  type OutcomeStatus,
} from "@outcomego/contracts/outcome-state";

export const OUTCOME_KIND_FILTERS = ["all", ...OUTCOME_KINDS] as const;
export type OutcomeKindFilter = (typeof OUTCOME_KIND_FILTERS)[number];
export { FINISHED_GOAL_STATUSES, GOAL_OUTCOME_KINDS, GOAL_OUTCOME_STATUSES, OPEN_GOAL_STATUSES } from "@outcomego/contracts/outcome-state";
export const ALL_OUTCOME_KINDS = [...OUTCOME_KINDS] as const satisfies readonly OutcomeKind[];

export const ALL_OUTCOME_STATUSES: readonly OutcomeStatus[] = [
  ...new Set(ALL_OUTCOME_KINDS.flatMap((kind): readonly OutcomeStatus[] => OUTCOME_STATUSES_BY_KIND[kind])),
];
