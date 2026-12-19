import { parseEpubXml } from "./epub-xml";

// OPF media types and filename extensions are frequently missing or incorrect.
// Never hand arbitrary archive data to the renderer under a guessed MIME type.
function rasterType(data: Uint8Array): string | undefined {
  const header = String.fromCharCode(...data.subarray(0, 12));
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") return "image/webp";
  if (header.slice(4, 8) === "ftyp") {
    const end = Math.min(new DataView(data.buffer, data.byteOffset).getUint32(0), data.length, 256);
    for (let i = 8; i + 4 <= end; i += 4) {
      if (i !== 12 && /^avi[fs]$/.test(String.fromCharCode(...data.subarray(i, i + 4)))) return "image/avif";
    }
  }
  return undefined;
}

const svgNamespace = "http://www.w3.org/2000/svg";
const shapes = new Set("svg g path circle ellipse line rect polygon polyline text tspan title desc".split(" "));
const attributes = new Set(("viewBox width height preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry d points transform " +
  "fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray " +
  "opacity font-size font-weight text-anchor dominant-baseline").split(" "));

// Rebuild only static geometry and text. No original markup, URL references,
// CSS, scripts, animation or foreign content enters the Blob or the reader DOM.
export function staticSvg(root: Element): Blob {
  if (root.localName !== "svg") throw new Error("图片格式无效");
  const copy = (source: Element, depth: number): Element => {
    // The parsed XML document has no Obsidian window or createSvg helper.
    const node = root.ownerDocument.createElementNS(svgNamespace, source.localName);
    for (const attr of Array.from(source.attributes)) {
      if (attributes.has(attr.name) && /^[\w\s.,%#+()-]*$/.test(attr.value) && !/url\s*\(/i.test(attr.value)) {
        node.setAttribute(attr.name, attr.value);
      }
    }
    if (depth < 64) for (const child of Array.from(source.childNodes)) {
      if (child.nodeType === 1 && shapes.has((child as Element).localName)) node.appendChild(copy(child as Element, depth + 1));
      else if (child.nodeType === 3 || child.nodeType === 4) node.appendChild(root.ownerDocument.createTextNode(child.textContent ?? ""));
    }
    return node;
  };
  const clean = copy(root, 0);
  if (!clean.querySelector("path,circle,ellipse,line,rect,polygon,polyline,text")) throw new Error("不支持的矢量图");
  return new Blob([new XMLSerializer().serializeToString(clean)], { type: "image/svg+xml" });
}

export function epubImage(bytes: Uint8Array<ArrayBuffer>, path: string): Blob {
  const type = rasterType(bytes);
  if (type) return new Blob([bytes], { type });
  if (bytes.length <= 2 * 1024 * 1024 && new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().startsWith("<")) {
    return staticSvg(parseEpubXml(new TextDecoder().decode(bytes), path).documentElement);
  }
  throw new Error("不支持的图片格式");
}
