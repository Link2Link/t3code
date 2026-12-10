import type { EnvironmentId } from "@t3tools/contracts";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";

export interface SidebarEnvironmentTab {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Active connected environments in catalog (pinned-first) order. */
export function resolveSidebarEnvironmentTabs(input: {
  readonly environments: ReadonlyArray<SidebarEnvironmentTab>;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): ReadonlyArray<SidebarEnvironmentTab> {
  if (input.connectedEnvironmentIds.length === 0) return [];
  const connected = new Set(input.connectedEnvironmentIds);
  return input.environments.filter((environment) => connected.has(environment.environmentId));
}

/**
 * Only applies a persisted environment tab while at least two connected environments exist and
 * the persisted environment is currently connected. Leaving the persisted value untouched lets
 * a temporarily reconnecting machine's tab resume once it returns.
 */
export function resolveActiveSidebarEnvironmentScope(input: {
  readonly persistedEnvironmentId: string | null;
  readonly connectedEnvironments: ReadonlyArray<Pick<SidebarEnvironmentTab, "environmentId">>;
}): EnvironmentId | null {
  if (input.connectedEnvironments.length <= 1 || input.persistedEnvironmentId === null) {
    return null;
  }
  const match = input.connectedEnvironments.find(
    (environment) => environment.environmentId === input.persistedEnvironmentId,
  );
  return match?.environmentId ?? null;
}

/** Narrows sidebar project groups so only projects belonging to `environmentId` remain. */
export function filterSidebarProjectGroupsByEnvironment(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
  environmentId: EnvironmentId | null,
  primaryEnvironmentId: EnvironmentId | null,
): ReadonlyArray<SidebarProjectSnapshot> {
  if (environmentId === null) return groups;
  const filtered: Array<SidebarProjectSnapshot> = [];
  for (const group of groups) {
    const members = group.memberProjects.filter((member) => member.environmentId === environmentId);
    if (members.length === 0) continue;
    const memberProjectRefs = group.memberProjectRefs.filter(
      (projectRef) => projectRef.environmentId === environmentId,
    );
    const representative = members.find((member) => member.archivedAt == null) ?? members[0]!;
    const isPrimary = primaryEnvironmentId !== null && environmentId === primaryEnvironmentId;
    filtered.push({
      ...group,
      ...representative,
      projectKey: group.projectKey,
      displayName: group.displayName,
      groupedProjectCount: members.length,
      environmentPresence: isPrimary ? "local-only" : "remote-only",
      memberProjects: members,
      memberProjectRefs,
      remoteEnvironmentLabels:
        isPrimary || !representative.environmentLabel ? [] : [representative.environmentLabel],
      pinned: members.some((member) => member.pinnedAt != null),
      archived: members.every((member) => member.archivedAt != null),
    });
  }
  return filtered;
}
