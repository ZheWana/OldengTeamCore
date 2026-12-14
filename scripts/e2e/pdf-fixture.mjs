// A real image-only plate makes the file large enough to exercise range reads.
function plate() {
  const w=1500,h=2000, pixels=Buffer.alloc(w*h*3);
  for(let x=0;x<w;x++) {
    const crest=490+110*Math.sin(x/157)+36*Math.sin(x/57);
    for(let y=0;y<h;y++) {
      const grid = x%100<3 || y%100<3;
      const rgb = y<160 ? [23,70,78] : y<220 || y>820 ? [247,246,238] :
        Math.abs(y-crest)<6 ? [15,100,116] : y>crest ? grid?[160,207,200]:[192,224,218] : grid?[213,222,221]:[243,247,245];
      pixels.set(rgb,(y*w+x)*3);
    }
  }
  return pixels.toString('latin1');
}

export function fixturePdf() {
  const count=12;
  const stream = (s,attrs='')=>`<< ${attrs} /Length ${s.length} >>\nstream\n${s}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({length:count},(_,i)=>`${7+i*2} 0 R`).join(' ')}] /Count ${count} >>`,
    '<< /Type /Outlines /First 4 0 R /Last 4 0 R /Count 1 >>',
    '<< /Title (Tidal cycles) /Parent 3 0 R /Dest [9 0 R /Fit] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(plate(),'/Type /XObject /Subtype /Image /Width 1500 /Height 2000 /ColorSpace /DeviceRGB /BitsPerComponent 8')
  ];
  for(let page=1;page<=count;page++) {
    const text = (size,y,label)=>`BT /F1 ${size} Tf 50 ${y} Td (${label}) Tj ET`;
    const contents = page===3 ? 'q 600 0 0 800 0 0 cm /Plate Do Q' : [
      '0.05 0.36 0.4 rg',text(12,750,`FIELD NOTES     /     COASTAL STUDIES                                      ${page}    /    12`),
      '50 730 500 1 re f', '0.08 0.2 0.23 rg',text(32,672,page===1?'The changing shore':'Tidal cycles'),
      text(16,620,'The tide returns to the bay.'),text(16,588,'Each wave leaves a different line in the sand.'),
      text(16,556,'The shoreline moves with every season.'),
      ...(page===2 ? [text(13,532,'A quiet current'),text(13,515,'carries the boat'),text(13,498,'towards the shore. Another wave breaks.')] : []),
      '0.92 0.96 0.95 rg 50 380 500 110 re f 0.05 0.36 0.4 rg',text(12,450,'OBSERVATION'),
      text(16,415,'Follow the waterline at dawn and dusk.'),text(12,60,`FIELD JOURNAL     /     ${page}`)
    ].join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Plate 6 0 R >> >> /MediaBox [0 0 600 800] /Contents ${objects.length+2} 0 R >>`,stream(contents));
  }
  let data='%PDF-1.5\n',xref=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  objects.forEach((obj,i)=>{
    xref+=`${String(data.length).padStart(10,'0')} 00000 n \n`;
    data+=`${i+1} 0 obj\n${obj}\nendobj\n`;
  });
  return Buffer.from(`${data}${xref}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${data.length}\n%%EOF\n`,'latin1');
}
