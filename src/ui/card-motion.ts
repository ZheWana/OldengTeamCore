export class CardMotion {
  private finish?: () => void;
  private entered = false;
  closing = false;

  constructor(private readonly root: HTMLElement) {}

  enter(): void {
    if (this.entered || this.closing) return;
    this.entered = true;
    this.play("entering", () => {});
  }

  capture(): number {
    if (!this.entered || this.closing || !this.root.isConnected) return 0;
    this.finish?.();
    return Math.round(this.root.getBoundingClientRect().height);
  }

  morph(fromHeight: number, done?: () => void): void {
    const root = this.root;
    const win = root.ownerDocument.defaultView;
    if (!fromHeight || this.closing || !win || !root.isConnected || win.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      root.style.removeProperty("height");
      done?.();
      return;
    }
    this.finish?.();
    root.style.removeProperty("height");
    const toHeight = Math.round(root.getBoundingClientRect().height || root.scrollHeight);
    if (!toHeight || Math.abs(toHeight - fromHeight) < 2) {
      done?.();
      return;
    }
    const onEnd = (event: TransitionEvent) => {
      if (event.target === root && event.propertyName === "height") finish();
    };
    const finish = () => {
      win.clearTimeout(timer);
      root.removeEventListener("transitionend", onEnd);
      root.classList.remove("is-morphing");
      root.style.removeProperty("height");
      this.finish = undefined;
      done?.();
    };
    const timer = win.setTimeout(finish, 380);
    this.finish = finish;
    root.style.height = `${fromHeight}px`;
    root.classList.add("is-morphing");
    void root.offsetHeight;
    root.addEventListener("transitionend", onEnd);
    root.style.height = `${toHeight}px`;
  }

  close(done: () => void): void {
    if (this.closing) return;
    this.finish?.();
    this.root.style.removeProperty("height");
    this.closing = true;
    this.root.inert = true;
    this.play("closing", done);
  }

  flush(): void { this.finish?.(); }

  private play(phase: "entering" | "closing", done: () => void): void {
    const root = this.root;
    const win = root.ownerDocument.defaultView;
    if (!win || !root.isConnected || win.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      done();
      return;
    }
    const onEnd = (event: AnimationEvent) => {
      if (event.target === root && event.animationName === `tc-ai-${phase}`) finish();
    };
    const finish = () => {
      win.clearTimeout(timer);
      root.removeEventListener("animationend", onEnd);
      root.classList.remove(`is-${phase}`);
      this.finish = undefined;
      done();
    };
    const timer = win.setTimeout(finish, 460);
    this.finish = finish;
    root.addEventListener("animationend", onEnd);
    root.classList.add(`is-${phase}`);
  }
}
