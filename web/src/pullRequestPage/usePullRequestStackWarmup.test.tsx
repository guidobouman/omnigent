import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StackNode, StackParse } from "@/lib/pullRequestStacks/stackModel";
import {
  STACK_WARMUP_CHANGES_PHASE,
  STACK_WARMUP_DETAILS_PHASE,
  STACK_WARMUP_GAP_MS,
  STACK_WARMUP_IN_FLIGHT,
} from "@/lib/pullRequestStacks/stackWarmup";
import type * as UsePullRequestsModule from "@/newPullRequestPage/hooks/usePullRequests";
import {
  pullRequestChangedFilesQueryOptions,
  pullRequestDiffQueryOptions,
  pullRequestInfoQueryOptions,
} from "@/newPullRequestPage/hooks/usePullRequests";

import type { PullRequestStackView } from "./usePullRequestStack";
import {
  hostReadAheadHolds,
  resetStackWarmupQueues,
  STACK_WARMUP_MEMBERS,
  stackWarmupMembers,
  stackWarmupReads,
  usePullRequestStackWarmup,
} from "./usePullRequestStackWarmup";

const SESSION = "s-stack";
const CONTEXT = {
  conversationId: SESSION,
  hostServeable: true,
  sessionFree: null,
  retry: () => false,
};

// The session's host, as the reads ahead reach it: each call by what it reads and for which PR.
const host = vi.hoisted(() => ({
  calls: [] as { read: string; url: string; revision?: string; at: number }[],
  inFlight: 0,
  mostInFlight: 0,
  failing: false,
  /** Answers wait for `release` while set, so a test can act with reads still out. */
  held: false,
  waiting: [] as (() => void)[],
  release() {
    for (const answer of this.waiting.splice(0)) answer();
  },
  async answer<T>(read: string, url: string, value: T, revision?: string): Promise<T> {
    this.calls.push({ read, url, revision, at: Date.now() });
    this.inFlight += 1;
    this.mostInFlight = Math.max(this.mostInFlight, this.inFlight);
    try {
      if (this.held) {
        await new Promise<void>((resolve) => {
          this.waiting.push(resolve);
        });
      }
      if (this.failing) throw new Error("GitHub could not load the PR. Refresh to retry.");
      return value;
    } finally {
      this.inFlight -= 1;
    }
  },
}));
const v2 = vi.hoisted(() => ({ on: true }));

vi.mock("@/lib/workspaceSurfaces", () => ({ usePullRequestsV2: () => v2.on }));
// The reads keep their real keys, so a read ahead lands where each member's own view looks;
// only the host behind them is this test's.
vi.mock("@/newPullRequestPage/hooks/usePullRequests", async (importOriginal) => {
  const real = await importOriginal<typeof UsePullRequestsModule>();
  const revisionOf = (number: number) => `base-${number}:head-${number}`;
  return {
    ...real,
    usePullRequestQueryContext: () => CONTEXT,
    pullRequestInfoQueryOptions: (...args: Parameters<typeof real.pullRequestInfoQueryOptions>) => {
      const options = real.pullRequestInfoQueryOptions(...args);
      const url = args[1]!.prUrl!;
      const number = Number(url.split("/").pop());
      const [base_sha, head_sha] = revisionOf(number).split(":");
      return {
        ...options,
        queryFn: () => host.answer("info", url, { pr: { url, base_sha, head_sha } } as never),
      };
    },
    pullRequestChangedFilesQueryOptions: (
      ...args: Parameters<typeof real.pullRequestChangedFilesQueryOptions>
    ) => ({
      ...real.pullRequestChangedFilesQueryOptions(...args),
      queryFn: () => host.answer("files", args[1]!, { files: [] } as never, args[2]),
    }),
    pullRequestDiffQueryOptions: (
      ...args: Parameters<typeof real.pullRequestDiffQueryOptions>
    ) => ({
      ...real.pullRequestDiffQueryOptions(...args),
      queryFn: () => host.answer("patch", args[1]!, { patch: "" } as never, args[2]),
    }),
  };
});

const urlOf = (number: number) => `https://github.com/acme/app/pull/${number}`;

/** A straight stack of `count` PRs from 100 up, read as PR `self`'s. */
function stackOf(count: number, self: number, subtab?: "changes"): PullRequestStackView {
  const nodes: StackNode[] = Array.from({ length: count }, (_, index) => ({
    depth: index,
    parentIndex: index === 0 ? null : index - 1,
    branch: `stack/${100 + index}`,
    ref: {
      url: urlOf(100 + index),
      host: "github.com",
      repository: "acme/app",
      number: 100 + index,
    },
    external: false,
    markers: { current: 100 + index === self, merged: false },
  }));
  const parse = {
    format: "example-stack",
    nodes,
    dependency: null,
    selfIndex: self - 100,
    trust: "tolerated",
    tolerances: [],
  } as StackParse;
  return { parse, ...(subtab ? { subtab } : {}) } as PullRequestStackView;
}

/** Let `ms` of real time pass, as the queue paces by it. */
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

let queryClient: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const calls = () => host.calls.map(({ read, url }) => `${read} ${url.split("/").pop()}`);

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host.calls = [];
  host.inFlight = 0;
  host.mostInFlight = 0;
  host.failing = false;
  host.held = false;
  host.waiting = [];
  v2.on = true;
  resetStackWarmupQueues();
});

afterEach(() => {
  host.release();
  vi.useRealTimers();
  queryClient.clear();
});

describe("stackWarmupMembers", () => {
  const numbers = (urls: string[]) => urls.map((url) => Number(url.split("/").pop()));
  const every = () => true;

  it("reads the two nearest on each side of the open PR, nearest first", () => {
    expect(STACK_WARMUP_MEMBERS).toBe(4);
    expect(numbers(stackWarmupMembers(stackOf(9, 104).parse, every))).toEqual([103, 105, 102, 106]);
  });

  it("fills from the side with more when the other has fewer than two", () => {
    expect(numbers(stackWarmupMembers(stackOf(7, 100).parse, every))).toEqual([101, 102, 103, 104]);
    expect(numbers(stackWarmupMembers(stackOf(7, 101).parse, every))).toEqual([100, 102, 103, 104]);
    expect(numbers(stackWarmupMembers(stackOf(7, 106).parse, every))).toEqual([105, 104, 103, 102]);
  });

  it("counts only members this view reads, so an unlinked one leaves its place to the next", () => {
    const unlinked = new Set([urlOf(103), urlOf(105)]);
    const linked = (url: string) => !unlinked.has(url);
    expect(numbers(stackWarmupMembers(stackOf(9, 104).parse, linked))).toEqual([
      102, 106, 101, 107,
    ]);
  });
});

describe("stackWarmupReads", () => {
  const readsFor = (members: number[], until?: AbortSignal) =>
    stackWarmupReads(members.map(urlOf), {
      queryClient,
      context: CONTEXT,
      holdKey: SESSION,
      until,
    });

  it("reads each member's details first, then its files and patch at the revision they give", async () => {
    const [nearest, farther] = readsFor([101, 102]);
    expect([nearest!.phase, farther!.phase]).toEqual([
      STACK_WARMUP_DETAILS_PHASE,
      STACK_WARMUP_DETAILS_PHASE,
    ]);
    expect([nearest!.rank, farther!.rank]).toEqual([0, 1]);

    const changes = await nearest!.run();
    expect(changes.map((read) => [read.phase, read.member])).toEqual([
      [STACK_WARMUP_CHANGES_PHASE, urlOf(101)],
      [STACK_WARMUP_CHANGES_PHASE, urlOf(101)],
    ]);
    await Promise.all(changes.map((read) => read.run()));
    expect(host.calls.map(({ read, revision }) => [read, revision])).toEqual([
      ["info", undefined],
      ["files", "base-101:head-101"],
      ["patch", "base-101:head-101"],
    ]);
    // Each answer is where the member's own view reads it.
    const revision = "base-101:head-101";
    expect(
      queryClient.getQueryData(
        pullRequestInfoQueryOptions(CONTEXT, { prUrl: urlOf(101) }).queryKey,
      ),
    ).toBeDefined();
    expect(
      queryClient.getQueryData(
        pullRequestChangedFilesQueryOptions(SESSION, urlOf(101), revision).queryKey,
      ),
    ).toBeDefined();
    expect(
      queryClient.getQueryData(pullRequestDiffQueryOptions(SESSION, urlOf(101), revision).queryKey),
    ).toBeDefined();
  });

  it("needs no request for what's already read and fresh", async () => {
    const [details] = readsFor([101]);
    await Promise.all((await details!.run()).map((read) => read.run()));
    const [again] = readsFor([101]);
    expect(again!.settled()).toBe(true);
    for (const read of await again!.run()) expect(read.settled()).toBe(true);
  });

  it("holds reads through the host after one fails, until one answers after the hold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    host.failing = true;
    const [details] = readsFor([101]);
    await expect(details!.run()).rejects.toThrow();
    const until = hostReadAheadHolds.heldUntil(SESSION);
    expect(until).toBeGreaterThan(Date.now());
    // Only this session's host waits.
    expect(hostReadAheadHolds.heldUntil("s-other")).toBeNull();

    // After the hold, the next read answers, and nothing holds the host any more.
    vi.setSystemTime(until! + 1);
    host.failing = false;
    await readsFor([101])[0]!.run();
    expect(hostReadAheadHolds.phase(SESSION)).toBeNull();
  });

  it("doesn't hold the host for a read it let go of", async () => {
    host.held = true;
    const stop = new AbortController();
    const running = readsFor([101], stop.signal)[0]!.run();
    await waitFor(() => expect(host.calls).toHaveLength(1));
    stop.abort();
    await expect(running).rejects.toThrow();
    expect(hostReadAheadHolds.heldUntil(SESSION)).toBeNull();
  });
});

describe("usePullRequestStackWarmup", () => {
  const everyMember = () => true;
  const render = (props: {
    stack: PullRequestStackView | null;
    active: boolean;
    readable?: (url: string) => boolean;
  }) =>
    renderHook(
      (current) =>
        usePullRequestStackWarmup({
          readable: everyMember,
          ...current,
          conversationId: SESSION,
        }),
      { initialProps: props, wrapper },
    );

  it("reads the other members ahead, nearest first, two at a time and spaced out", async () => {
    // PR 101 of 100–102: 100 below it, then 102 on top.
    render({ stack: stackOf(3, 101), active: true });
    await waitFor(() => expect(host.calls).toHaveLength(6), { timeout: 5_000 });
    expect(calls().slice(0, 2)).toEqual(["info 100", "info 102"]);
    expect(calls().slice(2).sort()).toEqual(["files 100", "files 102", "patch 100", "patch 102"]);
    expect(host.mostInFlight).toBeLessThanOrEqual(STACK_WARMUP_IN_FLIGHT);
    const starts = host.calls.map(({ at }) => at);
    for (let index = 1; index < starts.length; index += 1) {
      // The queue spaces its requests at least this far apart (timers may fire a little early).
      expect(starts[index]! - starts[index - 1]!).toBeGreaterThanOrEqual(STACK_WARMUP_GAP_MS - 20);
    }
  }, 10_000);

  it("reads nothing ahead without Pull Requests v2, or for a PR outside a stack", async () => {
    v2.on = false;
    render({ stack: stackOf(3, 101), active: true });
    v2.on = true;
    render({ stack: null, active: true });
    await pause(STACK_WARMUP_GAP_MS * 2);
    expect(host.calls).toEqual([]);
  });

  it("reads only the members this view shows, as its session links them", async () => {
    // PR 100 of 100–102, in a view where only 101 is linked: 102 is left to its own view.
    const linked = (url: string) => url === urlOf(101);
    const view = render({ stack: stackOf(3, 100), active: true, readable: linked });
    await waitFor(() => expect(host.calls).toHaveLength(3), { timeout: 3_000 });
    await pause(STACK_WARMUP_GAP_MS * 2);
    expect(calls().sort()).toEqual(["files 101", "info 101", "patch 101"]);
    expect(view.result.current(urlOf(102))).toBeNull();
  });

  it("stops reading ahead once the view stops showing, letting go of what's waiting", async () => {
    host.held = true;
    const view = render({ stack: stackOf(3, 101), active: true });
    await waitFor(() => expect(host.calls).toHaveLength(2), { timeout: 3_000 });
    view.rerender({ stack: stackOf(3, 101), active: false });
    act(() => host.release());
    await pause(STACK_WARMUP_GAP_MS * 3);
    // The two details reads were out already; nothing after them went.
    expect(calls()).toEqual(["info 100", "info 102"]);
  }, 10_000);

  it("stops reading ahead once the window is hidden, letting go of what's waiting", async () => {
    let visibility: DocumentVisibilityState = "visible";
    const shown = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    try {
      host.held = true;
      render({ stack: stackOf(3, 101), active: true });
      await waitFor(() => expect(host.calls).toHaveLength(2), { timeout: 3_000 });
      act(() => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => host.release());
      await pause(STACK_WARMUP_GAP_MS * 3);
      // The two details reads were out already; their files and patches never went.
      expect(calls()).toEqual(["info 100", "info 102"]);
    } finally {
      shown.mockRestore();
    }
  }, 10_000);

  it("moves a member's reads first while the user rests on its row", async () => {
    // PR 100 of 100–103 reads 101, 102, then 103; resting on 103 moves it ahead.
    const view = render({ stack: stackOf(4, 100), active: true });
    const endInterest = view.result.current(urlOf(103));
    expect(endInterest).toBeTypeOf("function");
    await waitFor(() => expect(host.calls.length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(calls()[0]).toBe("info 103");
    endInterest!();
    // A PR outside the stack has nothing to move.
    expect(view.result.current(urlOf(200))).toBeNull();
  });
});
