export interface ToolMenuOptions {
  /** Stale copies of the label rendered inside earlier conversation turns, ahead of the menu entry. */
  transcriptCopies?: number;
  /** Sidebar chat links titled with the label, ahead of the menu entry, as ChatGPT names an image chat. */
  sidebarCopies?: number;
  /** How many polls the menu takes to paint, so the entry is absent on the earlier ones. */
  menuAfterPolls?: number;
  /** Whether the menu offers the entry at all. */
  menuEntry?: boolean;
}

/**
 * A `getByText` fake modelling the one thing the live site does to tool selection: a thread that already
 * used a tool renders that tool's label inside its own conversation turn as well as in the menu.
 *
 * The fake nodes answer `closest` the way the page does, so the real predicate runs for real
 * against them rather than being restated here. Each node names the ancestors it sits in, and
 * `closest` matches when one of the selector's comma-separated parts is among them. The transcript copy
 * is shaped as measured on Nov 26 2026: a pill in a `[data-turn-key]` turn with no
 * `conversation-turn` test id and no button.
 */
export function toolMenuText(
  clicks: string[],
  options: ToolMenuOptions = {},
): (text: string) => {
  evaluateAll: (select: (nodes: Element[]) => number) => Promise<number>;
  nth: (index: number) => { click: () => Promise<void> };
} {
  let polls = 0;
  const within = (...ancestors: string[]) => ({
    closest: (selector: string) => (selector.split(",").some((part) => ancestors.includes(part.trim())) ? {} : null),
  });
  const stale = within("[data-turn-key]");
  const sidebar = within("a[href]", "nav");
  const entry = within("button");
  return (text: string) => ({
    evaluateAll: async (select: (nodes: Element[]) => number) => {
      const painted = (options.menuEntry ?? true) && polls >= (options.menuAfterPolls ?? 0);
      polls += 1;
      const nodes = [
        ...Array.from({ length: options.sidebarCopies ?? 0 }, () => sidebar),
        ...Array.from({ length: options.transcriptCopies ?? 0 }, () => stale),
        ...(painted ? [entry] : []),
      ];
      return select(nodes as unknown as Element[]);
    },
    nth: (index: number) => ({
      click: async () => {
        clicks.push(`click:text:${text}@${index}`);
      },
    }),
  });
}

/**
 * An `evaluate` for a fake ChatGPT composer that runs the page-side callback for real, against a node drawing
 * one paragraph per line as the composer measured on Dec 26 2026 does.
 *
 * `paste` receives each pasted text and whether Shift was held, which is what makes the page take it as plain
 * text. The event classes are the few members the callback uses, because Bun has no DOM.
 */
export function composerEvaluate(composer: {
  text: () => string;
  paste: (text: string, plain: boolean) => void;
}): <A, R>(run: (node: Node, argument: A) => R, argument: A) => Promise<R> {
  class FakeEvent {
    constructor(
      readonly type: string,
      init: object,
    ) {
      Object.assign(this, init);
    }
  }
  class FakeDataTransfer {
    private readonly data = new Map<string, string>();
    setData = (type: string, value: string) => void this.data.set(type, value);
    getData = (type: string) => this.data.get(type) ?? "";
  }
  let plain = false;
  const node = {
    get childNodes() {
      return composer
        .text()
        .split("\n")
        .map((line) => ({ nodeType: 3, nodeValue: line }));
    },
    dispatchEvent: (event: { type: string; key?: string; shiftKey?: boolean; clipboardData?: FakeDataTransfer }) => {
      if (event.key === "Shift") plain = event.shiftKey === true;
      if (event.type === "paste") composer.paste(event.clipboardData?.getData("text/plain") ?? "", plain);
      return true;
    },
  } as unknown as Node;
  return async (run, argument) => {
    const page = globalThis as Record<string, unknown>;
    const before = {
      KeyboardEvent: page.KeyboardEvent,
      ClipboardEvent: page.ClipboardEvent,
      DataTransfer: page.DataTransfer,
    };
    Object.assign(page, { KeyboardEvent: FakeEvent, ClipboardEvent: FakeEvent, DataTransfer: FakeDataTransfer });
    try {
      return run(node, argument);
    } finally {
      Object.assign(page, before);
    }
  };
}
