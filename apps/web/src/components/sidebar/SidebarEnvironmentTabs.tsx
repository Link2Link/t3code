import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SidebarEnvironmentTab } from "./sidebarEnvironmentScope";

export interface SidebarEnvironmentTabsProps {
  readonly environments: ReadonlyArray<SidebarEnvironmentTab>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId | null) => void;
}

const TAB_CLASS_NAME =
  "flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const ACTIVE_TAB_CLASS_NAME =
  "bg-sidebar-row-active text-sidebar-foreground shadow-xs ring-1 ring-inset ring-sidebar-border/70";
const INACTIVE_TAB_CLASS_NAME =
  "text-sidebar-muted-foreground hover:bg-sidebar-row-hover/60 hover:text-sidebar-foreground";

export const SidebarEnvironmentTabs = memo(function SidebarEnvironmentTabs({
  environments,
  selectedEnvironmentId,
  environmentMachineById,
  onSelectEnvironment,
}: SidebarEnvironmentTabsProps) {
  const gt = useGT();
  if (environments.length <= 1) return null;

  const allLabel = gt({ context: "sidebar environment tab for all machines" })`All`;
  const values: ReadonlyArray<EnvironmentId | null> = [
    null,
    ...environments.map((environment) => environment.environmentId),
  ];

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = values.indexOf(selectedEnvironmentId);
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % values.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + values.length) % values.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = values.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextValue = values[nextIndex] ?? null;
    onSelectEnvironment(nextValue);
    const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const target = tabs[nextIndex];
    target?.focus();
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const viewport = event.currentTarget.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!viewport || viewport.scrollWidth <= viewport.clientWidth) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    viewport.scrollLeft += event.deltaY;
  };

  return (
    <ScrollArea
      hideScrollbars
      scrollFade
      scrollFadePadding={false}
      focusRing={false}
      viewportTabIndex={-1}
      className="h-auto w-full [&>[data-slot=scroll-area-viewport]]:[--fade-size:1rem]"
    >
      <div
        role="tablist"
        aria-label={gt`Connected environments`}
        data-testid="sidebar-environment-tabs"
        onKeyDown={handleKeyDown}
        onWheel={handleWheel}
        className="flex w-max min-w-full items-center gap-0.5 rounded-lg bg-sidebar-control-surface/60 p-0.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={selectedEnvironmentId === null}
          tabIndex={selectedEnvironmentId === null ? 0 : -1}
          data-environment-tab="all"
          onClick={(event) => {
            onSelectEnvironment(null);
            event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
          }}
          className={cn(
            TAB_CLASS_NAME,
            selectedEnvironmentId === null ? ACTIVE_TAB_CLASS_NAME : INACTIVE_TAB_CLASS_NAME,
          )}
        >
          <span>{allLabel}</span>
        </button>
        {environments.map((environment) => {
          const isSelected = selectedEnvironmentId === environment.environmentId;
          const machineKind = environmentMachineById.get(environment.environmentId) ?? "server";
          return (
            <SharedTooltipTrigger
              key={environment.environmentId}
              label={environment.label}
              side="bottom"
              render={
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  data-environment-tab={environment.environmentId}
                  onClick={(event) => {
                    onSelectEnvironment(environment.environmentId);
                    event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                  }}
                  className={cn(
                    TAB_CLASS_NAME,
                    isSelected ? ACTIVE_TAB_CLASS_NAME : INACTIVE_TAB_CLASS_NAME,
                  )}
                />
              }
            >
              <EnvironmentMachineIcon
                aria-hidden
                kind={machineKind}
                className={cn("size-3 shrink-0", isSelected ? "opacity-90" : "opacity-65")}
              />
              <span className="max-w-28 truncate">{environment.label}</span>
            </SharedTooltipTrigger>
          );
        })}
      </div>
    </ScrollArea>
  );
});
