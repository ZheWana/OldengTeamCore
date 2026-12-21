import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { downloadBook } from "../src/ui/reader-download";

function fixture() {
  const { document } = parseHTML("<html><body><div id='viewport'></div></body></html>");
  type Options = string | { text?: string; attr?: Record<string, string> };
  const make = (element: HTMLElement): HTMLElement => {
    const createEl = (tag: string, options?: Options) => {
      const child = document.createElement(tag);
      if (typeof options === "string") child.className = options;
      else {
        if (options?.text) child.textContent = options.text;
        for (const [key, value] of Object.entries(options?.attr ?? {})) child.setAttribute(key, value);
      }
      element.append(child);
      return make(child);
    };
    return Object.assign(element, {
      empty: () => element.replaceChildren(), createEl,
      createDiv: (options?: Options) => createEl("div", options),
      createSpan: (options?: Options) => createEl("span", options)
    });
  };
  return make(document.querySelector("#viewport") as HTMLElement);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe("on-demand reader download card", () => {
  it("shows indeterminate connection state, then real byte progress, then opening state", async () => {
    const viewport = fixture(), done = deferred();
    let report!: (progress: { loaded: number; total: number }) => void;
    const pending = downloadBook(viewport, "人月神话", new AbortController(), progress => {
      report = progress;
      return done.promise;
    }, vi.fn());
    const bar = viewport.querySelector("progress")!;
    expect(viewport.querySelector("strong")?.textContent).toBe("正在下载《人月神话》");
    expect(viewport.querySelector("[role=status]")?.textContent).toBe("正在连接存储服务…");
    expect(bar.hasAttribute("value")).toBe(false);
    report({ loaded: 0, total: 0 });
    expect(bar.hasAttribute("value")).toBe(false);
    report({ loaded: 0, total: 47290778 });
    expect(bar.getAttribute("value")).toBe("0");
    report({ loaded: 13008000, total: 47290778 });
    expect(bar.getAttribute("value")).toBe("13008000");
    expect(bar.getAttribute("max")).toBe("47290778");
    expect(viewport.querySelector("[role=status]")?.textContent).toBe("12.4 MB / 45.1 MB · 28%");
    report({ loaded: 47290777, total: 47290778 });
    expect(viewport.textContent).toContain("99%");
    report({ loaded: 47290778, total: 47290778 });
    expect(viewport.textContent).toContain("100%");
    done.resolve();
    await expect(pending).resolves.toBe(true);
    expect(viewport.textContent).toBe("正在打开电子书…");
  });

  it("cancels only this request, ignores later progress, and offers a fresh retry", async () => {
    const viewport = fixture(), controller = new AbortController(), done = deferred(), second = deferred();
    let retried!: Promise<boolean>;
    const retry = vi.fn(() => {
      retried = downloadBook(viewport, "人月神话", new AbortController(), update => {
        update({ loaded: 1, total: 4 });
        return second.promise;
      }, vi.fn());
    });
    let report!: (progress: { loaded: number; total: number }) => void;
    const pending = downloadBook(viewport, "人月神话", controller, progress => {
      report = progress;
      return done.promise;
    }, retry);
    viewport.querySelector("button")!.click();
    await expect(pending).resolves.toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(viewport.querySelector("[role=status]")?.textContent).toBe("已取消下载");
    expect(viewport.querySelector("button")?.textContent).toBe("重新下载");
    const detail = viewport.querySelector("[role=status]")?.textContent;
    report({ loaded: 10, total: 20 });
    expect(viewport.querySelector("[role=status]")?.textContent).toBe(detail);
    viewport.querySelector("button")!.click();
    expect(retry).toHaveBeenCalledOnce();
    done.resolve();
    report({ loaded: 20, total: 20 });
    expect(viewport.textContent).toContain("25%");
    second.resolve();
    await expect(retried).resolves.toBe(true);
    expect(viewport.textContent).toBe("正在打开电子书…");
  });

  it("releases the abort listener while a previous book is waiting on the sync queue", async () => {
    const viewport = fixture(), controller = new AbortController(), done = deferred();
    const off = vi.spyOn(controller.signal, "removeEventListener");
    const running = downloadBook(viewport, `tc-sha256-${"a".repeat(64)}.epub`, controller, () => done.promise, vi.fn());
    expect(viewport.querySelector("strong")?.textContent).toBe("正在下载电子书");
    controller.abort();
    viewport.textContent = "第二本书";
    await expect(running).resolves.toBe(false);
    expect(off).toHaveBeenCalledWith("abort", expect.any(Function));
    done.resolve();
    expect(viewport.textContent).toBe("第二本书");
  });

  it("shows a retry action after a failed request and does not render a replaced view", async () => {
    const viewport = fixture(), retry = vi.fn();
    await expect(downloadBook(viewport, "本地副本", new AbortController(), async () => { throw new Error("internal detail"); }, retry))
      .resolves.toBe(false);
    expect(viewport.querySelector("[role=status]")?.textContent).toBe("下载失败，请稍后重试");
    expect(viewport.textContent).not.toContain("internal detail");
    viewport.querySelector("button")!.click();
    expect(retry).toHaveBeenCalledOnce();

    const replaced = fixture(), pending = deferred();
    const running = downloadBook(replaced, "航海", new AbortController(), () => pending.promise, vi.fn());
    replaced.empty();
    pending.resolve();
    await expect(running).resolves.toBe(false);
    expect(replaced.textContent).toBe("");
  });
});
