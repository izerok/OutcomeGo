/** specs/020-统筹群模式: relay groups keep the small roster, coordinated groups scale up. */
export type GroupMode = "relay" | "coordinated";
export type GroupWakePolicy = "chief_first" | "all_turns";

export const GROUP_MEMBER_LIMIT = 6;
export const COORDINATED_GROUP_MEMBER_LIMIT = 24;

export const groupMemberLimit = (mode: GroupMode | null | undefined): number =>
  mode === "coordinated" ? COORDINATED_GROUP_MEMBER_LIMIT : GROUP_MEMBER_LIMIT;

/** The coordination fields a create-group call carries (contracts CreateGroupInput). */
export interface GroupCoordinationInput {
  groupMode: GroupMode;
  coordinatorBotId: string | null;
  wakePolicy: GroupWakePolicy;
}

export const toggleBoundedSelection = <Value>(
  current: readonly Value[],
  value: Value,
  { min = 0, max = Number.POSITIVE_INFINITY }: { min?: number; max?: number } = {}
): readonly Value[] => {
  const index = current.indexOf(value);
  if (index >= 0) {
    if (current.length <= Math.max(0, Math.trunc(min))) return current;
    return current.filter((_candidate, candidateIndex) => candidateIndex !== index);
  }
  if (current.length >= Math.max(0, Math.trunc(max))) return current;
  return [...current, value];
};
