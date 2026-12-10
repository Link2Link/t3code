import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import {
  filterSidebarProjectGroupsByEnvironment,
  resolveActiveSidebarEnvironmentScope,
  resolveSidebarEnvironmentTabs,
} from "./sidebarEnvironmentScope";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const ENV_OFFLINE = EnvironmentId.make("env-offline");

function makeMember(input: {
  environmentId: EnvironmentId;
  id: string;
  title: string;
  environmentLabel: string;
  pinnedAt?: string | null;
  archivedAt?: string | null;
}): SidebarProjectSnapshot["memberProjects"][number] {
  return {
    id: ProjectId.make(input.id),
    environmentId: input.environmentId,
    title: input.title,
    workspaceRoot: `/work/${input.title}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    pinnedAt: input.pinnedAt ?? null,
    archivedAt: input.archivedAt ?? null,
    physicalProjectKey: `${input.environmentId}:${input.id}`,
    environmentLabel: input.environmentLabel,
  };
}

describe("sidebarEnvironmentScope", () => {
  it("lists only connected environments in catalog order", () => {
    const tabs = resolveSidebarEnvironmentTabs({
      environments: [
        { environmentId: ENV_REMOTE, label: "GPU-Server" },
        { environmentId: ENV_OFFLINE, label: "Offline-Box" },
        { environmentId: ENV_LOCAL, label: "AgentPC" },
      ],
      connectedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
    });
    expect(tabs).toEqual([
      { environmentId: ENV_REMOTE, label: "GPU-Server" },
      { environmentId: ENV_LOCAL, label: "AgentPC" },
    ]);
  });

  it("applies persisted environment scope only when multiple environments are connected", () => {
    expect(
      resolveActiveSidebarEnvironmentScope({
        persistedEnvironmentId: ENV_REMOTE,
        connectedEnvironments: [{ environmentId: ENV_REMOTE }],
      }),
    ).toBeNull();

    expect(
      resolveActiveSidebarEnvironmentScope({
        persistedEnvironmentId: ENV_OFFLINE,
        connectedEnvironments: [{ environmentId: ENV_LOCAL }, { environmentId: ENV_REMOTE }],
      }),
    ).toBeNull();

    expect(
      resolveActiveSidebarEnvironmentScope({
        persistedEnvironmentId: ENV_REMOTE,
        connectedEnvironments: [{ environmentId: ENV_LOCAL }, { environmentId: ENV_REMOTE }],
      }),
    ).toBe(ENV_REMOTE);
  });

  it("narrows cross-environment project groups to the selected environment", () => {
    const sharedLocal = makeMember({
      environmentId: ENV_LOCAL,
      id: "proj-local-shared",
      title: "t3code",
      environmentLabel: "AgentPC",
      pinnedAt: "2026-01-02T00:00:00.000Z",
    });
    const sharedRemote = makeMember({
      environmentId: ENV_REMOTE,
      id: "proj-remote-shared",
      title: "t3code",
      environmentLabel: "GPU-Server",
      archivedAt: "2026-01-03T00:00:00.000Z",
    });
    const localOnly = makeMember({
      environmentId: ENV_LOCAL,
      id: "proj-local-only",
      title: "notes",
      environmentLabel: "AgentPC",
    });

    const groups: SidebarProjectSnapshot[] = [
      {
        ...sharedLocal,
        projectKey: "repo:t3code",
        displayName: "t3code",
        groupedProjectCount: 2,
        environmentPresence: "mixed",
        allRemoteMembersAreDesktopLocal: false,
        allRemoteMembersAreWsl: false,
        memberProjects: [sharedLocal, sharedRemote],
        memberProjectRefs: [
          { environmentId: ENV_LOCAL, projectId: sharedLocal.id },
          { environmentId: ENV_REMOTE, projectId: sharedRemote.id },
        ],
        remoteEnvironmentLabels: ["GPU-Server"],
        pinned: true,
        archived: false,
      },
      {
        ...localOnly,
        projectKey: "project:local-only",
        displayName: "notes",
        groupedProjectCount: 1,
        environmentPresence: "local-only",
        allRemoteMembersAreDesktopLocal: false,
        allRemoteMembersAreWsl: false,
        memberProjects: [localOnly],
        memberProjectRefs: [{ environmentId: ENV_LOCAL, projectId: localOnly.id }],
        remoteEnvironmentLabels: [],
        pinned: false,
        archived: false,
      },
    ];

    const remoteGroups = filterSidebarProjectGroupsByEnvironment(groups, ENV_REMOTE, ENV_LOCAL);
    expect(remoteGroups).toHaveLength(1);
    expect(remoteGroups[0]).toMatchObject({
      projectKey: "repo:t3code",
      environmentId: ENV_REMOTE,
      id: sharedRemote.id,
      groupedProjectCount: 1,
      environmentPresence: "remote-only",
      remoteEnvironmentLabels: ["GPU-Server"],
      pinned: false,
      archived: true,
      memberProjectRefs: [{ environmentId: ENV_REMOTE, projectId: sharedRemote.id }],
    });
  });
});
