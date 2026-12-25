import { StrictMode } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  serverOverflowRows = 0,
  issueListRows = 0,
  expandedRows = 0,
  expandedAttribute = "data-thread-details-work-time-breakdown",
  measureDetailsCard = () => {},
  sharedRows = 0,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. Compact always takes 50px. */
  rows?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that expanded server lists add, which density ignores. */
  serverOverflowRows?: number;
  /** Rows of 100px that expanded linked issues add, which density ignores. */
  issueListRows?: number;
  /** Rows of 100px that an expanded agent time breakdown or usage limits group adds, which density ignores. */
  expandedRows?: number;
  expandedAttribute?: string;
  measureDetailsCard?: (input: { readonly fullContentHeight: number }) => void;
  /** Rows of 100px shown at every density. */
  sharedRows?: number;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : 50 }}>
                Details for {threadRef.threadId}
              </p>
              {sharedRows > 0 ? <div style={{ height: sharedRows * 100 }} /> : null}
              <button type="button" aria-roledescription="sortable" aria-pressed="false">
                Grip
              </button>
              {density === "full" && automationRows > 0 ? (
                <section data-thread-automations-panel style={{ height: automationRows * 100 }} />
              ) : null}
              {density === "full" && serverOverflowRows > 0 ? (
                <div
                  data-thread-details-server-overflow
                  style={{ height: serverOverflowRows * 100 }}
                />
              ) : null}
              {issueListRows > 0 ? (
                <div data-thread-details-issue-list style={{ height: issueListRows * 100 }} />
              ) : null}
              {density === "full" && expandedRows > 0 ? (
                <div {...{ [expandedAttribute]: "" }} style={{ height: expandedRows * 100 }} />
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it.each([
  ["an agent time breakdown", "data-thread-details-work-time-breakdown"],
  ["a usage limits group", "data-thread-details-usage-limits"],
])("keeps full density when %s expands past the card height", async (_, expandedAttribute) => {
  using fixture = setup();
  const measureDetailsCard = vi.fn<(input: { readonly fullContentHeight: number }) => void>();
  const props = { threadRef: threadB, inline: true, fixture, rows: 3, measureDetailsCard };
  await using screen = await render(<Card {...props} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true));
  const panel = screen.container.querySelector<HTMLElement>('[data-thread-details-panel="inline"]');
  expect(panel?.dataset.density).toBe("full");

  // Expanding pushes total DOM height well past the 400px card placement.
  await screen.rerender(<Card {...props} expandedRows={3} expandedAttribute={expandedAttribute} />);
  await vi.waitFor(() =>
    expect(measureDetailsCard.mock.lastCall?.[0].fullContentHeight).toBeGreaterThanOrEqual(600),
  );
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(panel?.dataset.density).toBe("full");
});

it("returns to full density when content shrinks while compact", async () => {
  using fixture = setup();
  const props = { threadRef: threadB, inline: true, fixture, rows: 3 };
  await using screen = await render(<Card {...props} sharedRows={2} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true));
  const panel = screen.container.querySelector<HTMLElement>('[data-thread-details-panel="inline"]');
  // 300px of full rows plus 200px shared overflows the 400px placement.
  await expect.poll(() => panel?.dataset.density).toBe("compact");

  await screen.rerender(<Card {...props} sharedRows={0} />);
  await expect.poll(() => panel?.dataset.density).toBe("full");
});
