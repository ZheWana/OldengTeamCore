export function segments<K extends string>(parent: HTMLElement, labels: Record<K,string>, selected: K,
  change: (key: K)=>void, icon?: (button: HTMLButtonElement, key: K)=>void): void {
  const bar = parent.createDiv({cls:"tc-client-segments"});
  for (const key of Object.keys(labels) as K[]) {
    const button = bar.createEl("button", {type:"button", attr:{"data-choice":key, "aria-pressed":String(key===selected)}});
    icon?.(button,key);
    button.createSpan({text:labels[key]});
    button.onclick = () => {
      if (key===selected) return;
      selected = key;
      bar.querySelectorAll("button").forEach(item=>item.setAttr("aria-pressed",String(item===button)));
      change(key);
    };
  }
}
