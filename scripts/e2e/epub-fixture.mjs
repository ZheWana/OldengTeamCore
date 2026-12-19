import { strToU8, zipSync } from 'fflate/browser';

export function fixtureEpub({ nav = true, opf = true, padding = 0, brokenSecond = false, extraChapters = 0, characterErrors = false, illustrations = false } = {}) {
  const xhtml = body => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Fixture</title></head><body>${body}</body></html>`;
  const text = prefix => Array.from({ length: 120 }, (_, i) => `<p id="p${i}">${prefix} · ${i}。岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。</p>`).join('');
  const files = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/nav.xhtml': strToU8(xhtml('<nav epub:type="toc"><ol><li><a href="text/one.xhtml">海岸</a><ol><li><a href="text/two%20chapter.xhtml#start">远航</a></li></ol></li></ol></nav>')),
    'OPS/toc.ncx': strToU8('<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="a"><navLabel><text>第一卷</text></navLabel><content src="text/one.xhtml"/><navPoint id="b"><navLabel><text>第二节</text></navLabel><content src="text/two%20chapter.xhtml#start"/></navPoint></navPoint></navMap></ncx>'),
    'OPS/text/one.xhtml': strToU8(xhtml(`<h1 id="start">海岸</h1><img src="../art/pixel.png" alt="海面"/><img src="../art/pixel.png" alt="同图"/>
      <script>window.badBook=true</script><iframe src="about:blank"/><p onclick="bad()" style="text-align:center; background:url(about:blank)">清洁文本</p>
      <a href="javascript:bad()">无效链接</a><a href="#p70">远处</a><a href="two%20chapter.xhtml#start">下一节</a>${text('第一章正文')}`)),
    'OPS/text/two chapter.xhtml': strToU8(brokenSecond ? '<html/>' : xhtml(`<h1 id="start">远航</h1>${text('第二章正文')}`)),
    'OPS/art/pixel.png': Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMXsAAAAASUVORK5CYII='), c => c.charCodeAt(0))
  };
  if (illustrations) {
    files['OPS/art/海 图.bin'] = files['OPS/art/pixel.png'];
    files['OPS/art/literal%20name.png'] = files['OPS/art/pixel.png'];
    files['OPS/art/broken.png'] = files['OPS/art/pixel.png'].slice(0, 12);
    files['OPS/art/fake.jpg'] = strToU8('<html><script>badBook()</script></html>');
    files['OPS/art/diagram.svg'] = strToU8(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20" onload="badBook()">
      <script>badBook()</script><rect width="30" height="20" fill="red"/><image href="https://example.invalid/tracker"/>
      <foreignObject><iframe/></foreignObject><circle r="1" fill="url(https://example.invalid/p)"/></svg>`);
  }
  const extra=Array.from({length:extraChapters},(_,i)=>`chapter${i+3}`);
  for (const id of extra) {
    const prose=characterErrors && id==='chapter6' ? `<p><a distant island]</p><p>航线<继续向前。]</p><script>badBook()</script>
      <p id="A&B">A & B < 5 &mdash; &copy; &#x1F680; &#0; &unknown; &amp;lt;</p><p><![CDATA[<code>&nbsp;]]></p>
      <p>&lt;script&gt;</p><a href="#A&B" onclick="bad()">回到比较</a>` : '';
    const art=illustrations && id===extra.at(-1) ? `<img src="../art/%E6%B5%B7%20%E5%9B%BE.bin?ver=2#test"/><img src="../art/海 图.bin"/>
      <img src="../art/literal%20name.png"/><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="../art/pixel.png"/></svg>
      <img src="../art/diagram.svg"/><svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><circle cx="6" cy="6" r="5"/></svg>
      <img src="../art/broken.png"/><img src="../art/fake.jpg"/><img src="../art/missing.jpg" alt="示意图"/>
      <img src="https://example.invalid/tracker"/><img src="../../../art/pixel.png"/>` : '';
    files[`OPS/text/${id}.xhtml`]=strToU8(xhtml(`<h1>${id}</h1>${prose}${art}${text(id)}`));
  }
  if (characterErrors) files['OPS/nav.xhtml']=strToU8(xhtml('<nav epub:type="toc"><ol><li><a href="text/one.xhtml">A & B &mdash; 海岸</a><ol><li><a href="text/two%20chapter.xhtml#start">远航</a></li></ol></li></ol></nav>'));
  if (opf) files['OPS/content.opf'] = strToU8(`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${characterErrors?'航海 & 日志 &copy;':'航海日志'}</dc:title><dc:identifier id="id">urn:fixture:reader</dc:identifier><dc:language>zh</dc:language></metadata>
    <manifest>${nav ? '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>' : ''}
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="one" href="text/one.xhtml" media-type="application/xhtml+xml"/>
    <item id="two" href="text/two%20chapter.xhtml" media-type="application/xhtml+xml"/><item id="img" href="art/pixel.png" media-type="${illustrations?'image/jpeg':'image/png'}"/>${extra.map(id=>`<item id="${id}" href="text/${id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest>
    <spine toc="ncx"><itemref idref="one"/><itemref idref="two"/>${extra.map(id=>`<itemref idref="${id}"/>`).join('')}</spine></package>`);
  if (padding) files['unused.bin'] = [new Uint8Array(padding), { level: 0 }];
  return zipSync(files);
}
